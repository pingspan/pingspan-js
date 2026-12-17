// Jumping to a message: one message by id from the list, the store or one request;
// the window around a message in one request; and a list that moves to that window,
// scrolls both ways from it and goes back to the newest messages.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatClient } from "../dist/esm/client.js";
import type { ConversationState } from "../dist/esm/conversation-state.js";
import { MemoryStore } from "../dist/esm/store.js";
import { toMessage, type WireMessage } from "../dist/esm/types.js";
import { useStandInApi } from "./stand-in-api.ts";
import { events, flush, type Msg, msg, open, quiet } from "./stand-in-handle.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));

interface Window {
  data: Msg[];
  hasOlder: boolean;
  hasNewer: boolean;
}

/** A stand-in handle for a conversation of `last` messages, which counts its reads. */
function handle(last: number, opts: { around?: (at: string | number) => Promise<Window> } = {}) {
  const asked: string[] = [];
  const seqOf = (at: string | number) => (typeof at === "number" ? at : Number(at.slice(1)));
  return {
    ...events(),
    ...quiet,
    asked,
    load: async () => range(last - 9, last),
    loadBefore: async (seq: number) => {
      asked.push(`before ${seq}`);
      const from = Math.max(1, seq - 5);
      return { data: range(from, seq - 1), hasMore: from > 1 };
    },
    loadAfter: async (seq: number) => {
      asked.push(`after ${seq}`);
      const to = Math.min(last, seq + 5);
      return { data: range(seq + 1, to), hasMore: to < last };
    },
    loadAround:
      opts.around ??
      (async (at: string | number) => {
        asked.push(`around ${at}`);
        const s = seqOf(at);
        const from = Math.max(1, s - 2);
        const to = Math.min(last, s + 2);
        return { data: range(from, to), hasOlder: from > 1, hasNewer: to < last };
      }),
  };
}

const seqs = (state: ConversationState) =>
  state.get().messages.map((r) => (r.kind === "stored" ? r.message.seq : r.key));

test("jumpTo shows the window around a far message with one read, and targets it", async () => {
  const h = handle(1000);
  const state = open(h);
  await state.start();
  await state.jumpTo("m100");
  assert.deepEqual(h.asked, ["around m100"]);
  assert.deepEqual(seqs(state), [98, 99, 100, 101, 102]);
  const s = state.get();
  assert.equal(s.atLatest, false);
  assert.equal(s.hasOlder, true);
  assert.equal(s.hasNewer, true);
  assert.deepEqual(s.target, { key: "m100", messageId: "m100" });

  state.clearTarget();
  assert.equal(state.get().target, null);
});

test("from the window, loadOlder and loadNewer scroll both ways and reach the newest", async () => {
  const h = handle(20);
  const state = open(h);
  await state.start();
  await state.jumpTo(5);
  assert.deepEqual(seqs(state), [3, 4, 5, 6, 7]);

  await state.loadOlder();
  assert.deepEqual(seqs(state).slice(0, 2), [1, 2]);
  assert.equal(state.get().hasOlder, false);

  // 8 to 12 reaches the newest messages' block (11 to 20): the list is back at them.
  await state.loadNewer();
  assert.deepEqual(h.asked.slice(-1), ["after 7"]);
  assert.equal(state.get().atLatest, true);
  assert.equal(state.get().hasNewer, false);
  assert.deepEqual(
    seqs(state),
    range(1, 20).map((m) => m.seq),
  );
});

test("messages that arrive while the list is away wait until it is back at the newest", async () => {
  const h = handle(100);
  const state = open(h);
  await state.start();
  await state.jumpTo("m10");
  h.emit("message.new", msg(101));
  await flush();
  assert.ok(!seqs(state).includes(101));

  state.jumpToLatest();
  const s = state.get();
  assert.equal(s.atLatest, true);
  assert.equal(s.hasNewer, false);
  // The newest messages' block as it was before the jump, and the one that came.
  assert.deepEqual(
    seqs(state),
    range(91, 101).map((m) => m.seq),
  );
  assert.equal(s.hasOlder, true);
});

test("a message the list shows needs no read, and one in the newest block goes back there", async () => {
  const h = handle(100);
  const state = open(h);
  await state.start();
  await state.jumpTo("m95");
  assert.deepEqual(h.asked, []);
  assert.equal(state.get().target?.messageId, "m95");

  await state.jumpTo("m10");
  await state.jumpTo("m11");
  assert.deepEqual(h.asked, ["around m10"]);
  await state.jumpTo("m99");
  assert.deepEqual(h.asked, ["around m10"]);
  assert.equal(state.get().atLatest, true);
  assert.equal(state.get().target?.messageId, "m99");
  // The window left is forgotten: none of it shows at the newest messages.
  assert.ok(!seqs(state).includes(10));
});

test("a send while the list is away goes back to the newest messages", async () => {
  const h = handle(100);
  const state = open(h);
  await state.start();
  await state.jumpTo("m10");
  h.emit("message.pending", { clientMessageId: "x", status: "queued", text: "hi" });
  await flush();
  assert.equal(state.get().atLatest, true);
  assert.equal(seqs(state).at(-1), "x");
});

test("a change of a message in a window the list left does not join the list", async () => {
  const h = handle(100);
  const state = open(h);
  await state.start();
  await state.jumpTo("m10");
  state.jumpToLatest();
  h.emit("message.updated", msg(10, { version: 500, text: "edited" }));
  await flush();
  assert.ok(!seqs(state).includes(10));
  // A change of one shown still shows.
  h.emit("message.updated", msg(95, { version: 500, text: "edited" }));
  await flush();
  const row = state.get().messages.find((r) => r.key === "m95");
  assert.equal(row?.kind === "stored" && row.message.text, "edited");
});

test("a failed jump rejects and leaves the list where it was", async () => {
  const h = handle(100, {
    around: async () => {
      throw Object.assign(new Error("gone"), { code: "not_found" });
    },
  });
  const state = open(h);
  await state.start();
  const before = seqs(state);
  await assert.rejects(state.jumpTo("m3"), { code: "not_found" });
  assert.deepEqual(seqs(state), before);
  assert.equal(state.get().atLatest, true);
});

test("a later jump replaces one still reading", async () => {
  let answer: (w: Window) => void = () => {};
  const h = handle(100, { around: () => new Promise((resolve) => (answer = resolve)) });
  const state = open(h);
  await state.start();
  const first = state.jumpTo("m10");
  await flush();
  state.jumpToLatest();
  answer({ data: range(8, 12), hasOlder: true, hasNewer: true });
  await first;
  assert.equal(state.get().atLatest, true);
  assert.ok(!seqs(state).includes(10));
});

test("a queued send changing status leaves the list where it is", async () => {
  const h = handle(100);
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "queued", text: "hi" });
  await state.jumpTo("m10");
  h.emit("message.pending", { clientMessageId: "x", status: "sending", text: "hi" });
  await flush();
  assert.equal(state.get().atLatest, false);
  assert.deepEqual(seqs(state), [8, 9, 10, 11, 12]);
});

test("a reaction's answer for a message of a window left does not join the list", async () => {
  const h = handle(100);
  const state = open(h);
  await state.start();
  await state.jumpTo("m10");
  await state.jumpTo("m40");
  h.emit("reaction.sent", { writeId: "w", message: msg(10, { version: 99 }) });
  while (!state.get().atLatest) await state.loadNewer();
  assert.equal(seqs(state)[0], 38);
});

test("a jump another one replaced ends quietly when its read fails", async () => {
  let fail: (e: unknown) => void = () => {};
  const h = handle(100, { around: () => new Promise((_, reject) => (fail = reject)) });
  const state = open(h);
  await state.start();
  const first = state.jumpTo("m10");
  await flush();
  state.jumpToLatest();
  fail(Object.assign(new Error("gone"), { code: "not_found" }));
  await first;
});

test("a window that joins the newest messages keeps their hasOlder when they start lower", async () => {
  const h = handle(12, {
    around: async () => ({ data: range(8, 12), hasOlder: true, hasNewer: false }),
  });
  const state = open(h);
  await state.start();
  await state.loadOlder();
  assert.equal(state.get().hasOlder, false);
  await state.jumpTo(50);
  assert.equal(state.get().atLatest, true);
  assert.deepEqual(
    seqs(state),
    range(1, 12).map((m) => m.seq),
  );
  assert.equal(state.get().hasOlder, false);
});

test("a jump that finds no message to target clears the target before it", async () => {
  const h = handle(1000, {
    around: async () => ({ data: range(996, 1000), hasOlder: true, hasNewer: false }),
  });
  const state = open(h);
  await state.start();
  await state.jumpTo("m995");
  assert.equal(state.get().target?.messageId, "m995");
  await state.jumpTo(5000);
  assert.equal(state.get().target, null);
});

// The client's requests, against a stand-in API.

const wire = (seq: number, extra: Partial<WireMessage> = {}): WireMessage => ({
  id: `msg_${seq}`,
  conversation_id: "cnv_1",
  seq,
  version: seq,
  client_message_id: `cm_${seq}`,
  sender_id: "u_bob",
  type: "text",
  text: `hello ${seq}`,
  attachments: [],
  parent_message_id: null,
  metadata: {},
  mentioned_user_ids: [],
  mention_all: false,
  silent: false,
  moderation: "approved",
  moderation_skipped: false,
  created_at: "2026-12-12T10:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
  ...extra,
});

const requests: string[] = [];
const api = useStandInApi((req, res) => {
  const url = req.url ?? "";
  if (url.includes("/messages")) requests.push(url);
  res.setHeader("content-type", "application/json");
  if (url.startsWith("/v1/conversations/cnv_1/messages/msg_1")) {
    res.end(JSON.stringify(wire(1, { text: null, deleted_at: "2026-12-12T11:00:00Z" })));
  } else if (url.startsWith("/v1/conversations/cnv_1/messages/msg_9")) {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found", message: "No such message." } }));
  } else if (url.startsWith("/v1/conversations/cnv_1/messages?")) {
    res.end(
      JSON.stringify({
        data: [wire(4), wire(5), wire(6)],
        has_more: true,
        has_older: true,
        has_newer: false,
      }),
    );
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found", message: "Not here." } }));
  }
});
useUnreachableSocket();

const client = (store = new MemoryStore()) =>
  new ChatClient({ token: "t", userId: "u_me", apiUrl: api.baseUrl, store });

test("message() reads the store first and the server second, one request at most", async () => {
  requests.length = 0;
  const store = new MemoryStore();
  await store.saveOwner("u_me");
  await store.saveMessages([toMessage(wire(2))]);
  const c = client(store);
  const conversation = c.conversation("cnv_1");

  assert.equal((await conversation.message("msg_2")).seq, 2);
  assert.deepEqual(requests, []);

  // A deleted message comes as its tombstone.
  const deleted = await conversation.message("msg_1");
  assert.equal(deleted.seq, 1);
  assert.equal(deleted.text, null);
  assert.equal(deleted.deletedAt, "2026-12-12T11:00:00Z");
  assert.deepEqual(requests, ["/v1/conversations/cnv_1/messages/msg_1"]);

  await assert.rejects(conversation.message("msg_9"), { code: "not_found" });
  await c.signOut();
});

test("loadAround reads the window in one request, with hasOlder and hasNewer", async () => {
  requests.length = 0;
  const c = client();
  const page = await c.conversation("cnv_1").loadAround("msg_5", { limit: 3 });
  assert.deepEqual(requests, ["/v1/conversations/cnv_1/messages?around_message_id=msg_5&limit=3"]);
  assert.deepEqual(
    page.data.map((m) => m.seq),
    [4, 5, 6],
  );
  assert.equal(page.hasOlder, true);
  assert.equal(page.hasNewer, false);

  requests.length = 0;
  await c.conversation("cnv_1").loadAround(5);
  assert.deepEqual(requests, ["/v1/conversations/cnv_1/messages?around_seq=5&limit=50"]);
  await c.signOut();
});

test("a jump past the newest held message keeps the messages in between reachable", async () => {
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
  const h = {
    ...events(),
    ...quiet,
    // The list read up to 10 before the app went to the background; 40 exist now.
    load: async () => range(1, 10),
    loadBefore: async () => ({ data: [], hasMore: false }),
    loadAfter: async (seq: number) => ({ data: range(seq + 1, 40), hasMore: false }),
    loadAround: async () => ({ data: range(28, 32), hasOlder: true, hasNewer: true }),
  };
  const state = open(h);
  await state.start();
  await state.jumpTo("m30");
  await flush();
  const seqs = () => state.get().messages.map((r) => (r.kind === "stored" ? r.message.seq : r.key));
  // The window does not join 1..10: 11..27 and 33..40 were never read.
  assert.deepEqual(seqs(), [28, 29, 30, 31, 32]);
  assert.equal(state.get().atLatest, false);
  assert.equal(state.get().hasNewer, true);
  // Reading newer reaches the end, and the list holds no hole below it.
  await state.loadNewer();
  assert.deepEqual(
    seqs(),
    range(28, 40).map((m) => m.seq),
  );
  assert.equal(state.get().atLatest, true);
  assert.equal(state.get().hasOlder, true);
});
