import { ChatError, type ChatServer, type WebhookEventType } from "@pingspan/sdk/server";
import { usageError } from "../errors.js";
import type { Session } from "../session.js";
import { ALICE, BOB, ensurePair, testUser } from "../test-users.js";

/**
 * How many enabled endpoints get events of `type`; null when the key's scope (send_only,
 * mcp_test) may not list endpoints.
 */
export const receivers = async (
  chat: ChatServer,
  type: WebhookEventType,
): Promise<number | null> => {
  try {
    return (await chat.webhookEndpoints.list()).filter(
      (e) => e.enabled && (e.events.length === 0 || e.events.includes(type)),
    ).length;
  } catch (e) {
    if (e instanceof ChatError && e.code === "forbidden") return null;
    throw e;
  }
};

export async function send(
  s: Session,
  text: string | undefined,
  o: { from: string },
): Promise<void> {
  const from = testUser(o.from);
  if (!from) throw usageError(`--from is ${ALICE.name} or ${BOB.name}.`, "invalid_flag");
  const to = from === ALICE ? BOB : ALICE;
  // The CLI's test data is for test environments only (ADR-0051).
  const { chat } = await s.connect({ testOnly: "send" });
  const out = s.out;
  const pair = await ensurePair(chat);
  if (pair.created) {
    out.ok(
      `Created test users ${out.bold(ALICE.name)} and ${out.bold(BOB.name)}  ${out.dim("first run only")}`,
    );
    out.ok(`Started a conversation between them  ${out.dim(pair.conversationId)}`);
  }
  const body = text ?? "Hello from the PingSpan CLI";
  const started = performance.now();
  const m = await chat.messages.send(pair.conversationId, { senderId: from.id, text: body });
  const ms = Math.round(performance.now() - started);
  const endpoints = await receivers(chat, "message.created");
  out.data({
    conversation_id: pair.conversationId,
    message: { id: m.id, seq: m.seq, text: m.text, created_at: m.createdAt },
    from: from.id,
    to: to.id,
    users_created: pair.created,
    latency_ms: ms,
    webhook_endpoints: endpoints,
  });
  out.ok(`${from.name} sent ${out.bold(JSON.stringify(body))}  ${out.dim(`${m.id} · ${ms} ms`)}`);
  out.line();
  out.line(
    endpoints === null
      ? `  Webhooks   ${out.dim("this key's scope can't list webhook endpoints")}`
      : endpoints > 0
        ? `  Webhooks   message.created → ${endpoints} endpoint${endpoints === 1 ? "" : "s"}  ${out.dim("pingspan events")}`
        : `  Webhooks   ${out.dim("no endpoint gets message.created; pingspan listen gets it on this computer")}`,
  );
  if (endpoints !== null && endpoints > 0)
    out.next([
      [
        `pingspan events wait --type message.created --match message.id=${m.id}`,
        "check your endpoint got it",
      ],
    ]);
}
