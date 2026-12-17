// Unit tests for a conversation's snapshot: what the device holds shows first,
// the server's page adds to it, a queued send keeps its row once stored, rows that did not
// change keep their identity, and a burst of events is one notification.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import type { ConversationState } from "../dist/esm/conversation-state.js";
import { events, flush, type Msg, msg, open, quiet } from "./stand-in-handle.ts";

/** A stand-in handle: reads answer from the given functions, events go out with emit(). */
function handle(
  opts: {
    stored?: () => Promise<Msg[]>;
    load?: () => Promise<Msg[]>;
    loadBefore?: (seq: number) => Promise<{ data: Msg[]; hasMore: boolean }>;
    pending?: () => Promise<unknown[]>;
    pendingReactions?: () => Promise<unknown[]>;
    renewLinks?: (messages: Msg[]) => Promise<Msg[]>;
    userId?: string | null | (() => string | null);
    get?: () => Promise<unknown>;
    heldConversation?: () => unknown;
  } = {},
) {
  return {
    ...events(),
    ...quiet,
    reads: 0,
    load(this: { reads: number }) {
      this.reads++;
      return (opts.load ?? (async () => []))();
    },
    loadBefore: opts.loadBefore ?? (async () => ({ data: [], hasMore: false })),
    stored: opts.stored ?? quiet.stored,
    pending: opts.pending ?? quiet.pending,
    pendingReactions: opts.pendingReactions ?? quiet.pendingReactions,
    userId:
      typeof opts.userId === "function"
        ? opts.userId
        : () => (opts.userId === undefined ? "me" : opts.userId),
    renewLinks: opts.renewLinks ?? quiet.renewLinks,
    get: opts.get ?? quiet.get,
    heldConversation: opts.heldConversation ?? quiet.heldConversation,
  };
}

test("what the device holds shows before the server's page, which adds to it", async () => {
  let answer: (m: Msg[]) => void = () => {};
  const h = handle({
    stored: async () => [msg(9), msg(10)],
    load: () => new Promise((resolve) => (answer = resolve)),
  });
  const state = open(h);
  void state.start();
  await flush();
  assert.equal(state.get().status, "ready");
  assert.deepEqual(
    state.get().messages.map((r) => r.key),
    ["m9", "m10"],
  );

  answer([msg(10), msg(11)]);
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => r.key),
    ["m9", "m10", "m11"],
  );
  assert.equal(state.get().hasOlder, true);
});

test("a queued send keeps its key when its message is stored", async () => {
  const h = handle();
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "queued", text: "hi" });
  await flush();
  const queued = state.get().messages[0];
  assert.equal(queued?.kind, "local");
  assert.equal(queued?.key, "x");

  // Its push came before its reply: one row still, the queued one.
  const stored = msg(1, { clientMessageId: "x", senderId: "me" });
  h.emit("message.new", stored);
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [["local", "x"]],
  );

  h.emit("message.sent", { clientMessageId: "x", message: stored });
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [["stored", "x"]],
  );
});

test("a queued send's row takes its message as soon as the reply names it", async () => {
  const h = handle();
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "sending", text: "hi" });
  h.emit("message.sent", { clientMessageId: "x", message: msg(1, { clientMessageId: "x" }) });
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [["stored", "x"]],
  );
  // message.new of the same message after it changes nothing.
  const before = state.get();
  h.emit("message.new", msg(1, { clientMessageId: "x" }));
  await flush();
  assert.equal(state.get(), before);
});

test("another member's message with a queued send's clientMessageId never takes its row", async () => {
  const h = handle();
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "sending", text: "mine" });
  // Bob's app chose the same clientMessageId; ids are unique per sender only.
  const bobs = msg(1, { clientMessageId: "x", senderId: "bob", text: "bob's" });
  h.emit("message.new", bobs);
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [["local", "x"]],
  );

  const mine = msg(2, { clientMessageId: "x", senderId: "me", text: "mine" });
  h.emit("message.sent", { clientMessageId: "x", message: mine });
  h.emit("message.new", mine);
  await flush();
  const rows = state.get().messages;
  assert.deepEqual(
    rows.map((r) => [r.kind, r.key]),
    [
      ["stored", "m1"],
      ["stored", "x"],
    ],
  );
  assert.equal(rows[1]?.kind === "stored" && rows[1].message.senderId, "me");
});

test("a failed send stays where it was sent while later messages show below it", async () => {
  // Bug: every local row went after the stored messages, so each message that came after a
  // failed send pushed it down, and a new send showed above it.
  const h = handle({ load: async () => [msg(1), msg(2)] });
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "a", status: "failed", text: "a", afterSeq: 2 });
  h.emit("message.pending", { clientMessageId: "b", status: "failed", text: "b", afterSeq: 2 });
  h.emit("message.pending", { clientMessageId: "old", status: "failed", afterSeq: null });
  h.emit("message.new", msg(3));
  h.emit("message.pending", { clientMessageId: "c", status: "sending", text: "c", afterSeq: 3 });
  await flush();
  const keys = () => state.get().messages.map((r) => r.key);
  // Failed ones after the message they followed, in the order sent; one from an older SDK
  // version, with no afterSeq, and the one on the wire at the end.
  assert.deepEqual(keys(), ["m1", "m2", "a", "b", "m3", "old", "c"]);

  // Retried, it is queued at the end, where the server stores it.
  h.emit("message.pending", { clientMessageId: "a", status: "queued", text: "a", afterSeq: 3 });
  await flush();
  assert.deepEqual(keys(), ["m1", "m2", "b", "m3", "a", "old", "c"]);
});

test("another member's message already shown stays beside a send with its clientMessageId", async () => {
  for (const status of ["sending", "failed"]) {
    const h = handle({ load: async () => [msg(1, { clientMessageId: "x" })] });
    const state = open(h);
    await state.start();
    assert.equal(state.get().messages[0]?.key, "m1");
    h.emit("message.pending", { clientMessageId: "x", status, text: "mine", afterSeq: 1 });
    await flush();
    assert.deepEqual(
      state.get().messages.map((r) => [r.kind, r.key]),
      [
        ["stored", "m1"],
        ["local", "x"],
      ],
      status,
    );
  }
});

test("a pending() read from before a send was stored does not queue it again", async () => {
  let answer: (l: unknown[]) => void = () => {};
  const h = handle({ pending: () => new Promise((resolve) => (answer = resolve)) });
  const state = open(h);
  void state.start();
  h.emit("message.sent", { clientMessageId: "x", message: msg(1, { clientMessageId: "x" }) });
  answer([{ clientMessageId: "x", status: "sending", text: "hi" }]);
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [["stored", "m1"]],
  );
});

test("a send again with the clientMessageId of a message shown keeps that row's key", async () => {
  const mine = msg(1, { clientMessageId: "x", senderId: "me" });
  const h = handle({ load: async () => [mine] });
  const state = open(h);
  await state.start();
  assert.equal(state.get().messages[0]?.key, "m1");
  h.emit("message.pending", { clientMessageId: "x", status: "sending", text: "hello 1" });
  // The server answers with the message it stored the first time.
  h.emit("message.sent", { clientMessageId: "x", message: mine });
  await flush();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [["stored", "m1"]],
  );
});

test("a message shown stays after a reset history while a send with its clientMessageId waits", async () => {
  const h = handle({ load: async () => [msg(1, { clientMessageId: "x" })] });
  const state = open(h);
  await state.start();
  assert.equal(state.get().messages[0]?.key, "m1");
  h.emit("message.pending", { clientMessageId: "x", status: "sending", text: "mine" });
  h.emit("history.reset", {});
  await flush();
  await state.start();
  assert.deepEqual(
    state.get().messages.map((r) => [r.kind, r.key]),
    [
      ["stored", "m1"],
      ["local", "x"],
    ],
  );
});

test("rows that did not change keep their identity, and a typing event keeps the list", async () => {
  const h = handle({ load: async () => [msg(1), msg(2)] });
  const state = open(h);
  await state.start();
  const before = state.get();

  h.emit("message.updated", msg(2, { version: 5, text: "edited" }));
  await flush();
  const after = state.get();
  assert.notEqual(after, before);
  assert.equal(after.messages[0], before.messages[0]);
  assert.notEqual(after.messages[1], before.messages[1]);

  h.emit("typing", { userId: "bob", state: "start" });
  await flush();
  assert.equal(state.get().messages, after.messages);
  assert.deepEqual(state.get().typing, ["bob"]);
});

test("an older version of a message never replaces a newer one", async () => {
  const h = handle({ load: async () => [msg(1, { version: 7, text: "new" })] });
  const state = open(h);
  await state.start();
  h.emit("message.updated", msg(1, { version: 3, text: "old" }));
  await flush();
  const row = state.get().messages[0];
  assert.equal(row?.kind === "stored" && row.message.text, "new");
});

test("a burst of events is one notification", async () => {
  const h = handle();
  const state = open(h);
  await state.start();
  let calls = 0;
  state.subscribe(() => calls++);
  for (let seq = 1; seq <= 200; seq++) h.emit("message.new", msg(seq));
  await flush();
  assert.equal(calls, 1);
  assert.equal(state.get().messages.length, 200);
});

test("get() returns the same snapshot until something changes", async () => {
  const h = handle({ load: async () => [msg(1)] });
  const state = open(h);
  await state.start();
  assert.equal(state.get(), state.get());
  // A receipt that moves no status leaves the snapshot as it was.
  const before = state.get();
  h.emit("member.read", { userId: "bob", seq: 1 });
  await flush();
  assert.equal(state.get(), before);
});

test("a live read receipt moves the reader's readSeq in the conversation", async () => {
  const h = handle({
    load: async () => [msg(1), msg(2)],
    get: async () => ({
      id: "c",
      state: "active",
      members: [
        { userId: "me", readSeq: 2, deliveredSeq: 2 },
        { userId: "bob", readSeq: 1, deliveredSeq: 1 },
      ],
    }),
  });
  const state = open(h);
  await state.start();
  h.emit("member.read", { userId: "bob", seq: 2 });
  await flush();
  assert.deepEqual(
    state.get().conversation?.members.map((m) => [m.userId, m.readSeq, m.deliveredSeq]),
    [
      ["me", 2, 2],
      ["bob", 2, 2],
    ],
  );
});

test("offline, the conversation comes from the inbox's copy until the server's", async () => {
  const held = { id: "c", state: "active", members: [{ userId: "me", readSeq: 4 }] };
  const h = handle({
    load: async () => Promise.reject(new Error("offline")),
    stored: async () => [msg(4), msg(5)],
    heldConversation: () => held,
    get: async () => Promise.reject(new Error("offline")),
  });
  const state = open(h);
  await state.start();
  assert.equal(state.get().conversation, held);
});

test("loadOlder adds the page before the oldest message and learns when none are left", async () => {
  const asked: number[] = [];
  const h = handle({
    load: async () => [msg(51), msg(52)],
    loadBefore: async (seq) => {
      asked.push(seq);
      return { data: [msg(49), msg(50)], hasMore: false };
    },
  });
  const state = open(h);
  await state.start();
  await state.loadOlder();
  assert.deepEqual(asked, [51]);
  assert.deepEqual(
    state.get().messages.map((r) => r.key),
    ["m49", "m50", "m51", "m52"],
  );
  assert.equal(state.get().hasOlder, false);
  await state.loadOlder();
  assert.deepEqual(asked, [51]);
});

test("a failed first read shows the error, and start() reads again", async () => {
  let fail = true;
  const h = handle({
    load: async () => {
      if (fail) throw new Error("offline");
      return [msg(1)];
    },
  });
  const state = open(h);
  await state.start();
  assert.equal(state.get().status, "error");
  assert.equal((state.get().error as Error).message, "offline");

  fail = false;
  await state.start();
  assert.equal(state.get().status, "ready");
  assert.equal(state.get().error, null);
  assert.equal(h.reads, 2);
});

test("a discarded send leaves the list, and a reset history reads the conversation again", async () => {
  const h = handle({ load: async () => [msg(1)] });
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "failed", text: "hi" });
  await flush();
  assert.equal(state.get().messages.length, 2);
  h.emit("message.unsent", { clientMessageId: "x" });
  await flush();
  assert.equal(state.get().messages.length, 1);

  h.emit("history.reset", { conversationId: "c" });
  await flush();
  assert.equal(h.reads, 2);
  assert.equal(state.get().status, "ready");
});

test("queued sends shown before any stored message still learn that older ones exist", async () => {
  const h = handle({
    pending: async () => [{ clientMessageId: "x", status: "queued", text: "hi" }],
    load: async () => [msg(51), msg(52)],
  });
  const state = open(h);
  await state.start();
  assert.equal(state.get().status, "ready");
  assert.equal(state.get().hasOlder, true);
});

test("shown() resolves once the device's messages show, before the server answers", async () => {
  let answer: (m: Msg[]) => void = () => {};
  const h = handle({
    stored: async () => [msg(9)],
    load: () => new Promise((resolve) => (answer = resolve)),
  });
  const state = open(h);
  const first = state.shown();
  assert.equal(state.shown(), first, "the same promise while it waits");
  await first;
  assert.equal(state.get().status, "ready");
  answer([msg(9), msg(10)]);
  await state.start();
  assert.equal(state.get().messages.length, 2);
});

test("shown() resolves when the first read fails", async () => {
  const state = open(
    handle({
      load: async () => {
        throw new Error("offline");
      },
    }),
  );
  await state.shown();
  assert.equal(state.get().status, "error");
});

test("a reset history keeps a deleted conversation deleted when its read fails", async () => {
  const h = handle();
  const state = open(h);
  await state.start();
  h.emit("conversation.deleted", { conversationId: "c" });
  await flush();
  assert.equal(state.get().deleted, true);
  h.get = async () => {
    throw new Error("not found");
  };
  h.emit("history.reset", {});
  await flush();
  assert.equal(state.get().deleted, true);
});

test("shown() keeps returning the same settled promise until start() retries after failure", async () => {
  let fail = true;
  const h = handle({
    load: async () => {
      if (fail) throw new Error("offline");
      return [msg(1)];
    },
  });
  const state = open(h);
  const first = state.shown();
  await first;
  assert.equal(state.get().status, "error");
  assert.equal(state.shown(), first, "same settled promise on error without restarting");
  assert.equal(h.reads, 1);

  fail = false;
  const retry = state.start();
  const second = state.shown();
  assert.notEqual(second, first, "new promise once start() retries after failure");
  await retry;
  await second;
  assert.equal(state.get().status, "ready");
  assert.equal(state.shown(), second, "same settled promise while ready");
});

test("shown() stays settled by a post-reset read when history.reset arrives while loading", async () => {
  let calls = 0;
  let releaseFirst: (m: Msg[]) => void = () => {};
  let firstInFlight: () => void = () => {};
  const firstStarted = new Promise<void>((r) => (firstInFlight = r));
  let releaseSecond: (m: Msg[]) => void = () => {};
  let secondInFlight: () => void = () => {};
  const secondStarted = new Promise<void>((r) => (secondInFlight = r));

  const h = handle({
    load: () => {
      calls++;
      if (calls === 1) {
        firstInFlight();
        return new Promise((r) => (releaseFirst = r));
      }
      secondInFlight();
      return new Promise((r) => (releaseSecond = r));
    },
  });

  const state = open(h);
  const firstShown = state.shown();
  await firstStarted;
  assert.equal(state.get().status, "loading");

  h.emit("history.reset", {});
  await secondStarted;
  assert.equal(state.shown(), firstShown, "pending shown() promise survives history.reset");

  releaseFirst([msg(1)]);
  await flush();
  assert.equal(state.get().status, "loading");

  let resolved = false;
  void firstShown.then(() => {
    resolved = true;
  });
  await Promise.resolve();
  assert.equal(resolved, false);

  releaseSecond([msg(2)]);
  await firstShown;
  assert.equal(state.get().status, "ready");
  assert.deepEqual(
    state.get().messages.map((m) => m.key),
    ["m2"],
  );
  assert.equal(state.shown(), firstShown, "keeps returning settled promise after post-reset show");
});

/** An attachment whose signed links expire `inMs` from now. */
const links = (inMs: number) => [{ expiresAt: new Date(Date.now() + inMs).toISOString() }];

test("a UI's subscription renews links ten minutes before they expire, and stops with it", async () => {
  const asked: string[][] = [];
  let state: ConversationState | null = null;
  const h = handle({
    stored: async () => [
      msg(1, { attachments: links(60_000) }),
      msg(2, { attachments: links(86_400_000) }),
    ],
    renewLinks: async (ms) => {
      asked.push(ms.map((m) => m.id));
      const renewed = ms.map((m) => ({ ...m, attachments: links(86_400_000) }));
      for (const m of renewed) h.emit("message.updated", m);
      return renewed;
    },
  });
  state = open(h);
  await state.start();
  // Nothing renews while no UI subscribes.
  await flush();
  assert.deepEqual(asked, []);
  const stop = state.subscribe(() => {});
  await flush();
  await flush();
  assert.deepEqual(asked, [["m1"]]);
  const row = state.get().messages.find((r) => r.key === "m1");
  assert.ok(row?.kind === "stored");
  assert.ok(Date.parse(row.message.attachments[0]?.expiresAt ?? "") > Date.now() + 3_600_000);
  stop();
  // The same version with links that expire sooner never replaces the renewed copy.
  h.emit("message.updated", msg(1, { attachments: links(60_000) }));
  const kept = state.get().messages.find((r) => r.key === "m1");
  assert.ok(kept?.kind === "stored");
  assert.equal(kept.message, row.message);
});

test("a message a renewal does not bring back is not asked for again, until a newer copy", async () => {
  let asks = 0;
  const h = handle({
    stored: async () => [msg(1, { attachments: links(1_000) })],
    renewLinks: async () => {
      asks++;
      return [];
    },
  });
  const state = open(h);
  await state.start();
  const stop = state.subscribe(() => {});
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(asks, 1);
  // An edit arrives with links that are again due: it is renewable once more.
  h.emit("message.updated", msg(1, { version: 2, attachments: links(0) }));
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(asks, 2);
  stop();
});

test("links that come back still due back off instead of renewing again at once", async () => {
  let asks = 0;
  const h = handle({
    stored: async () => [msg(1, { attachments: links(-2_000) })],
    // As on a device whose clock runs a day ahead: renewed links look expired already.
    renewLinks: async (ms) => {
      asks++;
      const renewed = ms.map((m) => ({ ...m, attachments: links(-1_000) }));
      for (const m of renewed) h.emit("message.updated", m);
      return renewed;
    },
  });
  const state = open(h);
  await state.start();
  const stop = state.subscribe(() => {});
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(asks, 1);
  stop();
});

test("a stored message from an earlier SDK version, without expiresAt, schedules no renewal", async () => {
  let asks = 0;
  const h = handle({
    stored: async () => [msg(1, { attachments: [{}] })],
    renewLinks: async () => {
      asks++;
      return [];
    },
  });
  const state = open(h);
  await state.start();
  // Count the timers set while a UI subscribes: an unreadable expiry once renewed without end.
  const real = globalThis.setTimeout;
  let timers = 0;
  const counting = ((...args: Parameters<typeof setTimeout>) => {
    timers++;
    return real(...args);
  }) as typeof setTimeout;
  globalThis.setTimeout = counting;
  let stop = () => {};
  try {
    stop = state.subscribe(() => {});
    for (let i = 0; i < 5; i++) await new Promise((resolve) => real(resolve, 5));
  } finally {
    globalThis.setTimeout = real;
    stop();
  }
  assert.equal(asks, 0);
  assert.equal(timers, 0);
});

/** One of your reactions still queued, as `reaction.pending` gives it. */
const pendingReaction = (writeId: string, message: unknown, added = true, kind = "heart") => ({
  writeId,
  conversationId: "c",
  message,
  kind,
  added,
  status: "queued",
  createdAt: "2026-12-12T00:00:00.000Z",
});

const reactionsOf = (state: ConversationState, at = 0) => {
  const row = state.get().messages[at];
  return row?.kind === "stored" ? row.message.reactions.map((r) => `${r.userId}:${r.kind}`) : null;
};

test("a queued reaction shows on its message at once and stays until the server's copy has it", async () => {
  const h = handle({ load: async () => [msg(1)] });
  const state = open(h);
  await state.start();
  h.emit("reaction.pending", pendingReaction("r1", "m1"));
  await flush();
  assert.deepEqual(reactionsOf(state), ["me:heart"]);
  // A rebuild with nothing new keeps the same message object.
  const shown = state.get().messages[0];
  h.emit("typing", { userId: "bob", state: "start" });
  await flush();
  assert.equal(state.get().messages[0], shown);

  const after = msg(1, {
    version: 2,
    reactions: [{ kind: "heart", userId: "me", createdAt: "2026-12-12T00:00:01Z" }],
  });
  h.emit("reaction.sent", { writeId: "r1", message: after });
  await flush();
  assert.deepEqual(reactionsOf(state), ["me:heart"]);
  const row = state.get().messages[0];
  assert.equal(row?.kind === "stored" && row.message, after);
});

test("the reaction's own event before the reply counts it once", async () => {
  const h = handle({ load: async () => [msg(1)] });
  const state = open(h);
  await state.start();
  h.emit("reaction.pending", pendingReaction("r1", "m1"));
  const after = msg(1, {
    version: 2,
    reactions: [{ kind: "heart", userId: "me", createdAt: "2026-12-12T00:00:01Z" }],
  });
  h.emit("reaction.added", { message: after, reaction: after.reactions[0] });
  await flush();
  assert.deepEqual(reactionsOf(state), ["me:heart"]);
});

test("a queued removal takes your reaction off, and comes back when it is unsent", async () => {
  const held = msg(1, {
    reactions: [
      { kind: "heart", userId: "me", createdAt: "2026-12-12T00:00:00Z" },
      { kind: "heart", userId: "bob", createdAt: "2026-12-12T00:00:00Z" },
    ],
  });
  const h = handle({ load: async () => [held] });
  const state = open(h);
  await state.start();
  h.emit("reaction.pending", pendingReaction("r1", "m1", false));
  await flush();
  assert.deepEqual(reactionsOf(state), ["bob:heart"]);

  // Refused or discarded: the message shows as the server has it.
  h.emit("reaction.unsent", pendingReaction("r1", "m1", false));
  await flush();
  assert.deepEqual(reactionsOf(state), ["me:heart", "bob:heart"]);
  const row = state.get().messages[0];
  assert.equal(row?.kind === "stored" && row.message, held);
});

test("reactions apply in queue order, whatever time their ids carry", async () => {
  const h = handle({ load: async () => [msg(1)] });
  const state = open(h);
  await state.start();
  // An add on the wire, then a remove queued after it on a clock that stepped back: its
  // id sorts first, yet the remove, applied last, wins.
  h.emit("reaction.pending", { ...pendingReaction("z-add", "m1"), status: "sending" });
  h.emit("reaction.pending", pendingReaction("a-remove", "m1", false));
  await flush();
  assert.deepEqual(reactionsOf(state), []);
});

/** A state whose first read waits for `answer` to give the reactions still queued. */
function readingReactions() {
  let answer: (r: unknown[]) => void = () => {};
  const h = handle({
    stored: async () => [msg(1)],
    pendingReactions: () => new Promise((resolve) => (answer = resolve)),
  });
  const state = open(h);
  const started = state.start();
  return { h, state, started, answer: (r: unknown[]) => answer(r) };
}

test("the first read keeps queue order when a reaction changed during it", async () => {
  const { h, state, started, answer } = readingReactions();
  // The later remove goes on the wire while the read runs; the add stays first.
  h.emit("reaction.pending", { ...pendingReaction("r2", "m1", false), status: "sending" });
  answer([pendingReaction("r1", "m1"), pendingReaction("r2", "m1", false)]);
  await started;
  assert.deepEqual(reactionsOf(state), []);
});

test("reactions still queued at a restart show from the first read", async () => {
  const h = handle({
    stored: async () => [msg(1)],
    pendingReactions: async () => [pendingReaction("r1", "m1", true, "fire")],
  });
  const state = open(h);
  await state.start();
  assert.deepEqual(reactionsOf(state), ["me:fire"]);
});

test("a reaction answered while the first read ran does not come back from it", async () => {
  const { h, state, started, answer } = readingReactions();
  h.emit("reaction.unsent", pendingReaction("r1", "m1"));
  answer([pendingReaction("r1", "m1")]);
  await started;
  assert.deepEqual(reactionsOf(state), []);
});

test("a reaction to your send still queued shows once the send is stored", async () => {
  const h = handle();
  const state = open(h);
  await state.start();
  h.emit("message.pending", { clientMessageId: "x", status: "queued", text: "hi" });
  h.emit("reaction.pending", pendingReaction("r1", { clientMessageId: "x" }));
  const stored = msg(1, { clientMessageId: "x", senderId: "me" });
  h.emit("message.sent", { clientMessageId: "x", message: stored });
  await flush();
  assert.deepEqual(reactionsOf(state), ["me:heart"]);
  // Another member's message with that clientMessageId takes none of it.
  h.emit("message.new", msg(2, { clientMessageId: "x" }));
  await flush();
  assert.deepEqual(reactionsOf(state, 1), []);
});

test("nothing is overlaid before the user is known, nor on a deleted message", async () => {
  const unknown = handle({ load: async () => [msg(1)], userId: null });
  const a = open(unknown);
  await a.start();
  unknown.emit("reaction.pending", pendingReaction("r1", "m1"));
  await flush();
  assert.deepEqual(reactionsOf(a), []);

  const h = handle({ load: async () => [msg(1, { deletedAt: "2026-12-12T00:00:00Z" })] });
  const b = open(h);
  await b.start();
  h.emit("reaction.pending", pendingReaction("r1", "m1"));
  await flush();
  assert.deepEqual(reactionsOf(b), []);
});

test("reactions still queued show once the client learns its user", async () => {
  let me: string | null = null;
  const h = handle({ load: async () => [msg(1)], userId: () => me });
  const state = open(h);
  await state.start();
  h.emit("reaction.pending", pendingReaction("r1", "m1"));
  await flush();
  assert.deepEqual(reactionsOf(state), []);
  me = "me";
  state.userKnown();
  await flush();
  assert.deepEqual(reactionsOf(state), ["me:heart"]);
});

/**
 * A started state whose one stored message has links due in half a second, and whose every
 * renewal brings links lasting `lifetimeMs`, under mocked timers. `settle` lets the timers
 * and promises due now run.
 */
const renewing = async (t: TestContext, lifetimeMs: number) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const counter = { asks: 0 };
  const h = handle({
    stored: async () => [msg(1, { attachments: links(500) })],
    renewLinks: async (ms) => {
      counter.asks++;
      const renewed = ms.map((m) => ({ ...m, attachments: links(lifetimeMs) }));
      for (const m of renewed) h.emit("message.updated", m);
      return renewed;
    },
  });
  const state = open(h);
  await state.start();
  t.after(state.subscribe(() => {}));
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(0);
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  return { counter, settle };
};

test("links of a minute, as an environment may sign them, renew before they expire and not at once", async (t) => {
  // The environment signs links for a minute; each renewal brings links of that lifetime.
  const { counter, settle } = await renewing(t, 60_000);
  // The device's copy, read at a time not known, renews at once.
  await settle();
  assert.equal(counter.asks, 1);
  // The renewed copy's links last a minute: renewed 30 s before they expire, not ten
  // minutes before, which would ask again at once and without end.
  t.mock.timers.tick(29_000);
  await settle();
  assert.equal(counter.asks, 1, "not renewed again at once");
  t.mock.timers.tick(1_500);
  await settle();
  assert.equal(counter.asks, 2, "renewed again 30 s before the links expired");
});

test("short links on a device whose clock runs a little ahead keep renewing, never backing off", async (t) => {
  // Links of a minute, seen from a clock 35 s ahead: each renewed copy looks due at once,
  // but lasts longer than the one it replaces.
  const { counter, settle } = await renewing(t, 25_000);
  await settle();
  assert.equal(counter.asks, 1);
  // Not again at once, but 10 s later each time, before the 25 s links expire.
  for (let i = 2; i <= 6; i++) {
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(counter.asks, i, `renewal ${i} came 10 s after the one before`);
  }
});
