// A delete is shown from the write queue before the server answers it: the message shows as
// a tombstone at once, and again as it was when the server refuses the delete.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient, type PendingDelete } from "../dist/esm/client.js";
import type { ConversationState } from "../dist/esm/conversation-state.js";
import { flush, holding, type Msg, msg, open, replyToFirst } from "./stand-in-handle.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";

useUnreachableSocket();

/** One of your deletes still queued, as `delete.pending` gives it. */
const pendingDelete = (writeId: string, message: unknown) => ({
  writeId,
  conversationId: "c",
  message,
  status: "queued",
  createdAt: "2026-12-14T00:00:00.000Z",
});

const shownAt = (state: ConversationState, key: string) => {
  const row = state.get().messages.find((r) => r.key === key);
  return row?.kind === "stored" ? row.message : row;
};

test("a queued delete shows a tombstone at once, then the server's", async () => {
  const held = msg(1, {
    reactions: [{ kind: "heart", userId: "bob", createdAt: "2026-12-14T00:00:00Z" }],
    mentionedUserIds: ["bob"],
    mentionAll: true,
  } as Partial<Msg>);
  const h = holding([held]);
  const state = open(h);
  await state.start();
  h.emit("delete.pending", pendingDelete("d1", "m1"));
  await flush();
  const tombstone = shownAt(state, "m1") as Msg & {
    metadata: unknown;
    mentionedUserIds: string[];
    mentionAll: boolean;
  };
  assert.equal(tombstone.deletedAt, "2026-12-14T00:00:00.000Z");
  // As the server renders a tombstone: it erases who it mentioned with its content.
  assert.deepEqual(tombstone.mentionedUserIds, []);
  assert.equal(tombstone.mentionAll, false);
  assert.equal(tombstone.text, null);
  assert.deepEqual(tombstone.reactions, []);
  assert.equal(tombstone.seq, 1, "it keeps its place");
  // A rebuild with nothing new keeps the same object, so a UI renders nothing.
  h.emit("typing", { userId: "bob", state: "start" });
  await flush();
  assert.equal(shownAt(state, "m1"), tombstone);

  const server = msg(1, {
    version: 2,
    text: null,
    deletedAt: "2026-12-14T00:00:01Z",
  } as Partial<Msg>);
  h.emit("delete.sent", { writeId: "d1", message: server });
  await flush();
  assert.equal(shownAt(state, "m1"), server);
});

test("a refused delete shows the message again as it was", async () => {
  const held = msg(1);
  const h = holding([held]);
  const state = open(h);
  await state.start();
  h.emit("delete.pending", pendingDelete("d1", "m1"));
  await flush();
  assert.notEqual(shownAt(state, "m1"), held);
  h.emit("delete.unsent", pendingDelete("d1", "m1"));
  await flush();
  assert.equal(shownAt(state, "m1"), held);
});

test("a reply quotes its parent as deleted while your delete of it waits", async () => {
  const reply = replyToFirst(2);
  const h = holding([msg(1), reply]);
  const state = open(h);
  await state.start();
  h.emit("delete.pending", pendingDelete("d1", "m1"));
  await flush();
  const quote = (
    shownAt(state, "m2") as {
      parent: { type: string; text: string | null; deletedAt: string | null };
    }
  ).parent;
  assert.equal(quote.text, null);
  // The server quotes a tombstone, whose type is text.
  assert.equal(quote.type, "text");
  assert.equal(quote.deletedAt, "2026-12-14T00:00:00.000Z");
  // Refused: the quote shows the parent again.
  h.emit("delete.unsent", pendingDelete("d1", "m1"));
  await flush();
  assert.equal((shownAt(state, "m2") as Msg & { parent: unknown }).parent, reply.parent);
});

test("a send on its way that you delete leaves the list, then shows as a tombstone once stored", async () => {
  const h = holding([]);
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "sending", text: "oops" });
  h.emit("delete.pending", pendingDelete("d1", { clientMessageId: "x" }));
  await flush();
  assert.deepEqual(state.get().messages, []);
  h.emit("message.sent", {
    clientMessageId: "x",
    message: msg(1, { clientMessageId: "x", senderId: "me" }),
  });
  await flush();
  assert.equal((shownAt(state, "x") as Msg).deletedAt, "2026-12-14T00:00:00.000Z");
});

test("deletes still queued at a restart show from the first read", async () => {
  const h = holding([msg(1)], { pendingDeletes: async () => [pendingDelete("d1", "m1")] });
  const state = open(h);
  await state.start();
  assert.notEqual((shownAt(state, "m1") as Msg).deletedAt, null);
});

test("a delete made offline is pending at once, and leaves when discarded", async () => {
  const client = new ChatClient({ token: "t", userId: "ana" });
  const handle = client.conversation("cnv_1");
  const pending: PendingDelete[] = [];
  const unsent: PendingDelete[] = [];
  handle.on("delete.pending", (d) => pending.push(d));
  handle.on("delete.unsent", (d) => unsent.push(d));

  const deleted = handle.delete("m1");
  deleted.catch(() => undefined);
  for (const until = Date.now() + 2000; pending.length === 0 && Date.now() < until; ) await flush();
  assert.equal(pending.length, 1);
  assert.deepEqual(
    { ...pending[0], writeId: undefined, createdAt: undefined },
    {
      writeId: undefined,
      conversationId: "cnv_1",
      message: "m1",
      status: "queued",
      createdAt: undefined,
    },
  );
  assert.deepEqual(await handle.pendingDeletes(), pending);

  assert.equal(await handle.discard(pending[0]?.writeId ?? ""), true);
  await assert.rejects(deleted, { code: "write_discarded" });
  assert.equal(unsent[0]?.writeId, pending[0]?.writeId);
  assert.deepEqual(await handle.pendingDeletes(), []);
  await client.disconnect();
});
