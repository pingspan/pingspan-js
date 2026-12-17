// Unit tests for the write queue's state machine: every allowed
// transition, and the ones a state does not take. The e2e suite covers the journeys
// against a running server; these drive the queue with a scripted dispatcher.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { MemoryStore } from "../dist/esm/store.js";
import type { Message } from "../dist/esm/types.js";
import {
  type Dispatched,
  type MembershipUpdate,
  type Outcome,
  type QueuedWrite,
  WriteQueue,
} from "../dist/esm/write-queue.js";

const sent: Message = {
  id: "m1",
  conversationId: "c1",
  seq: 1,
  version: 1,
  clientMessageId: "s1",
  senderId: "u1",
  type: "text",
  text: "hi",
  attachments: [],
  parentMessageId: null,
  parent: null,
  metadata: {},
  mentionedUserIds: [],
  mentionAll: false,
  silent: false,
  moderation: "allowed",
  moderationSkipped: false,
  createdAt: "2026-12-05T00:00:00Z",
  editedAt: null,
  deletedAt: null,
  reactions: [],
  linkPreview: null,
  stream: null,
};
const ok: Dispatched = { ok: true, result: sent };
const refused: Dispatched = {
  ok: false,
  deferred: false,
  held: false,
  retryAfterMs: null,
  error: { code: "conversation_frozen", message: "frozen" },
  cause: null,
};
const answeredLater: Dispatched = { ...refused, deferred: true, retryAfterMs: 0 };
const lost: Dispatched = { ...answeredLater, held: true };

function send(id: string): QueuedWrite {
  return {
    kind: "send",
    id,
    conversationId: "c1",
    state: "queued",
    error: null,
    text: "hi",
    attachments: [],
    parentMessageId: null,
    metadata: {},
  };
}

/** Resolves once `done` holds; add() starts the queue itself, so tests wait on its effect. */
async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("the queue did not settle");
}

/** A queue that is offline: nothing is dispatched, so every write stays queued as added. */
function offlineQueue(store: MemoryStore) {
  return new WriteQueue({
    store,
    connected: () => false,
    dispatch: async () => ok,
    backoffMs: () => 0,
    changed: () => undefined,
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
}

/** A queue whose dispatcher answers with `answers` in turn, then stops the queue. */
function queueOn(store: MemoryStore, answers: Dispatched[]) {
  const outcomes: string[] = [];
  let up = true;
  const q = new WriteQueue({
    store,
    connected: () => up,
    dispatch: async () => {
      const next = answers.shift();
      if (answers.length === 0) up = false;
      return next ?? ok;
    },
    backoffMs: () => 0,
    changed: (_w: QueuedWrite, o: Outcome) => outcomes.push(o.kind),
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  return { q, outcomes };
}

test("queued, sending, then removed when the server stores it", async () => {
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [ok]);
  await q.add(send("s1"));
  await until(() => outcomes.at(-1) === "succeeded");
  assert.deepEqual(outcomes, ["queued", "sending", "succeeded"]);
  assert.deepEqual(await store.writes(), []);
});

test("sending goes back to queued on a deferral, and is sent again", async () => {
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [answeredLater, ok]);
  await q.add(send("s1"));
  await until(() => outcomes.at(-1) === "succeeded");
  assert.deepEqual(outcomes, ["queued", "sending", "deferred", "sending", "succeeded"]);
});

test("a deferral's backoff ends when the socket closes, so the next connect sends at once", async () => {
  // Caught in CI: interrupt() did not end a backoff, so after a disconnect the queue
  // slept on, holding the process, and the next connect's drain found it still draining.
  let up = true;
  const answers: Dispatched[] = [{ ...answeredLater, retryAfterMs: null }, ok];
  const outcomes: string[] = [];
  const q = new WriteQueue({
    store: new MemoryStore(),
    connected: () => up,
    dispatch: async () => answers.shift() ?? ok,
    backoffMs: () => 60_000,
    changed: (_w: QueuedWrite, o: Outcome) => outcomes.push(o.kind),
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  await q.add(send("s1"));
  await until(() => outcomes.at(-1) === "deferred");
  up = false;
  q.interrupt();
  await new Promise((r) => setTimeout(r, 10));
  up = true;
  await q.drain();
  assert.deepEqual(outcomes, ["queued", "sending", "deferred", "sending", "succeeded"]);
});

test("a socket that closes and comes back during an attempt sends again at once, not after a backoff", async () => {
  // The new socket's drain() finds the queue still draining, so the loop sending on the
  // old one must not wait out a backoff after that attempt is deferred.
  let answer: (d: Dispatched) => void = () => undefined;
  const outcomes: string[] = [];
  let dispatches = 0;
  const q = new WriteQueue({
    store: new MemoryStore(),
    connected: () => true,
    dispatch: () => {
      dispatches++;
      return dispatches === 1 ? new Promise<Dispatched>((r) => (answer = r)) : Promise.resolve(ok);
    },
    backoffMs: () => 60_000,
    changed: (_w: QueuedWrite, o: Outcome) => outcomes.push(o.kind),
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  await q.add(send("s1"));
  await until(() => dispatches === 1);
  q.interrupt();
  await q.drain();
  answer({ ...answeredLater, retryAfterMs: null });
  await until(() => outcomes.at(-1) === "succeeded");
  assert.deepEqual(outcomes, ["queued", "sending", "deferred", "sending", "succeeded"]);
});

test("a wait the server asked for outlasts a socket close; only disconnect ends it", async () => {
  // Replay follows the server's retry_after, so a close and a new connection
  // do not send the deferred write again before the server's wait is over.
  const answers: Dispatched[] = [{ ...answeredLater, retryAfterMs: 60_000 }, ok];
  const outcomes: string[] = [];
  let dispatches = 0;
  const q = new WriteQueue({
    store: new MemoryStore(),
    connected: () => true,
    dispatch: async () => {
      dispatches++;
      return answers.shift() ?? ok;
    },
    backoffMs: () => 0,
    changed: (_w: QueuedWrite, o: Outcome) => outcomes.push(o.kind),
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  await q.add(send("s1"));
  await until(() => outcomes.at(-1) === "deferred");
  q.socketClosed();
  await q.drain();
  await new Promise((r) => setImmediate(r));
  assert.equal(dispatches, 1);
  q.interrupt();
  await q.drain();
  await until(() => outcomes.at(-1) === "succeeded");
  assert.deepEqual(outcomes, ["queued", "sending", "deferred", "sending", "succeeded"]);
});

test("sending turns failed on a refusal; failed goes queued on retry, or away on discard", async () => {
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [refused]);
  await q.add(send("s1"));
  await until(() => outcomes.at(-1) === "refused");
  const [failed] = await q.list();
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.dispatched, false, "a refused send holds nothing on the server");
  assert.equal(await q.retry("s1", { conversationId: "c1", afterSeq: 7 }), true);
  const [retried] = await q.list();
  assert.equal(retried?.state, "queued");
  // A send failed again shows where it was retried, and the store keeps that over a restart.
  assert.equal(retried?.kind === "send" && retried.afterSeq, 7);
  const [saved] = await store.writes();
  assert.equal(saved?.kind === "send" && saved.afterSeq, 7);
  assert.equal(await q.discard("s1"), true, "a queued write can be dropped");
  assert.deepEqual(await store.writes(), []);
  assert.deepEqual(outcomes.slice(-2), ["retried", "discarded"]);
});

test("a refused send is placed below the sends of its conversation stored before it", async () => {
  // Bug: sends made in a row are queued after the same message, so one refused after the
  // others were stored showed above them.
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [ok, refused]);
  await q.add({ ...send("s1"), afterSeq: 0 } as QueuedWrite);
  await q.add({ ...send("s2"), afterSeq: 0 } as QueuedWrite);
  await until(() => outcomes.at(-1) === "refused");
  const [failed] = await q.list();
  assert.equal(failed?.kind === "send" && failed.afterSeq, sent.seq);
});

test("a send refused after a restart is placed below the sends stored before the restart", async () => {
  // Bug: only the sends stored this run raised a refused send's place, so after a restart
  // one queued behind a send stored before it showed above that send.
  const store = new MemoryStore();
  await store.saveWrite({ ...send("s1"), afterSeq: 0 } as QueuedWrite);
  await store.saveWrite({ ...send("s2"), afterSeq: 0 } as QueuedWrite);
  const before = queueOn(store, [ok]);
  await before.q.drain();
  assert.deepEqual(before.outcomes, ["sending", "succeeded"]);

  const after = queueOn(store, [refused]);
  await after.q.drain();
  const [failed] = await after.q.list();
  assert.equal(failed?.kind === "send" && failed.afterSeq, sent.seq);
});

test("a retry from a handle not read yet keeps the place the send had", async () => {
  // Bug: a retry with no position put null in place of the send's place, so it showed at
  // the end once refused again.
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [refused, refused]);
  await q.add({ ...send("s1"), afterSeq: 4 } as QueuedWrite);
  await until(() => outcomes.at(-1) === "refused");
  assert.equal(await q.retry("s1", { conversationId: "c1", afterSeq: null }), true);
  const [retried] = await q.list();
  assert.equal(retried?.kind === "send" && retried.afterSeq, 4);
});

function reaction(id: string, added = true): QueuedWrite {
  return {
    kind: "reaction",
    id,
    conversationId: "c1",
    state: "queued",
    error: null,
    target: { messageId: "m1" },
    reaction: "heart",
    added,
  };
}

function deletion(id: string): QueuedWrite {
  return {
    kind: "delete",
    id,
    conversationId: "c1",
    state: "queued",
    error: null,
    target: { messageId: "m1" },
  };
}

function read(id: string, seq: number, conversationId = "c1"): QueuedWrite {
  return { kind: "read", id, conversationId, state: "queued", error: null, seq };
}

function unread(id: string): QueuedWrite {
  return {
    kind: "unread",
    id,
    conversationId: "c1",
    state: "queued",
    error: null,
    seq: null,
    idempotencyKey: `k-${id}`,
  };
}

function membership(id: string, update: MembershipUpdate, conversationId = "c1"): QueuedWrite {
  return { kind: "membership", id, conversationId, state: "queued", error: null, update };
}

function readAll(id: string): QueuedWrite {
  return {
    kind: "readAll",
    id,
    conversationId: "",
    state: "queued",
    error: null,
    upTo: {},
    idempotencyKey: `k-${id}`,
  };
}

function decision(id: string): QueuedWrite {
  return { kind: "decline", id, conversationId: "c1", state: "queued", error: null };
}

test("membership changes queued in a row go as one, the later fields winning, never across another change", async () => {
  const store = new MemoryStore();
  const q = offlineQueue(store);
  await q.add(membership("a", { mutedUntil: "2030-01-01T00:00:00Z" }));
  await q.add(membership("b", { hidden: true, seenSeq: 4 }));
  await q.add(membership("x", { notify: "all" }, "c2"));
  await q.add(membership("c", { mutedUntil: null }));
  await q.add(decision("d"));
  await q.add(membership("e", { notify: "mentions" }));
  const listed = (await q.list()).map((w) => [w.id, "update" in w ? w.update : w.kind]);
  assert.deepEqual(listed, [
    ["a", { mutedUntil: null, hidden: true, seenSeq: 4 }],
    ["x", { notify: "all" }],
    ["d", "decline"],
    ["e", { notify: "mentions" }],
  ]);
});

test("a membership change never merges across a send queued after the earlier one", async () => {
  const store = new MemoryStore();
  const q = offlineQueue(store);
  await q.add(membership("a", { mutedUntil: "2030-01-01T00:00:00Z" }));
  await q.add(send("s"));
  await q.add(membership("b", { hidden: true, seenSeq: null }));
  assert.deepEqual(
    (await q.list()).map((w) => w.id),
    ["a", "s", "b"],
  );
});

test("a hide and an unhide never merge across a read of every conversation, which skips a hidden one", async () => {
  const store = new MemoryStore();
  const q = offlineQueue(store);
  await q.add(membership("a", { hidden: true, seenSeq: null }));
  await q.add(readAll("r"));
  await q.add(membership("b", { hidden: false }));
  await q.add(readAll("r2"));
  assert.deepEqual(
    (await q.list()).map((w) => w.id),
    ["a", "r", "b", "r2"],
  );
});

// Each shows in the app from the queue as already applied, so a refusal takes it away.
for (const [name, shown] of [
  ["reaction", reaction],
  ["delete", deletion],
  ["read", (id: string) => read(id, 3)],
  ["unread", unread],
  ["membership change", (id: string) => membership(id, { hidden: true })],
  ["accept", (id: string) => ({ ...decision(id), kind: "accept" as const })],
  ["read of every conversation", readAll],
] as const) {
  test(`a refused ${name} leaves the queue at once, as the app showed it from there`, async () => {
    const store = new MemoryStore();
    const { q, outcomes } = queueOn(store, [refused]);
    await q.add(shown("r1"));
    await until(() => outcomes.at(-1) === "dropped");
    assert.deepEqual(outcomes, ["queued", "sending", "refused", "dropped"]);
    assert.deepEqual(await q.list(), []);
    assert.deepEqual(await store.writes(), []);
  });
}

test("reads queued in a row go as one of the highest seq, but never across an unread", async () => {
  const store = new MemoryStore();
  const q = offlineQueue(store);
  await q.add(read("a", 5));
  await q.add(read("b", 3));
  await q.add(read("x", 9, "c2"));
  await q.add(unread("u"));
  // After the mark: merged into the read before it, it would go first and clear the mark.
  await q.add(read("c", 4));
  await q.add(read("d", 7));
  const listed = (await q.list()).map((w) => [w.id, "seq" in w ? w.seq : null]);
  assert.deepEqual(listed, [
    ["a", 5],
    ["x", 9],
    ["u", null],
    ["c", 7],
  ]);
  assert.equal((await store.writes()).length, 4);
});

test("a refused reaction or delete an earlier run kept is dropped when the queue is read", async () => {
  const store = new MemoryStore();
  await store.saveWrite({
    ...reaction("r1"),
    state: "failed",
    error: { code: "too_many", message: "x" },
  });
  await store.saveWrite({
    ...deletion("d1"),
    state: "failed",
    error: { code: "delete_rejected", message: "Legal hold" },
  });
  await store.saveWrite(reaction("r2", false));
  const { q } = queueOn(store, []);
  assert.deepEqual(
    (await q.list()).map((w) => w.id),
    ["r2"],
  );
  assert.deepEqual(
    (await store.writes()).map((w) => w.id),
    ["r2"],
  );
});

test("a failed write can be discarded", async () => {
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [refused]);
  await q.add(send("s1"));
  await until(() => outcomes.at(-1) === "refused");
  assert.equal(await q.discard("s1"), true);
  assert.deepEqual(await q.list(), []);
});

test("a write takes no event its state does not list", async () => {
  const store = new MemoryStore();
  const { q } = queueOn(store, [answeredLater]);
  await q.add(send("s1"));
  assert.equal(await q.retry("s1"), false, "a queued write is not retried");
  assert.equal(await q.retry("none"), false);
  assert.equal(await q.discard("none"), false);
});

test("a write left sending at restart is queued again, and the server may hold it", async () => {
  const store = new MemoryStore();
  await store.saveWrite({ ...send("s1"), state: "sending", dispatched: true });
  const { q } = queueOn(store, [ok]);
  const [restored] = await q.list();
  assert.equal(restored?.state, "queued");
  assert.equal(restored?.dispatched, true);
  assert.equal(await q.discard("s1"), false, "a send the server may hold is not dropped");
});

test("a deferral keeps a send held only when its answer was lost", async () => {
  const answered = new MemoryStore();
  const first = queueOn(answered, [answeredLater]);
  await first.q.add(send("s1"));
  await until(() => first.outcomes.at(-1) === "deferred");
  assert.equal((await first.q.list())[0]?.dispatched, false, "a 429 holds nothing");
  assert.equal(await first.q.discard("s1"), true);

  const unanswered = new MemoryStore();
  const second = queueOn(unanswered, [lost]);
  await second.q.add(send("s2"));
  await until(() => second.outcomes.at(-1) === "deferred");
  assert.equal((await second.q.list())[0]?.dispatched, true, "a lost answer may have stored it");
  assert.equal(await second.q.discard("s2"), false);
});

test("settled resolves once no write is queued or sending, and failed ones do not count", async () => {
  const store = new MemoryStore();
  const { q, outcomes } = queueOn(store, [answeredLater, ok, refused]);
  assert.equal(await q.settled(1000), true, "an empty queue is settled at once");
  await q.add(send("s1"));
  assert.equal(await q.settled(1000), true);
  assert.deepEqual(outcomes.slice(-1), ["succeeded"]);
  await q.add(send("s2"));
  assert.equal(await q.settled(1000), true, "a refused write waits for the user");
  assert.equal((await q.list())[0]?.state, "failed");
});

test("settled answers false when the time runs out", async () => {
  const q = offlineQueue(new MemoryStore());
  await q.add(send("s1"));
  assert.equal(await q.settled(20), false);
});

/** A store that counts reads of its queue. */
class CountingStore extends MemoryStore {
  reads = 0;
  override async writes() {
    this.reads++;
    return super.writes();
  }
}

test("a new queue reads nothing from the store until a call needs it", async () => {
  const store = new CountingStore();
  queueOn(store, []);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.reads, 0);
});

// Each entry point reads the saved queue first, once, and acts on what it holds.
const entryPoints: [string, (q: WriteQueue) => Promise<unknown>, (r: unknown) => void][] = [
  ["list", (q) => q.list(), (r) => assert.equal((r as QueuedWrite[]).length, 1)],
  [
    "add",
    (q) => q.add(send("s1")),
    (r) => assert.equal((r as { action: string }).action, "joined"),
  ],
  ["retry", (q) => q.retry("s1"), (r) => assert.equal(r, true)],
  ["discard", (q) => q.discard("s1"), (r) => assert.equal(r, true)],
  ["drain", (q) => q.drain(), () => undefined],
  ["settled", (q) => q.settled(0), (r) => assert.equal(r, true)],
];
for (const [name, call, check] of entryPoints)
  test(`${name}() reads the saved queue first, once`, async () => {
    const store = new CountingStore();
    await store.saveWrite({ ...send("s1"), state: "failed", error: refused.error });
    const { q } = queueOn(store, [ok]);
    const [first] = await Promise.all([call(q), q.load()]);
    check(first);
    await q.load();
    assert.equal(store.reads, 1);
  });

test("forget() waits for a read in flight and drops what it read", async () => {
  const store = new CountingStore();
  await store.saveWrite(send("s1"));
  const { q } = queueOn(store, []);
  const reading = q.list();
  assert.equal((await q.forget()).length, 1);
  await reading;
  assert.deepEqual(await q.list(), []);
  assert.equal(store.reads, 1);
});

test("forget() before any read reads nothing, and no later call reads", async () => {
  const store = new CountingStore();
  await store.saveWrite(send("s1"));
  const { q } = queueOn(store, []);
  assert.deepEqual(await q.forget(), []);
  assert.deepEqual(await q.list(), []);
  assert.equal(store.reads, 0);
});

/**
 * A queue that refuses its one write, and whose `refused` listener calls `onRefused` with
 * the queue and the write, as an app's `write.failed` listener may.
 */
function refusingQueue(store: MemoryStore, onRefused: (q: WriteQueue, id: string) => void) {
  const outcomes: string[] = [];
  let up = true;
  const q: WriteQueue = new WriteQueue({
    store,
    connected: () => up,
    dispatch: async () => {
      up = false;
      return refused;
    },
    backoffMs: () => 0,
    changed: (w: QueuedWrite, o: Outcome) => {
      outcomes.push(o.kind);
      if (o.kind === "refused") onRefused(q, w.id);
    },
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  return { q, outcomes };
}

for (const [name, shown] of [
  ["reaction", reaction],
  ["delete", deletion],
] as const)
  test(`a refused ${name} cannot be retried, even from its write.failed listener`, async () => {
    const store = new MemoryStore();
    let retried: Promise<boolean> | null = null;
    const { q, outcomes } = refusingQueue(store, (queue, id) => {
      retried = queue.retry(id);
    });
    await q.add(shown("r1"));
    await until(() => outcomes.at(-1) === "dropped");
    assert.equal(await retried, false);
    assert.deepEqual(await q.list(), []);
    assert.deepEqual(await store.writes(), []);
  });

test("a refused reaction its write.failed listener discards leaves the queue once", async () => {
  const { q, outcomes } = refusingQueue(new MemoryStore(), (queue, id) => {
    void queue.discard(id);
  });
  await q.add(reaction("r1"));
  await until(() => outcomes.at(-1) === "discarded" || outcomes.at(-1) === "dropped");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(outcomes.filter((o) => o === "discarded" || o === "dropped").length, 1);
  assert.deepEqual(await q.list(), []);
});

test("a send killed while its files upload is not held at restart, and can be discarded", async () => {
  const store = new MemoryStore();
  let uploaded = () => {};
  const q: WriteQueue = new WriteQueue({
    store,
    connected: () => true,
    // As the client does: uploads the files, says the send goes on the wire, sends it.
    dispatch: async (w) => {
      await new Promise<void>((r) => {
        uploaded = r;
      });
      await q.onWire(w.id);
      return new Promise<Dispatched>(() => undefined); // never answered
    },
    backoff: async () => undefined,
    changed: () => undefined,
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  await q.add({ ...send("s1"), attachments: [{ file: { uri: "file:///a.jpg" } }] });
  const saved = async () => (await store.writes())[0];
  await until(async () => (await saved())?.state === "sending");
  // Killed now, while the files upload: the next start finds a send the server never saw.
  const atRestart = new MemoryStore();
  await atRestart.saveWrite((await saved()) as QueuedWrite);
  const restarted = offlineQueue(atRestart);
  assert.equal((await restarted.list())[0]?.dispatched, false);
  assert.equal(await restarted.discard("s1"), true);
  // Once its frame goes, the server may hold it.
  uploaded();
  await until(async () => (await saved())?.dispatched === true);
});

test("the memory store keeps the conversation it just saved, even when every other one has writes queued", async () => {
  const store = new MemoryStore({ conversations: 1 });
  await store.saveWrite(send("s1")); // c1 has a write queued
  await store.saveMessages([sent]);
  await store.saveMessages([{ ...sent, id: "m2", conversationId: "c2" }]);
  assert.equal((await store.messages("c2", 10)).length, 1, "c2 was dropped as it was saved");
  assert.equal((await store.messages("c1", 10)).length, 1);
});

test("list() gives copies: changing one leaves the queue as it is", async () => {
  const q = offlineQueue(new MemoryStore());
  await q.add(send("s1"));
  const [listed] = await q.list();
  if (listed === undefined) return assert.fail("not listed");
  listed.state = "failed";
  assert.equal((await q.list())[0]?.state, "queued");
});

test("retry and discard from a conversation leave another conversation's writes alone", async () => {
  const store = new MemoryStore();
  const { q } = queueOn(store, [refused]);
  await q.add(send("s1"));
  await until(async () => (await q.list())[0]?.state === "failed");
  assert.equal(await q.retry("s1", { conversationId: "c2", afterSeq: null }), false);
  assert.equal(await q.discard("s1", "c2"), false);
  assert.equal((await q.list())[0]?.state, "failed");
  assert.equal(await q.discard("s1", "c1"), true);
});

const editOf = (
  id: string,
  target: { messageId: string } | { clientMessageId: string },
  text: string,
): QueuedWrite =>
  ({
    kind: "edit",
    id,
    conversationId: "c1",
    state: "queued",
    error: null,
    target,
    edit: { text },
    version: "messageId" in target ? 1 : null,
    idempotencyKey: `k-${id}`,
    base: "messageId" in target ? { text: "hi", metadata: {} } : null,
  }) as QueuedWrite;

const reactionOf = (id: string, added: boolean): QueuedWrite => ({
  kind: "reaction",
  id,
  conversationId: "c1",
  state: "queued",
  error: null,
  target: { messageId: "m1" },
  reaction: "heart",
  added,
});

/**
 * A queue that dispatches while `up.value`, recording each write it sends and each outcome
 * (as "<id> <kind>"), and answering with `answer`.
 */
function recording(
  store: MemoryStore,
  answer: (w: QueuedWrite) => Dispatched | Promise<Dispatched> = () => ok,
) {
  const sentWrites: QueuedWrite[] = [];
  const outcomes: string[] = [];
  const up = { value: false };
  const q = new WriteQueue({
    store,
    connected: () => up.value,
    dispatch: async (w) => {
      sentWrites.push(w);
      return answer(w);
    },
    backoff: async () => undefined,
    changed: (w: QueuedWrite, o: Outcome) => outcomes.push(`${w.id} ${o.kind}`),
    reportStoreError: (e: unknown) => assert.fail(String(e)),
  });
  return { q, sentWrites, outcomes, up };
}

test("offline, an edit rewrites its send, a delete takes the send and its writes, a reaction undone cancels", async () => {
  const { q } = recording(new MemoryStore());
  await q.add(send("s1"));
  assert.equal((await q.add(editOf("e1", { clientMessageId: "s1" }, "fixed"))).action, "merged");
  const [rewritten] = await q.list();
  assert.equal(rewritten?.kind === "send" && rewritten.text, "fixed");

  await q.add(reactionOf("r1", true));
  assert.equal((await q.add(reactionOf("r2", false))).action, "cancel");
  assert.deepEqual(
    (await q.list()).map((w) => w.id),
    ["s1"],
  );

  await q.add({ ...reactionOf("r3", true), target: { clientMessageId: "s1" } } as QueuedWrite);
  const deleted = await q.add({
    kind: "delete",
    id: "d1",
    conversationId: "c1",
    state: "queued",
    error: null,
    target: { clientMessageId: "s1" },
  });
  assert.equal(deleted.action, "cancel");
  assert.deepEqual(await q.list(), []);
});

test("a write about a refused send fails without going out", async () => {
  const { q, sentWrites, outcomes, up } = recording(new MemoryStore(), (w) =>
    w.kind === "send" ? refused : ok,
  );
  up.value = true;
  await q.add(send("s1"));
  await until(async () => (await q.list())[0]?.state === "failed");
  await q.add({ ...reactionOf("r1", true), target: { clientMessageId: "s1" } } as QueuedWrite);
  await until(async () => (await q.list()).every((w) => w.id !== "r1"));
  assert.ok(outcomes.includes("r1 refused"), `the reaction left without failing: ${outcomes}`);
  assert.deepEqual(
    sentWrites.map((w) => w.id),
    ["s1"],
  );
});

test("writes about a send go to the message its reply stored, and a second edit on the first's version", async () => {
  const store = new MemoryStore();
  let version = 1;
  let answerSend = () => {};
  const sendAnswered = new Promise<void>((r) => (answerSend = r));
  const { q, sentWrites, up } = recording(store, async (w) => {
    if (w.kind === "send") {
      await sendAnswered;
      return ok;
    }
    version++;
    return {
      ok: true,
      result: { ...sent, version, text: w.kind === "edit" ? (w.edit.text ?? null) : sent.text },
    };
  });
  await q.add(send("s1"));
  await q.add(editOf("e1", { clientMessageId: "s1" }, "one")); // merged into the send
  // The send goes out; the edits made before its reply name it by its client_message_id.
  up.value = true;
  void q.drain();
  await until(() => sentWrites.length === 1);
  await q.add(editOf("e2", { clientMessageId: "s1" }, "two"));
  await q.add(editOf("e3", { clientMessageId: "s1" }, "three"));
  answerSend();
  await until(async () => (await q.list()).length === 0);
  const edits = sentWrites.filter((w) => w.kind === "edit");
  assert.deepEqual(
    edits.map((w) => (w.kind === "edit" ? [w.target, w.version] : null)),
    [
      [{ messageId: "m1" }, 1],
      [{ messageId: "m1" }, 2],
    ],
    "each edit names the stored message, on the version the reply before it gave",
  );
});

test("an edit that would empty a custom send's metadata waits for the send, unmerged", async () => {
  const store = new MemoryStore();
  const q = offlineQueue(store);
  const card: QueuedWrite = {
    ...send("s1"),
    text: null,
    customType: "location",
    metadata: { lat: 1 },
  };
  await q.add(card);
  const edit = (id: string, metadata: Record<string, unknown>): QueuedWrite => ({
    kind: "edit",
    id,
    conversationId: "c1",
    state: "queued",
    error: null,
    target: { clientMessageId: "s1" },
    edit: { metadata },
    version: null,
    idempotencyKey: `k-${id}`,
    base: null,
  });
  await q.add(edit("e1", {}));
  assert.deepEqual(
    (await q.list()).map((w) => [w.id, w.kind === "send" ? w.metadata : w.kind]),
    [
      ["s1", { lat: 1 }],
      ["e1", "edit"],
    ],
  );
  await q.add(edit("e2", { lat: 2 }));
  assert.deepEqual(
    (await q.list()).map((w) => [w.id, w.kind === "send" ? w.metadata : w.kind]),
    [
      ["s1", { lat: 2 }],
      ["e1", "edit"],
    ],
  );
});
