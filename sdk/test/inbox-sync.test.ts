// How the inbox follows the server (D-11): inbox updates apply in inbox_seq order,
// a gap or another history reads the inbox again, and a conversation the user left or
// that a reset no longer lists leaves the inbox with a `removed` event.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Inbox } from "../dist/esm/inbox.js";
import { wireConversation } from "./wire-conversation.ts";

/** Lets what the promises queued so far start run (setImmediate is never mocked). */
const turn = () => new Promise((r) => setImmediate(r));

/** Resolves once `done` holds, failing after 200 turns of the event loop. */
async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 200 && !done(); i++) await turn();
  assert.ok(done(), `timed out waiting until ${what}`);
}

/** The inbox's gap wait (GAP_WAIT_MS) run out on mocked time, and what it started run. */
async function gapWaitEnds(t: TestContext) {
  t.mock.timers.tick(500);
  for (let i = 0; i < 20; i++) await turn();
}

type Entry = {
  conversation: ReturnType<typeof wireConversation>;
  inbox_seq: number;
  last_activity_at: string;
};

const entry = (id: string, n: number, c = wireConversation(id)): Entry => ({
  conversation: c,
  inbox_seq: n,
  last_activity_at: `2026-12-09T12:00:${String(n).padStart(2, "0")}Z`,
});

/** An inbox whose /sync answers with `answer(after, epoch)`; records each sync's query. */
function inboxOn(answer: (after: string | null, epoch: string | null) => object) {
  const syncs: string[] = [];
  const inbox = new Inbox({
    rest: async (_method: string, path: string) => {
      const q = new URL(path, "http://x").searchParams;
      syncs.push(q.toString());
      return answer(q.get("after"), q.get("epoch"));
    },
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {} },
  } as never);
  const removed: string[] = [];
  inbox.on("removed", (id) => removed.push(id));
  return { inbox, syncs, removed };
}

const syncPage = (data: Entry[], inboxSeq: number, more: object = {}) => ({
  data,
  has_more: false,
  inbox_seq: inboxSeq,
  epoch: "e1",
  reset: false,
  ...more,
});

/** An inbox update for `id` at `n`: its latest message moved to seq `n`. */
const update = (id: string, n: number, epoch = "e1") => ({
  conversation_id: id,
  inbox_seq: n,
  epoch,
  last_activity_at: `2026-12-09T12:01:${String(n).padStart(2, "0")}Z`,
  member: wireConversation(id).members[0],
  last_message: { ...wireMessageOf(id, n) },
});

const wireMessageOf = (id: string, seq: number) => ({
  id: `m_${id}_${seq}`,
  conversation_id: id,
  seq,
  version: seq,
  client_message_id: null,
  sender_id: "them",
  type: "text",
  text: `message ${seq}`,
  attachments: [],
  parent_message_id: null,
  metadata: {},
  mentioned_user_ids: [],
  mention_all: false,
  silent: false,
  moderation: "approved",
  moderation_skipped: false,
  created_at: "2026-12-09T12:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
});

const latest = (inbox: Inbox, id: string) =>
  inbox.entries().find((e) => e.conversation.id === id)?.conversation.lastMessage?.seq;

test("updates out of order wait for the missing number, then apply in order with no sync", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { inbox, syncs } = inboxOn(() => syncPage([entry("a", 1)], 1));
  await inbox.start();
  inbox.receive(update("a", 3));
  assert.equal(latest(inbox, "a"), undefined, "3 waits for 2");
  inbox.receive(update("a", 2));
  assert.equal(latest(inbox, "a"), 3);
  await gapWaitEnds(t);
  assert.equal(syncs.length, 1, "no gap was left to sync for");
  inbox.pause();
});

test("a number still missing after the gap wait reads the inbox from the last one applied", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { inbox, syncs } = inboxOn((after) =>
    after === null ? syncPage([entry("a", 1)], 1) : syncPage([entry("a", 3)], 3),
  );
  await inbox.start();
  inbox.receive(update("a", 3));
  await gapWaitEnds(t);
  await until(() => inbox.entries()[0]?.inboxSeq === 3, "the sync after the gap applied");
  assert.deepEqual(syncs, ["", "after=1&epoch=e1"]);
  inbox.pause();
});

test("an update from another history reads the inbox again", async () => {
  const { inbox, syncs } = inboxOn(() => syncPage([entry("a", 1)], 1));
  await inbox.start();
  inbox.receive(update("a", 2, "e2"));
  await until(() => syncs.length === 2, "the inbox was read again");
  inbox.pause();
});

test("an update for a conversation the inbox does not hold reads the inbox for its entry", async () => {
  const { inbox, syncs } = inboxOn((after) =>
    after === null ? syncPage([entry("a", 1)], 1) : syncPage([entry("b", 2)], 2),
  );
  await inbox.start();
  inbox.receive(update("b", 2));
  await until(() => inbox.entries().length === 2, "b's entry was read");
  assert.deepEqual(syncs, ["", "after=1&epoch=e1"]);
  assert.deepEqual(
    inbox.entries().map((e) => e.conversation.id),
    ["b", "a"],
  );
  inbox.pause();
});

test("a conversation the user left leaves the inbox with a removed event", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const left = wireConversation("a");
  left.members = left.members.map((m) => ({ ...m, unread_count: null }));
  const { inbox, removed } = inboxOn((after) =>
    after === null
      ? syncPage([entry("a", 1), entry("b", 2)], 2)
      : syncPage([entry("a", 3, left), entry("b", 4)], 4),
  );
  await inbox.start();
  inbox.receive(update("b", 4)); // 3 is missing: the gap wait reads it
  await gapWaitEnds(t);
  await until(() => removed.length > 0, "a left the inbox");
  assert.deepEqual(removed, ["a"]);
  assert.deepEqual(
    inbox.entries().map((e) => e.conversation.id),
    ["b"],
  );
  inbox.pause();
});

test("a reset lists the whole inbox again: an entry it leaves out is removed", async () => {
  const { inbox, removed } = inboxOn((after) =>
    after === null
      ? syncPage([entry("a", 1), entry("b", 2)], 2)
      : syncPage([entry("b", 1)], 1, { reset: true, epoch: "e2" }),
  );
  await inbox.start();
  inbox.receive(update("b", 9, "e2"));
  await until(() => removed.length > 0, "the reset removed a");
  assert.deepEqual(removed, ["a"]);
  assert.deepEqual(
    inbox.entries().map((e) => e.conversation.id),
    ["b"],
  );
  inbox.pause();
});
