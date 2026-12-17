// Reads and unread marks are shown from the write queue before the server answers them: the
// inbox entry and the unread totals show them at once, and as the server holds the entry
// again when one is refused. A mark the server applied stops showing once the inbox holds
// an entry that shows it, and the totals never count it twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import type { Member } from "../dist/esm/types.js";
import type { QueuedWrite } from "../dist/esm/write-queue.js";
import { useRecordingApi } from "./stand-in-api.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";
import { startedInbox } from "./wire-conversation.ts";

useUnreachableSocket();

interface Own {
  read_seq: number;
  unread_count: number;
  mention_count: number;
  unread_from_seq: number | null;
  hidden: boolean;
}

const unreadOwn: Own = {
  read_seq: 3,
  unread_count: 2,
  mention_count: 1,
  unread_from_seq: null,
  hidden: false,
};

const wireMember = (userId: string, own: Own | null) => ({
  user_id: userId,
  role: "member",
  status: "accepted",
  send: null,
  read_seq: own?.read_seq ?? 5,
  delivered_seq: own?.read_seq ?? 5,
  muted_until: null,
  hidden: own ? own.hidden : null,
  unread_count: own ? own.unread_count : null,
  mention_count: own ? own.mention_count : null,
  unread_from_seq: own ? own.unread_from_seq : null,
  notify: null,
  joined_at: "2026-12-14T00:00:00Z",
});

/** cnv_1 as the server sends it: five messages, the last from them, and `own` as yours. */
const wireEntry = (inboxSeq: number, own: Own) => ({
  conversation: {
    id: "cnv_1",
    type: "direct",
    name: null,
    history: null,
    send: null,
    state: "active",
    frozen_reason: null,
    expires_at: null,
    key: null,
    members: [wireMember("me", own), wireMember("them", null)],
    request_message_limit: null,
    last_seq: 5,
    version: 5,
    last_message: {
      id: "m5",
      conversation_id: "cnv_1",
      seq: 5,
      version: 1,
      sender_id: "them",
      type: "text",
      text: "hi",
      attachments: [],
      metadata: {},
      reactions: [],
      mentioned_user_ids: [],
      mention_all: false,
      moderation: "none",
      created_at: "2026-12-14T00:00:00Z",
      edited_at: null,
      deleted_at: null,
    },
    metadata: {},
    created_at: "2026-12-14T00:00:00Z",
    updated_at: "2026-12-14T00:00:00Z",
  },
  inbox_seq: inboxSeq,
  last_activity_at: "2026-12-14T00:00:00Z",
});

type Counts = { messages: number; conversations: number; mentions: number };

/** An inbox whose server holds `entry`, with `totals` as the unread totals it reads. */
async function inboxWith(totals: Counts[], queued: QueuedWrite[] = []) {
  let entry = wireEntry(1, unreadOwn);
  const inbox = await startedInbox(
    async (path) =>
      path === "/me/unread"
        ? totals.length > 1
          ? totals.shift()
          : totals[0]
        : { data: [entry], has_more: false, inbox_seq: entry.inbox_seq, epoch: "e1", reset: false },
    queued,
  );
  return {
    inbox,
    own: () => inbox.get("cnv_1")?.conversation.members.find((m) => m.userId === "me"),
    /** The server applies a change: the next sync or event carries it. */
    serverHolds(next: Own) {
      entry = wireEntry(entry.inbox_seq + 1, next);
      return entry;
    },
  };
}

const read = (id: string, seq: number) =>
  ({ kind: "read", id, conversationId: "cnv_1", state: "queued", error: null, seq }) as const;
const unread = (id: string, seq: number | null = null) =>
  ({
    kind: "unread",
    id,
    conversationId: "cnv_1",
    state: "queued",
    error: null,
    seq,
    idempotencyKey: `k-${id}`,
  }) as const;

/** Your member as the server answers a read or an unread. */
const member = (over: Partial<Member>) =>
  ({ userId: "me", readSeq: 5, unreadFromSeq: null, ...over }) as Member;

test("a queued read shows the conversation read, and as it was when refused", async () => {
  const f = await inboxWith([{ messages: 2, conversations: 1, mentions: 1 }]);
  const held = f.inbox.get("cnv_1");
  const counts = f.inbox.unread.counts;

  f.inbox.markQueued(read("r1", 5));
  assert.equal(f.own()?.readSeq, 5);
  assert.equal(f.own()?.unreadCount, 0);
  assert.equal(f.own()?.mentionCount, 0);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 0, mentions: 0 });
  // Shown again with nothing new: the same objects, so a UI renders nothing.
  assert.equal(f.inbox.get("cnv_1"), f.inbox.get("cnv_1"));
  assert.equal(f.inbox.unread.state.get(), f.inbox.unread.state.get());

  f.inbox.markGone(read("r1", 5));
  assert.equal(f.inbox.get("cnv_1"), held);
  assert.deepEqual(f.inbox.unread.counts, counts);
});

test("an applied read shows until the inbox holds it, and the totals count it once", async () => {
  const f = await inboxWith([
    { messages: 2, conversations: 1, mentions: 1 },
    // Read after the server applied it: the totals hold the read already.
    { messages: 0, conversations: 0, mentions: 0 },
  ]);
  f.inbox.markQueued(read("r1", 5));
  f.inbox.markApplied(read("r1", 5), member({ readSeq: 5 }));
  assert.equal(f.own()?.unreadCount, 0, "still shown: the inbox holds the old entry");
  await f.inbox.unread.refresh();
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 0, mentions: 0 });

  // The server's entry shows the read: the mark stops showing, the entry is the server's.
  f.serverHolds({ ...unreadOwn, read_seq: 5, unread_count: 0, mention_count: 0 });
  await f.inbox.sync();
  assert.equal(f.own()?.readSeq, 5);
  assert.equal(f.own()?.unreadCount, 0);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 0, mentions: 0 });
});

test("a queued unread marks from the latest message and shows a hidden conversation", async () => {
  const f = await inboxWith([{ messages: 0, conversations: 0, mentions: 0 }]);
  f.serverHolds({
    read_seq: 5,
    unread_count: 0,
    mention_count: 0,
    unread_from_seq: null,
    hidden: true,
  });
  await f.inbox.sync();
  assert.deepEqual(f.inbox.entries(), [], "hidden");

  f.inbox.markQueued(unread("u1"));
  assert.equal(f.own()?.unreadFromSeq, 5);
  assert.equal(f.own()?.hidden, false);
  // The latest message is theirs, so it counts.
  assert.equal(f.own()?.unreadCount, 1);
  assert.equal(f.inbox.entries().length, 1);
  assert.deepEqual(f.inbox.unread.counts, { messages: 1, conversations: 1, mentions: 0 });

  // A read queued after it that reaches the mark clears it.
  f.inbox.markQueued(read("r1", 5));
  assert.equal(f.own()?.unreadFromSeq, null);
  assert.equal(f.own()?.unreadCount, 0);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 0, mentions: 0 });
});

test("an applied unread shows the seq the server marked from until the inbox holds it", async () => {
  const f = await inboxWith([{ messages: 2, conversations: 1, mentions: 1 }]);
  f.inbox.markQueued(unread("u1", 2));
  f.inbox.markApplied(unread("u1", 2), member({ readSeq: 3, unreadFromSeq: 4 }));
  assert.equal(f.own()?.unreadFromSeq, 4);
  f.serverHolds({ ...unreadOwn, unread_from_seq: 4 });
  await f.inbox.sync();
  assert.equal(f.own()?.unreadFromSeq, 4);
  // The mark no longer shows: a read on another device that clears it shows.
  f.serverHolds({ ...unreadOwn, read_seq: 5, unread_count: 0, mention_count: 0 });
  await f.inbox.sync();
  assert.equal(f.own()?.unreadFromSeq, null);
});

test("an applied read that only cleared a mark keeps it cleared until the inbox holds that", async () => {
  const f = await inboxWith([{ messages: 0, conversations: 0, mentions: 0 }]);
  // Read to the latest message, then marked unread from it: the receipt is there already.
  f.serverHolds({
    read_seq: 5,
    unread_count: 0,
    mention_count: 0,
    unread_from_seq: 5,
    hidden: false,
  });
  await f.inbox.sync();
  assert.equal(f.own()?.unreadFromSeq, 5);
  f.inbox.markQueued(read("r1", 5));
  // The server clears the mark without moving the receipt; its inbox event comes later.
  f.inbox.markApplied(read("r1", 5), member({ readSeq: 5, unreadFromSeq: null }));
  assert.equal(f.own()?.unreadFromSeq, null);
  f.serverHolds({
    read_seq: 5,
    unread_count: 0,
    mention_count: 0,
    unread_from_seq: null,
    hidden: false,
  });
  await f.inbox.sync();
  assert.equal(f.own()?.unreadFromSeq, null);
});

test("the totals keep an applied read counted when the inbox holds it before they read again", async () => {
  // The server's totals before the read; no read of them begins after it.
  const f = await inboxWith([{ messages: 2, conversations: 1, mentions: 1 }]);
  f.inbox.markQueued(read("r1", 5));
  f.inbox.markApplied(read("r1", 5), member({ readSeq: 5 }));
  f.serverHolds({ ...unreadOwn, read_seq: 5, unread_count: 0, mention_count: 0 });
  await f.inbox.sync();
  assert.equal(f.own()?.unreadCount, 0);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 0, mentions: 0 });
});

test("your own read receipt keeps the conversation read in the inbox", async () => {
  const f = await inboxWith([{ messages: 2, conversations: 1, mentions: 1 }]);
  f.inbox.markQueued(read("r1", 5));
  f.inbox.markApplied(read("r1", 5), member({ readSeq: 5 }));
  // Your devices hear of your read before the inbox event that carries its counts.
  f.inbox.receiveRead({ conversationId: "cnv_1", userId: "me", seq: 5 });
  assert.equal(f.own()?.readSeq, 5);
  assert.equal(f.own()?.unreadCount, 0);
  assert.equal(f.own()?.mentionCount, 0);
});

test("an applied unread another device cleared since stops showing at the next event", async () => {
  const f = await inboxWith([{ messages: 2, conversations: 1, mentions: 1 }]);
  f.inbox.markQueued(unread("u1", 4));
  f.inbox.markApplied(unread("u1", 4), member({ readSeq: 3, unreadFromSeq: 4 }));
  const next = f.serverHolds({ ...unreadOwn, read_seq: 5, unread_count: 0, mention_count: 0 });
  f.inbox.receive({
    conversation_id: "cnv_1",
    inbox_seq: next.inbox_seq,
    epoch: "e1",
    last_activity_at: next.last_activity_at,
    member: next.conversation.members[0],
    conversation: next.conversation,
  } as never);
  assert.equal(f.own()?.unreadFromSeq, null);
  assert.equal(f.own()?.unreadCount, 0);
});

test("the inbox shows the marks a previous run left queued from its first sync", async () => {
  const f = await inboxWith([{ messages: 2, conversations: 1, mentions: 1 }], [read("r1", 5)]);
  assert.equal(f.own()?.unreadCount, 0);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 0, mentions: 0 });
});

const { api, seen } = useRecordingApi(() => [500, {}]);

test("offline, reads and unread marks wait in the queue in order, and none goes over REST", async () => {
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl });
  const conversation = client.conversation("cnv_1");
  for (const p of [
    conversation.markRead(4),
    conversation.markRead(6),
    conversation.markUnread(3),
    conversation.markRead(2),
  ])
    p.catch(() => undefined);
  // Every call is in the queue once three writes are: the second read merged into the first.
  const deadline = Date.now() + 2000;
  let writes = await conversation.writes();
  while (writes.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r));
    writes = await conversation.writes();
  }
  assert.deepEqual(
    writes.map((w) => [w.kind, "seq" in w ? w.seq : null]),
    [
      ["read", 6],
      ["unread", 3],
      ["read", 2],
    ],
  );
  assert.deepEqual(
    seen.filter((r) => r.url.endsWith("/unread")),
    [],
  );
  await client.disconnect();
});
