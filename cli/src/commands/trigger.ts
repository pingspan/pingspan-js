import { randomUUID } from "node:crypto";
import { cancel, isCancel, select } from "@clack/prompts";
import type { ChatServer, WebhookEventType } from "@pingspan/sdk/server";
import { CliError, EXIT, usageError } from "../errors.js";
import type { Session } from "../session.js";
import { ALICE, BOB, ensurePair } from "../test-users.js";
import { deliverySummary, eventJson, type Matcher, waitForEvent } from "./events.js";
import { receivers } from "./send.js";

interface Trigger {
  type: WebhookEventType;
  /** What the CLI does, as the person reads it. */
  doing: string;
  /**
   * Does it, and returns what pins the event down in its data, and, when that alone is not
   * unique, the server's time of the action, so this computer's clock plays no part.
   */
  run: (chat: ChatServer) => Promise<Matcher["match"] | { match: Matcher["match"]; since: Date }>;
}

const sendOne = async (chat: ChatServer, text: string) => {
  const { conversationId } = await ensurePair(chat);
  const m = await chat.messages.send(conversationId, { senderId: ALICE.id, text });
  return { conversationId, messageId: m.id };
};

/**
 * Real actions on the test environment's alice and bob, so each payload is what
 * production sends. Events that need a device, a push provider or a user's own token are
 * left out.
 */
export const TRIGGERS: Trigger[] = [
  {
    type: "message.created",
    doing: "alice sends a message",
    run: async (chat) => {
      const { messageId } = await sendOne(chat, "Triggered by pingspan trigger");
      return [["message.id", messageId]];
    },
  },
  {
    type: "message.updated",
    doing: "alice sends a message, then it is edited",
    run: async (chat) => {
      const { conversationId, messageId } = await sendOne(chat, "Triggered by pingspan trigger");
      await chat.messages.update(conversationId, messageId, { text: "Edited by pingspan trigger" });
      return [["message.id", messageId]];
    },
  },
  {
    type: "message.deleted",
    doing: "alice sends a message, then it is deleted",
    run: async (chat) => {
      const { conversationId, messageId } = await sendOne(chat, "Triggered by pingspan trigger");
      await chat.messages.delete(conversationId, messageId);
      return [["message.id", messageId]];
    },
  },
  {
    type: "conversation.created",
    doing: "a new conversation between alice and bob",
    run: async (chat) => {
      await ensurePair(chat);
      const c = await chat.conversations.create({
        type: "direct",
        members: [ALICE.id, BOB.id],
        key: `pingspan-cli-${randomUUID()}`,
      });
      return [["conversation.id", c.id]];
    },
  },
  {
    type: "conversation.updated",
    doing: "alice and bob's conversation gets new metadata",
    run: async (chat) => {
      const { conversationId } = await ensurePair(chat);
      const c = await chat.conversations.update(conversationId, {
        metadata: { triggered_at: new Date().toISOString() },
      });
      // The pair's conversation has earlier updates: only one from this update on counts.
      return {
        match: [["conversation.id", conversationId]],
        since: new Date(Date.parse(c.updatedAt) - 1000),
      };
    },
  },
  {
    type: "conversation.deleted",
    doing: "a new conversation between alice and bob is deleted",
    run: async (chat) => {
      await ensurePair(chat);
      const c = await chat.conversations.create({
        type: "direct",
        members: [ALICE.id, BOB.id],
        key: `pingspan-cli-${randomUUID()}`,
      });
      await chat.conversations.delete(c.id);
      return [["conversation.id", c.id]];
    },
  },
  {
    type: "conversation.request_declined",
    doing: "alice sends bob a message request, and bob declines it",
    run: async (chat) => {
      await ensurePair(chat);
      const c = await chat.conversations.create({
        type: "direct",
        members: [ALICE.id, BOB.id],
        pending: [BOB.id],
        key: `pingspan-cli-${randomUUID()}`,
      });
      await chat.conversations.decline(c.id, BOB.id);
      return [["conversation.id", c.id]];
    },
  },
  {
    type: "report.created",
    doing: "bob reports alice's message",
    run: async (chat) => {
      const { conversationId, messageId } = await sendOne(chat, "Triggered by pingspan trigger");
      const r = await chat.reports.create(conversationId, BOB.id, {
        reportedUserId: ALICE.id,
        messageId,
        reason: "test",
      });
      return [["report.id", r.id]];
    },
  },
  {
    type: "user.deleted",
    doing: "a third test user is created, then deleted",
    run: async (chat) => {
      const id = `pingspan-cli-${randomUUID()}`;
      await chat.users.upsert({ id, name: "temporary", metadata: { created_by: "pingspan-cli" } });
      await chat.users.delete(id);
      return [["user_id", id]];
    },
  },
];

async function pick(s: Session): Promise<Trigger> {
  if (!s.out.interactive)
    throw usageError(
      "Name the event to trigger.",
      "missing_argument",
      `pingspan trigger <event>   events: ${TRIGGERS.map((t) => t.type).join(", ")}`,
    );
  const width = Math.max(...TRIGGERS.map((t) => t.type.length));
  const type = await select({
    message: "Which event?",
    options: TRIGGERS.map((t) => ({
      value: t.type,
      label: `${t.type.padEnd(width)}  ${s.out.dim(t.doing)}`,
    })),
  });
  if (isCancel(type)) {
    cancel("Nothing triggered.");
    throw new CliError("Cancelled. Nothing triggered.", {
      code: "cancelled",
      exit: EXIT.cancelled,
    });
  }
  const t = TRIGGERS.find((x) => x.type === type);
  if (!t) throw new Error(`no trigger for ${String(type)}`);
  return t;
}

export async function trigger(s: Session, event: string | undefined): Promise<void> {
  let t: Trigger | undefined;
  if (event !== undefined) {
    t = TRIGGERS.find((x) => x.type === event);
    if (!t)
      throw usageError(
        `pingspan trigger can't cause "${event}".`,
        "unknown_event",
        `It can cause: ${TRIGGERS.map((x) => x.type).join(", ")}`,
      );
  }
  const { chat } = await s.connect({ testOnly: "trigger" });
  const chosen = t ?? (await pick(s));
  const out = s.out;
  out.line(`Doing: ${chosen.doing}`);
  const pin = await chosen.run(chat);
  // Every other trigger's match names something new, so any time will do.
  const { match, since } = Array.isArray(pin) ? { match: pin, since: new Date(0) } : pin;
  const endpoints = await receivers(chat, chosen.type);
  if (endpoints === null || endpoints === 0) {
    out.data({ type: chosen.type, event: null, webhook_endpoints: endpoints });
    out.ok(`${chosen.type} happened`);
    out.note(
      out.dim(
        endpoints === null
          ? "  This key's scope can't list webhook events: check them with a full or read_only key."
          : "  No endpoint gets it. A running pingspan listen gets it on this computer; or add an endpoint in the dashboard, under Webhooks.",
      ),
    );
    return;
  }
  // The event is queued for the endpoints about a second after the action.
  const e = await waitForEvent(
    chat,
    { type: chosen.type, since, match },
    { timeoutMs: 15_000, delivered: false },
  );
  out.data({ type: chosen.type, event: e ? eventJson(e) : null, webhook_endpoints: endpoints });
  if (!e) {
    out.warn(
      `${chosen.type} happened, and isn't in your events yet.  ${out.dim("pingspan events --follow")}`,
    );
    return;
  }
  const map = new Map((await chat.webhookEndpoints.list()).map((x) => [x.id, x]));
  out.ok(`${out.bold(chosen.type)}  ${out.dim(e.id)}  ${deliverySummary(out, e, map)}`);
  out.note(
    out.dim(
      `  ${endpoints === 1 ? "1 endpoint gets" : `${endpoints} endpoints get`} it. pingspan events --follow shows what they answer.`,
    ),
  );
}
