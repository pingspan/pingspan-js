// Your own sends, edits and deletes show in the inbox from the write queue before the
// server stores them: a waiting send is the entry's preview and lists it first,
// a queued edit or delete of the latest message shows on it, and the server's answer
// replaces them at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Inbox } from "../dist/esm/inbox.js";
import { MemoryStore } from "../dist/esm/store.js";
import { toMessage } from "../dist/esm/types.js";
import type { QueuedWrite } from "../dist/esm/write-queue.js";

const wireMember = (userId: string, own: boolean) => ({
  user_id: userId,
  role: "member",
  status: "accepted",
  send: null,
  read_seq: 5,
  delivered_seq: 5,
  muted_until: null,
  hidden: own ? false : null,
  unread_count: own ? 0 : null,
  mention_count: own ? 0 : null,
  unread_from_seq: null,
  notify: null,
  joined_at: "2026-12-14T00:00:00Z",
});

const wireMessage = (id: string, conversationId: string, seq: number, over = {}) => ({
  id,
  conversation_id: conversationId,
  seq,
  version: seq,
  client_message_id: `c-${id}`,
  sender_id: "them",
  type: "text",
  text: `text ${id}`,
  attachments: [],
  metadata: {},
  reactions: [],
  mentioned_user_ids: [],
  mention_all: false,
  moderation: "none",
  created_at: `2026-12-14T00:00:0${seq}Z`,
  edited_at: null,
  deleted_at: null,
  ...over,
});

/** `id` as the server lists it, its latest message `m5` at seq 5, active at `at`. */
const wireEntry = (id: string, inboxSeq: number, at: string, last = wireMessage("m5", id, 5)) => ({
  conversation: {
    id,
    type: "direct",
    name: null,
    history: null,
    send: null,
    state: "active",
    frozen_reason: null,
    expires_at: null,
    key: null,
    members: [wireMember("me", true), wireMember("them", false)],
    request_message_limit: null,
    last_seq: last.seq,
    version: last.version,
    last_message: last,
    metadata: {},
    created_at: "2026-12-14T00:00:00Z",
    updated_at: "2026-12-14T00:00:00Z",
  },
  inbox_seq: inboxSeq,
  last_activity_at: at,
});

/**
 * cnv_old (active in 2026, hidden by you when `hidden`) and cnv_new (active in 2099), with
 * `queued` left by a previous run.
 */
async function inboxWith(queued: QueuedWrite[] = [], store?: MemoryStore, hidden = false) {
  const old = wireEntry("cnv_old", 1, "2026-12-14T00:00:05Z");
  if (hidden) old.conversation.members[0] = { ...wireMember("me", true), hidden: true };
  const inbox = new Inbox({
    rest: async () => ({
      data: [old, wireEntry("cnv_new", 2, "2099-01-01T00:00:00Z")],
      has_more: false,
      inbox_seq: 2,
      epoch: "e1",
      reset: false,
    }),
    queuedOwnWrites: async () => queued,
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {} },
    ...(store ? { store, storeOwned: async () => true } : {}),
  } as never);
  await inbox.start();
  return inbox;
}

const base = { conversationId: "cnv_old", error: null } as const;
// UUIDv7 ids made in 2100, so a send lists its entry first, past cnv_new.
const SEND = "03bb2cc3-d800-7000-8000-000000000001";
const SEND_2 = "03bb2cc3-d801-7000-8000-000000000002";
const send = (id: string, state: "queued" | "failed" = "queued", afterSeq: number | null = 5) =>
  ({
    ...base,
    id,
    kind: "send",
    state,
    error: state === "failed" ? { code: "forbidden", message: "no" } : null,
    text: `sent ${id}`,
    attachments: [],
    parentMessageId: null,
    metadata: {},
    afterSeq,
  }) as const;
const del = (id: string, target: { messageId: string } | { clientMessageId: string }) =>
  ({ ...base, id, kind: "delete", state: "queued", target }) as const;
const edit = (id: string, text: string) =>
  ({
    ...base,
    id,
    kind: "edit",
    state: "queued",
    target: { messageId: "m5" },
    edit: { text },
    version: 5,
    idempotencyKey: `k-${id}`,
    base: null,
  }) as const;
const ids = (inbox: Inbox) => inbox.entries().map((e) => e.conversation.id);
const queued = { kind: "queued" } as const;

test("a queued send is the entry's preview and lists it first, until the server stores it", async () => {
  const inbox = await inboxWith();
  assert.deepEqual(ids(inbox), ["cnv_new", "cnv_old"]);
  inbox.writeChanged(send(SEND), queued);
  const shown = inbox.get("cnv_old");
  assert.equal(shown?.pending?.clientMessageId, SEND);
  assert.equal(shown?.pending?.status, "queued");
  assert.equal(shown?.conversation.lastMessage?.id, "m5", "the latest message stays as held");
  assert.deepEqual(ids(inbox), ["cnv_old", "cnv_new"]);
  assert.equal(inbox.state.get().entries[0]?.pending?.text, `sent ${SEND}`);

  const stored = toMessage(
    wireMessage("m6", "cnv_old", 6, {
      client_message_id: SEND,
      sender_id: "me",
      created_at: "2100-01-01T00:00:00Z",
    }) as never,
  );
  inbox.writeChanged(send(SEND), { kind: "succeeded", result: stored });
  const after = inbox.get("cnv_old");
  assert.equal(after?.pending, undefined);
  assert.equal(after?.conversation.lastMessage?.id, "m6", "the stored send is the latest at once");
  assert.equal(after?.lastActivityAt, "2100-01-01T00:00:00Z");
  assert.deepEqual(ids(inbox), ["cnv_old", "cnv_new"]);
});

test("the newest of several waiting sends is the preview", async () => {
  const inbox = await inboxWith();
  inbox.writeChanged(send(SEND), queued);
  inbox.writeChanged(send(SEND_2), queued);
  assert.equal(inbox.get("cnv_old")?.pending?.clientMessageId, SEND_2);
  inbox.writeChanged(send(SEND_2), { kind: "discarded" });
  assert.equal(inbox.get("cnv_old")?.pending?.clientMessageId, SEND);
});

test("a failed send shows until a newer message arrives", async () => {
  const inbox = await inboxWith();
  inbox.writeChanged(send(SEND, "failed"), { kind: "refused", cause: new Error("no") });
  assert.equal(inbox.get("cnv_old")?.pending?.status, "failed");

  const next = wireEntry(
    "cnv_old",
    3,
    "2026-12-14T00:00:06Z",
    wireMessage("m6", "cnv_old", 6) as never,
  );
  inbox.receive({
    conversation_id: "cnv_old",
    inbox_seq: 3,
    epoch: "e1",
    last_activity_at: next.last_activity_at,
    member: next.conversation.members[0],
    conversation: next.conversation,
  } as never);
  const shown = inbox.get("cnv_old");
  assert.equal(shown?.pending, undefined);
  assert.equal(shown?.conversation.lastMessage?.id, "m6");
});

test("a send you deleted before the server stored it is no preview", async () => {
  const inbox = await inboxWith();
  inbox.writeChanged(send(SEND), queued);
  inbox.writeChanged(del("d1", { clientMessageId: SEND }), queued);
  assert.equal(inbox.get("cnv_old")?.pending, undefined);
  assert.deepEqual(ids(inbox), ["cnv_new", "cnv_old"]);
});

test("a queued delete of the latest message shows it deleted, and as it was when refused", async () => {
  const inbox = await inboxWith();
  const held = inbox.get("cnv_old");
  inbox.writeChanged(del("d1", { messageId: "m5" }), queued);
  const latest = inbox.get("cnv_old")?.conversation.lastMessage;
  assert.equal(latest?.text, null);
  assert.notEqual(latest?.deletedAt, null);
  inbox.writeChanged(del("d1", { messageId: "m5" }), { kind: "dropped" });
  assert.equal(inbox.get("cnv_old"), held, "the held entry, with its identity");
});

test("a queued edit of the latest message shows its text; a delete wins over it", async () => {
  const inbox = await inboxWith();
  inbox.writeChanged(edit("e1", "fixed"), queued);
  const latest = inbox.get("cnv_old")?.conversation.lastMessage;
  assert.equal(latest?.text, "fixed");
  assert.notEqual(latest?.editedAt, null);
  inbox.writeChanged(del("d1", { messageId: "m5" }), queued);
  assert.equal(inbox.get("cnv_old")?.conversation.lastMessage?.text, null);
});

test("the server's answer to an edit is the latest message at once", async () => {
  const inbox = await inboxWith();
  inbox.writeChanged(edit("e1", "fixed"), queued);
  const answered = toMessage(
    wireMessage("m5", "cnv_old", 5, {
      version: 7,
      text: "fixed",
      edited_at: "2026-12-14T00:01:00Z",
    }) as never,
  );
  inbox.writeChanged(edit("e1", "fixed"), { kind: "succeeded", result: answered });
  const latest = inbox.get("cnv_old")?.conversation.lastMessage;
  assert.equal(latest?.version, 7);
  assert.equal(latest?.editedAt, "2026-12-14T00:01:00Z");
});

test("the inbox shows the sends a previous run left queued from its first showing", async () => {
  const inbox = await inboxWith([send(SEND)]);
  assert.equal(inbox.get("cnv_old")?.pending?.clientMessageId, SEND);
  assert.deepEqual(ids(inbox), ["cnv_old", "cnv_new"]);
});

test("the store saves the entries as the server holds them, without your waiting sends", async () => {
  const store = new MemoryStore();
  const inbox = await inboxWith([], store);
  inbox.writeChanged(send(SEND), queued);
  inbox.writeChanged(edit("e1", "fixed"), queued);
  const deadline = Date.now() + 1000;
  while ((await store.inbox()) === null) {
    if (Date.now() > deadline) throw new Error("The store's save did not land.");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const held = (await store.inbox())?.entries.find((e) => e.conversation.id === "cnv_old");
  assert.equal(held?.pending, undefined);
  assert.equal(held?.conversation.lastMessage?.text, "text m5");
});

test("a failed send retried lists its entry by when it was retried, not when first sent", async () => {
  const inbox = await inboxWith();
  // A UUIDv7 id made in March 2026: before the fix, a retry kept showing it as sent then.
  const OLD = "019d1a2b-0000-7000-8000-000000000003";
  inbox.writeChanged(send(OLD, "failed"), { kind: "refused", cause: new Error("no") });
  const failedAt = inbox.get("cnv_old")?.lastActivityAt;
  inbox.writeChanged(send(OLD), { kind: "retried" });
  const retriedAt = inbox.get("cnv_old")?.lastActivityAt ?? "";
  assert.notEqual(retriedAt, failedAt, "the retry moves when the send shows as sent");
  assert.ok(Date.parse(retriedAt) >= Date.now() - 60_000, "the retry shows as sent now");
});

test("another member's latest message with your send's client_message_id is not your send", async () => {
  const inbox = await inboxWith();
  // m5 is from "them", with client_message_id c-m5: your own send may carry the same one.
  inbox.writeChanged(send("c-m5"), queued);
  assert.equal(inbox.get("cnv_old")?.pending?.clientMessageId, "c-m5");
  inbox.writeChanged(send("c-m5"), { kind: "discarded" });
  inbox.writeChanged(del("d1", { clientMessageId: "c-m5" }), queued);
  assert.equal(inbox.get("cnv_old")?.conversation.lastMessage?.deletedAt, null);
});

test("a send to a conversation you hid shows it again at once, as the server will", async () => {
  const inbox = await inboxWith([], undefined, true);
  assert.deepEqual(ids(inbox), ["cnv_new"]);
  inbox.writeChanged(send(SEND), queued);
  assert.deepEqual(ids(inbox), ["cnv_old", "cnv_new"]);
  const stored = toMessage(
    wireMessage("m6", "cnv_old", 6, {
      client_message_id: SEND,
      sender_id: "me",
      created_at: "2100-01-01T00:00:00Z",
    }) as never,
  );
  inbox.writeChanged(send(SEND), { kind: "succeeded", result: stored });
  assert.deepEqual(ids(inbox), ["cnv_old", "cnv_new"], "the stored send keeps it shown");
});

test("a failed edit retried applies before the edit made after it, as the server applies them", async () => {
  const inbox = await inboxWith();
  inbox.writeChanged(
    { ...edit("e1", "first"), state: "failed", error: { code: "conflict", message: "no" } },
    { kind: "refused", cause: new Error("no") },
  );
  assert.equal(inbox.get("cnv_old")?.conversation.lastMessage?.text, "text m5");
  inbox.writeChanged(edit("e2", "second"), queued);
  inbox.writeChanged(edit("e1", "first"), { kind: "retried" });
  assert.equal(inbox.get("cnv_old")?.conversation.lastMessage?.text, "second");
});

test("the answer to an edit of a message past the latest held is not the latest", async () => {
  const inbox = await inboxWith();
  const answered = toMessage(
    wireMessage("m7", "cnv_old", 7, { version: 9, text: "fixed", sender_id: "me" }) as never,
  );
  inbox.writeChanged(
    { ...edit("e1", "fixed"), target: { messageId: "m7" } },
    { kind: "succeeded", result: answered },
  );
  const shown = inbox.get("cnv_old");
  assert.equal(shown?.conversation.lastMessage?.id, "m5");
  assert.equal(shown?.lastActivityAt, "2026-12-14T00:00:05Z");
});
