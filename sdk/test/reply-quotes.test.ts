// A reply's quote of its parent: read from the server's summary, kept current
// from the parent's own changes in a conversation's snapshot, kept by the store, and taken
// from what the device holds for a send still queued.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatClient } from "../dist/esm/client.js";
import { MemoryStore } from "../dist/esm/store.js";
import {
  isNewerCopy,
  type Message,
  type MessageParent,
  quoteOf,
  toMessage,
  type WireMessage,
} from "../dist/esm/types.js";
import { useStandInApi } from "./stand-in-api.ts";
import { events, flush, type Msg, msg, open, quiet } from "./stand-in-handle.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";

/** What every wire message here shares; `wire` adds the fields that follow its seq. */
const plain = {
  conversation_id: "cnv_1",
  sender_id: "u_bob",
  type: "text",
  attachments: [],
  parent_message_id: null,
  parent: null,
  metadata: {},
  mentioned_user_ids: [],
  mention_all: false,
  silent: false,
  moderation: "allowed",
  moderation_skipped: false,
  created_at: "2026-12-12T10:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
} satisfies Omit<WireMessage, "id" | "seq" | "version" | "client_message_id" | "text">;

const wire = (seq: number, extra: Partial<WireMessage> = {}): WireMessage => ({
  ...plain,
  id: `msg_${seq}`,
  seq,
  version: seq,
  client_message_id: `cm_${seq}`,
  text: `hello ${seq}`,
  ...extra,
});

/** The wire summary of message `seq` at `version`, as a reply to it carries it. */
const summary = (seq: number, version: number, text = `hello ${seq}`) => ({
  id: `msg_${seq}`,
  unavailable: false as const,
  seq,
  version,
  sender_id: "u_bob",
  type: "text" as const,
  text,
  attachments: [],
  created_at: "2026-12-12T10:00:00Z",
  edited_at: null,
  deleted_at: null,
  moderation: "allowed" as const,
});

const reply = (seq: number, parent: WireMessage["parent"]): Message =>
  toMessage(wire(seq, { parent_message_id: parent?.id ?? null, parent }));

test("a reply reads its parent's summary; an unavailable one keeps only its id", () => {
  const quoted = reply(5, summary(1, 3, "the parent"));
  assert.deepEqual(quoted.parent, {
    id: "msg_1",
    unavailable: false,
    seq: 1,
    version: 3,
    senderId: "u_bob",
    type: "text",
    customType: null,
    text: "the parent",
    attachments: [],
    createdAt: "2026-12-12T10:00:00Z",
    editedAt: null,
    deletedAt: null,
    moderation: "allowed",
  });

  assert.deepEqual(reply(5, { id: "msg_1", unavailable: true }).parent, {
    id: "msg_1",
    unavailable: true,
  });

  // A server from before quotes leaves the field out.
  const { parent: _parent, ...old } = wire(5, { parent_message_id: "msg_1" });
  assert.equal(toMessage(old as WireMessage).parent, null);
});

test("a quote made from a message keeps 300 characters, and nothing of a deleted one", () => {
  const long = toMessage(wire(1, { text: "😀".repeat(310) }));
  assert.equal(quoteOf(long).text, "😀".repeat(300));

  const tombstone = toMessage(
    wire(1, {
      version: 4,
      text: null,
      deleted_at: "2026-12-12T11:00:00Z",
      attachments: [],
    }),
  );
  assert.deepEqual(quoteOf(tombstone), {
    ...quoteOf(toMessage(wire(1))),
    version: 4,
    text: null,
    deletedAt: "2026-12-12T11:00:00Z",
  });
});

test("a quote keeps 300 characters as people see them, not cutting one in two", () => {
  const thumbs = toMessage(wire(1, { text: "👍🏽".repeat(310) }));
  assert.equal(quoteOf(thumbs).text, "👍🏽".repeat(300));
});

test("the same version of a reply quoting a newer parent is a newer copy, never an older one", async () => {
  const before = reply(5, summary(1, 1));
  const edited = reply(5, summary(1, 2, "edited"));
  assert.equal(isNewerCopy(edited, before), true);
  assert.equal(isNewerCopy(before, edited), false);
  // A parent the reader may no longer see stays unavailable: its old summary never returns.
  const gone = reply(5, { id: "msg_1", unavailable: true });
  assert.equal(isNewerCopy(gone, edited), true);
  assert.equal(isNewerCopy(edited, gone), false);
  // A copy stored before quotes has none: any quote is newer.
  const { parent: _parent, ...old } = before;
  assert.equal(isNewerCopy(before, old as Message), true);

  const store = new MemoryStore();
  await store.saveMessages([before]);
  await store.saveChanges([edited]);
  await store.saveMessages([before]);
  assert.equal((await store.messages("cnv_1", 10))[0]?.parent, edited.parent);
});

/** A stand-in handle whose store holds `held`, with the quotes it learned in `quotes`. */
function handle(held: Msg[], quotes = new Map<string, MessageParent>()) {
  return {
    ...events(),
    ...quiet,
    stored: async () => held,
    load: async () => held,
    loadBefore: async () => ({ data: [], hasMore: false }),
    quote: (id: string) => quotes.get(id),
  };
}

/** Message `seq` replying to message `parentSeq`, quoting it at `version`. */
const replyMsg = (seq: number, parentSeq: number, version: number, text = `hello ${parentSeq}`) =>
  msg(seq, {
    parentMessageId: `m${parentSeq}`,
    parent: {
      id: `m${parentSeq}`,
      unavailable: false,
      seq: parentSeq,
      version,
      senderId: "bob",
      type: "text",
      text,
      attachments: [],
      createdAt: "2026-12-12T10:00:00Z",
      editedAt: null,
      deletedAt: null,
      moderation: "allowed",
    },
  } as Partial<Msg>);

/** Starts `state` with one subscriber, as a mounted screen; returns the unsubscribe. */
const watched = async (state: ReturnType<typeof open>) => {
  await state.start();
  return state.subscribe(() => {});
};

const quoteShown = (state: ReturnType<typeof open>, key: string) => {
  const row = state.get().messages.find((r) => r.key === key);
  return row?.kind === "stored" ? row.message.parent : row?.local.parent;
};

test("a reply shows its parent as the list holds it, kept current by the parent's changes", async () => {
  const h = handle([msg(1), replyMsg(2, 1, 1)]);
  const state = open(h);
  await state.start();
  assert.equal(quoteShown(state, "m2")?.unavailable, false);

  // The parent is edited: the reply shows the edit, with no change of its own.
  h.emit("message.updated", msg(1, { version: 5, text: "edited" }));
  const quote = quoteShown(state, "m2");
  assert.equal(quote?.unavailable === false && quote.text, "edited");
  assert.equal(quote?.unavailable === false && quote.version, 5);

  // Rows that did not change keep their identity.
  const rows = state.get().messages;
  h.emit("typing", { userId: "bob", state: "start" });
  assert.equal(state.get().messages, rows);

  // Deleted, it is quoted as deleted.
  h.emit(
    "message.deleted",
    msg(1, { version: 6, text: null, deletedAt: "2026-12-12T11:00:00Z" } as Partial<Msg>),
  );
  const deleted = quoteShown(state, "m2");
  assert.equal(deleted?.unavailable === false && deleted.deletedAt, "2026-12-12T11:00:00Z");
  assert.equal(deleted?.unavailable === false && deleted.text, null);
});

test("a reply to a message the list does not hold shows the newest quote the handle learned", async () => {
  const quotes = new Map<string, MessageParent>();
  const h = handle([replyMsg(900, 1, 1)], quotes);
  const state = open(h);
  await state.start();
  assert.equal(
    quoteShown(state, "m900")?.unavailable === false && quoteShown(state, "m900")?.version,
    1,
  );

  // An older quote changes nothing; a newer one, announced by quote.updated, shows.
  quotes.set("m1", { ...(replyMsg(0, 1, 0).parent as MessageParent) });
  h.emit("quote.updated", quotes.get("m1"));
  const shown = state.get().messages;
  assert.equal(
    quoteShown(state, "m900")?.unavailable === false && quoteShown(state, "m900")?.version,
    1,
  );

  quotes.set("m1", replyMsg(0, 1, 7, "edited far back").parent as MessageParent);
  h.emit("quote.updated", quotes.get("m1"));
  assert.notEqual(state.get().messages, shown);
  const quote = quoteShown(state, "m900");
  assert.equal(quote?.unavailable === false && quote.text, "edited far back");
});

test("a queued reply shows the parent the list holds, and the parent's changes", async () => {
  const local = {
    clientMessageId: "c-local",
    conversationId: "c",
    text: "re",
    attachments: [],
    parentMessageId: "m1",
    parent: null,
    mentionedUserIds: [],
    mentionAll: false,
    metadata: {},
    status: "queued",
    error: null,
  };
  const h = { ...handle([msg(1)]), pending: async () => [local] };
  const state = open(h);
  await state.start();
  await flush();
  assert.equal(
    quoteShown(state, "c-local")?.unavailable === false && quoteShown(state, "c-local")?.text,
    "hello 1",
  );

  h.emit("message.updated", msg(1, { version: 3, text: "edited" }));
  assert.equal(
    quoteShown(state, "c-local")?.unavailable === false && quoteShown(state, "c-local")?.text,
    "edited",
  );
});

const requests: string[] = [];
test("a renewal whose copy is not kept, quoting an older parent, backs off instead of asking again at once", async () => {
  let asks = 0;
  const soon = (ms: number) => [{ expiresAt: new Date(Date.now() + ms).toISOString() }];
  const h = {
    ...handle([{ ...replyMsg(2, 1, 3), attachments: soon(1_000) }]),
    renewLinks: async (ms: Msg[]) => {
      asks++;
      // A copy read before the parent's latest edit: an older quote than held, not kept.
      const renewed = ms.map((m) => ({
        ...m,
        attachments: soon(86_400_000),
        parent: replyMsg(2, 1, 2).parent,
      }));
      for (const m of renewed) h.emit("message.updated", m);
      return renewed;
    },
  };
  // Ten turns: enough for a renewal loop to show itself as a second ask.
  const stop = await watched(open(h));
  for (const _ of Array.from({ length: 10 })) await flush();
  stop();
  assert.equal(asks, 1);
});

const api = useStandInApi((req, res) => {
  requests.push(req.url ?? "");
  res.statusCode = 503;
  res.end();
});
useUnreachableSocket();

test("a send replying to a message the store holds is queued with its quote, without a request", async () => {
  const store = new MemoryStore();
  await store.saveOwner("u_me");
  await store.saveMessages([toMessage(wire(1, { text: "far back" }))]);
  const c = new ChatClient({ token: "t", userId: "u_me", apiUrl: api.baseUrl, store });
  const conversation = c.conversation("cnv_1");

  const queued = new Promise<{ parent: MessageParent | null }>((resolve) =>
    conversation.on("message.pending", (l) => resolve(l)),
  );
  void conversation.send({ text: "re", parentMessageId: "msg_1" }).catch(() => undefined);
  const local = await queued;
  assert.equal(local.parent?.unavailable === false && local.parent.text, "far back");
  assert.equal((await conversation.pending())[0]?.parent?.id, "msg_1");
  assert.deepEqual(
    requests.filter((u) => u.includes("/messages")),
    [],
  );

  // Unknown to the device, the queued reply has no quote until the server stores it.
  const unknown = new Promise<{ parent: MessageParent | null }>((resolve) =>
    conversation.on("message.pending", (l) => {
      if (l.parentMessageId === "msg_404") resolve(l);
    }),
  );
  void conversation.send({ text: "re", parentMessageId: "msg_404" }).catch(() => undefined);
  assert.equal((await unknown).parent, null);
  await c.signOut();
});

test("a reply waiting for its quote from the store keeps its place before the sends after it", async () => {
  const store = new MemoryStore();
  await store.saveOwner("u_me");
  await store.saveMessages([toMessage(wire(1, { text: "far back" }))]);
  const c = new ChatClient({ token: "t", userId: "u_me", apiUrl: api.baseUrl, store });
  const conversation = c.conversation("cnv_1");

  const order: string[] = [];
  const both = new Promise<void>((resolve) =>
    conversation.on("message.pending", (l) => {
      if (!order.includes(l.clientMessageId)) order.push(l.clientMessageId);
      if (order.length === 2) resolve();
    }),
  );
  void conversation
    .send({ clientMessageId: "first", text: "re", parentMessageId: "msg_1" })
    .catch(() => undefined);
  void conversation.send({ clientMessageId: "second", text: "after" }).catch(() => undefined);
  await both;
  assert.deepEqual(order, ["first", "second"]);
  assert.deepEqual(
    (await conversation.pending()).map((l) => l.clientMessageId),
    ["first", "second"],
  );
  await c.signOut();
});

test("a deleted reply shows no quote, though the list holds its parent", async () => {
  const h = handle([msg(1), replyMsg(2, 1, 1)]);
  const state = open(h);
  await state.start();
  h.emit(
    "message.deleted",
    msg(2, {
      version: 3,
      parentMessageId: "m1",
      parent: null,
      deletedAt: "2026-12-12T11:00:00Z",
    } as Partial<Msg>),
  );
  assert.equal(quoteShown(state, "m2"), null);
});

test("a delete of a reply still looking up its quote follows it in the queue", async () => {
  const store = new MemoryStore();
  await store.saveOwner("u_me");
  await store.saveMessages([toMessage(wire(1, { text: "far back" }))]);
  const c = new ChatClient({ token: "t", userId: "u_me", apiUrl: api.baseUrl, store });
  const conversation = c.conversation("cnv_1");

  void conversation
    .send({ clientMessageId: "oops", text: "re", parentMessageId: "msg_1" })
    .catch(() => undefined);
  // Deleting a send still queued takes it out of the queue.
  await conversation.delete({ clientMessageId: "oops" });
  assert.deepEqual(await conversation.pending(), []);
  await c.signOut();
});
