// Unit tests for Inbox.shown() and Inbox.start() retry semantics (ADR-0058).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Inbox } from "../dist/esm/inbox.js";
import { wireConversation } from "./wire-conversation.ts";

function flakyInbox() {
  let fail = true;
  let calls = 0;
  const inbox = new Inbox({
    rest: async () => {
      calls++;
      if (fail) throw new Error("offline");
      return { data: [], has_more: false, inbox_seq: 1, epoch: "e1" };
    },
    state: "connected",
    connection: 1,
    ack: () => {},
    presence: { receive: () => {} },
  } as never);
  return {
    inbox,
    get calls() {
      return calls;
    },
    recover() {
      fail = false;
    },
  };
}

test("shown() caches its promise across error, immediate microtask retry, and ready", async () => {
  const f = flakyInbox();

  const first = f.inbox.shown();
  assert.equal(f.inbox.shown(), first, "same pending promise while loading");
  await first;
  assert.equal(f.inbox.state.get().status, "error");
  assert.equal(f.inbox.shown(), first, "same settled promise on error without restarting");
  assert.equal(f.calls, 1);

  // Retry immediately after failure: must start a fresh sync, not reuse the failed run.
  f.recover();
  const retry = f.inbox.start();
  const second = f.inbox.shown();
  assert.notEqual(second, first, "new promise once start() retries after failure");
  await retry;
  await second;
  assert.equal(f.inbox.state.get().status, "ready");
  assert.equal(f.calls, 2);
  assert.equal(f.inbox.shown(), second, "same settled promise while ready");
});

test("start() called in the microtask immediately after sync() rejects starts a fresh sync", async () => {
  const f = flakyInbox();

  let retried: Promise<void> | null = null;
  await f.inbox.sync().catch(() => {
    f.recover();
    retried = f.inbox.start();
  });
  assert.ok(retried !== null);
  await retried;
  assert.equal(f.inbox.state.get().status, "ready");
  assert.equal(f.calls, 2);
});

test("message requests waiting for the user are listed apart from the inbox (ADR-0063)", async () => {
  const data = [
    ["cnv_a", "accepted"],
    ["cnv_p", "pending"],
    ["cnv_d", "declined"],
  ].map(([id, status], i) => ({
    conversation: wireConversation(id, status),
    inbox_seq: i + 1,
    last_activity_at: `2026-12-09T12:00:0${i}Z`,
  }));
  const inbox = new Inbox({
    rest: async () => ({ data, has_more: false, inbox_seq: 3, epoch: "e1", reset: false }),
    state: "connected",
    connection: 1,
    ack: () => {},
    presence: { receive: () => {} },
  } as never);
  await inbox.start();

  const ids = (list: readonly { conversation: { id: string } }[]) =>
    list.map((e) => e.conversation.id);
  assert.deepEqual(ids(inbox.entries()), ["cnv_a"]);
  assert.deepEqual(ids(inbox.entries({ status: "pending" })), ["cnv_p"]);
  assert.deepEqual(ids(inbox.entries({ status: "declined" })), ["cnv_d"]);
  const snapshot = inbox.state.get();
  assert.deepEqual(ids(snapshot.entries), ["cnv_a"]);
  assert.deepEqual(ids(snapshot.requests), ["cnv_p"]);
  assert.equal(inbox.state.get(), snapshot, "the same snapshot until the inbox changes");
});
