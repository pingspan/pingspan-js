// Unit tests for the write queue's state machine (ARCH-10, ADR-0030): every allowed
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
    backoff: async () => undefined,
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
    backoff: async () => undefined,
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

// Each shows in the app from the queue as already applied, so a refusal takes it away.
for (const [name, shown] of [
  ["reaction", reaction],
  ["delete", deletion],
  ["read", (id: string) => read(id, 3)],
  ["unread", unread],
  ["membership change", (id: string) => membership(id, { hidden: true })],
  ["accept", (id: string) => ({ ...decision(id), kind: "accept" as const })],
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

test("a new queue reads nothing from the store until a call needs it (#633)", async () => {
  const store = new CountingStore();
  queueOn(store, []);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.reads, 0);
});

// Each entry point reads the saved queue first, once, and acts on what it holds.
const entryPoints: [string, (q: WriteQueue) => Promise<unknown>, (r: unknown) => void][] = [
  ["list", (q) => q.list(), (r) => assert.equal((r as QueuedWrite[]).length, 1)],
  ["add", (q) => q.add(send("s1")), (r) => assert.equal((r as { action: string }).action, "joined")],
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
    backoff: async () => undefined,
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
