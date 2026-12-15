// Unit tests for the user's unread totals (ADR-0071): read on start, after a welcome and
// once after a burst of inbox changes, the same counts object while nothing changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Inbox } from "../dist/esm/inbox.js";

function inboxWith(answers: Array<{ messages: number; conversations: number; mentions: number }>) {
  const paths: string[] = [];
  const inbox = new Inbox({
    rest: async (_method: string, path: string) => {
      paths.push(path);
      const next = answers.length > 1 ? answers.shift() : answers[0];
      return next;
    },
    state: "connected",
    connection: 1,
    ack: () => {},
    presence: { receive: () => {} },
  } as never);
  return { inbox, paths };
}

const update = (seq: number) => ({
  conversation_id: "cnv_1",
  inbox_seq: seq,
  epoch: "e1",
  last_activity_at: "2026-12-10T12:00:00Z",
  member: {} as never,
});

// The refresh delay after an inbox change (REFRESH_DELAY_MS in src/unread.ts).
const DELAY_MS = 300;

test("start() reads the totals, and a burst of inbox changes reads them once more", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = inboxWith([
    { messages: 3, conversations: 2, mentions: 0 },
    { messages: 5, conversations: 3, mentions: 1 },
  ]);
  assert.equal(f.inbox.unread.state.get().status, "idle");

  await f.inbox.unread.start();
  assert.deepEqual(f.inbox.unread.state.get(), {
    status: "ready",
    error: null,
    counts: { messages: 3, conversations: 2, mentions: 0 },
  });
  assert.deepEqual(f.paths, ["/me/unread"]);

  // The inbox itself was never synced: the totals follow its events anyway.
  for (const seq of [1, 2, 3]) f.inbox.receive(update(seq));
  t.mock.timers.tick(DELAY_MS - 1);
  assert.equal(f.paths.length, 1, "no read before the delay");
  t.mock.timers.tick(1);
  assert.equal(f.paths.length, 2);
  // start() shares the read the burst started.
  await f.inbox.unread.start();
  assert.deepEqual(f.inbox.unread.counts, { messages: 5, conversations: 3, mentions: 1 });
});

test("a read that finds the same totals keeps the snapshot", async () => {
  const f = inboxWith([{ messages: 1, conversations: 1, mentions: 0 }]);
  await f.inbox.unread.start();
  const before = f.inbox.unread.state.get();
  f.inbox.catchUp();
  // start() shares the read the welcome started.
  await f.inbox.unread.start();
  assert.equal(f.paths.length, 2);
  assert.equal(f.inbox.unread.state.get().counts, before.counts);
});

test("nothing is read before start(), and nothing after stop()", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = inboxWith([{ messages: 0, conversations: 0, mentions: 0 }]);
  f.inbox.receive(update(1));
  f.inbox.catchUp();
  t.mock.timers.tick(DELAY_MS);
  assert.deepEqual(f.paths, []);

  await f.inbox.unread.start();
  f.inbox.receive(update(2));
  f.inbox.unread.stop();
  t.mock.timers.tick(DELAY_MS);
  assert.deepEqual(f.paths, ["/me/unread"]);
});

test("a failed first read is an error a later start() retries", async () => {
  let fail = true;
  const inbox = new Inbox({
    rest: async () => {
      if (fail) throw new Error("offline");
      return { messages: 2, conversations: 1, mentions: 0 };
    },
    state: "connected",
    connection: 1,
    ack: () => {},
    presence: { receive: () => {} },
  } as never);

  await inbox.unread.start();
  assert.equal(inbox.unread.state.get().status, "error");
  fail = false;
  await inbox.unread.start();
  assert.equal(inbox.unread.state.get().status, "ready");
  assert.equal(inbox.unread.counts?.conversations, 1);
});
