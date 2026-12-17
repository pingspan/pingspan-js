// A read of every conversation is one queued write the inbox shows at once: every
// entry it held unread shows read and the unread totals count none of them, offline too. The
// server's answer gives the totals, each entry shows read until the inbox holds an entry
// that shows it, and a refusal shows the entries as the server holds them again.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import type { QueuedMark, QueuedWrite } from "../dist/esm/write-queue.js";
import { useRecordingApi } from "./stand-in-api.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";
import { startedInbox, wireConversation } from "./wire-conversation.ts";

useUnreachableSocket();

type Counts = { messages: number; conversations: number; mentions: number };
const none: Counts = { messages: 0, conversations: 0, mentions: 0 };

interface Own {
  read_seq: number;
  unread_count: number;
  mention_count: number;
  unread_from_seq: number | null;
  hidden: boolean;
}

/** Conversation `id` as the server sends it: one message from them, and `own` as yours. */
function wireEntry(id: string, inboxSeq: number, own: Own, status = "accepted") {
  const c = wireConversation(id, status) as {
    members: Record<string, unknown>[];
    last_seq: number;
  };
  return {
    conversation: {
      ...c,
      members: c.members.map((m) =>
        m.user_id === "me"
          ? {
              ...m,
              read_seq: own.read_seq,
              delivered_seq: own.read_seq,
              unread_count: own.unread_count,
              mention_count: own.mention_count,
              unread_from_seq: own.unread_from_seq,
              hidden: own.hidden,
            }
          : m,
      ),
    },
    inbox_seq: inboxSeq,
    last_activity_at: "2026-12-14T12:00:00Z",
  };
}

const unreadOwn: Own = {
  read_seq: 0,
  unread_count: 1,
  mention_count: 1,
  unread_from_seq: null,
  hidden: false,
};
const readOwn: Own = {
  read_seq: 1,
  unread_count: 0,
  mention_count: 0,
  unread_from_seq: null,
  hidden: false,
};

/** An inbox whose server holds cnv_a and cnv_b unread, cnv_c read and cnv_d a request. */
async function inboxWith(totals: Counts[], queued: QueuedWrite[] = []) {
  let entries = [
    wireEntry("cnv_a", 1, unreadOwn),
    wireEntry("cnv_b", 2, { ...readOwn, unread_from_seq: 1 }),
    wireEntry("cnv_c", 3, readOwn),
    wireEntry("cnv_d", 4, unreadOwn, "pending"),
  ];
  const inbox = await startedInbox(
    async (path) =>
      path === "/me/unread"
        ? totals.length > 1
          ? totals.shift()
          : totals[0]
        : { data: entries, has_more: false, inbox_seq: 4, epoch: "e1", reset: false },
    queued,
  );
  const own = (id: string) => inbox.get(id)?.conversation.members.find((m) => m.userId === "me");
  return {
    inbox,
    own,
    /** The server read cnv_a and cnv_b: the next sync carries it. */
    serverRead() {
      entries = [
        wireEntry("cnv_a", 5, readOwn),
        wireEntry("cnv_b", 6, readOwn),
        ...entries.slice(2),
      ];
    },
  };
}

const readAll = (id: string, upTo: Record<string, number>) =>
  ({
    kind: "readAll",
    id,
    conversationId: "",
    state: "queued",
    error: null,
    upTo,
    idempotencyKey: `k-${id}`,
  }) as const;

test("the inbox names only what the server's mark all read would change", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  // cnv_c has nothing unread; cnv_d is a request the server leaves alone.
  assert.deepEqual(f.inbox.readAllTargets(), { cnv_a: 1, cnv_b: 1 });
});

test("a queued read of every conversation shows them read, and as they were when refused", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const before = { a: f.inbox.get("cnv_a"), b: f.inbox.get("cnv_b") };
  const w = readAll("ra1", f.inbox.readAllTargets());

  f.inbox.readAllQueued(w);
  assert.deepEqual(
    [f.own("cnv_a")?.readSeq, f.own("cnv_a")?.unreadCount, f.own("cnv_a")?.mentionCount],
    [1, 0, 0],
  );
  assert.equal(f.own("cnv_b")?.unreadFromSeq, null, "the mark is cleared");
  assert.deepEqual(f.inbox.unread.counts, none);
  // The request is left as it was.
  assert.equal(
    f.inbox.get("cnv_d")?.conversation.members.find((m) => m.userId === "me")?.unreadCount,
    1,
  );

  f.inbox.readAllGone(w);
  assert.equal(f.inbox.get("cnv_a"), before.a);
  assert.equal(f.inbox.get("cnv_b"), before.b);
  assert.deepEqual(f.inbox.unread.counts, { messages: 1, conversations: 2, mentions: 1 });
});

test("the answer gives the totals, and each entry shows read until the inbox holds it", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const w = readAll("ra1", f.inbox.readAllTargets());
  f.inbox.readAllQueued(w);
  // The server counts a message that arrived elsewhere since: its answer wins.
  f.inbox.readAllApplied(w, { messages: 0, conversations: 0, mentions: 0 });
  assert.equal(f.own("cnv_a")?.unreadCount, 0, "still shown: the inbox holds the old entry");
  assert.deepEqual(f.inbox.unread.counts, none);

  f.serverRead();
  await f.inbox.sync();
  assert.equal(f.own("cnv_a")?.readSeq, 1);
  assert.equal(f.own("cnv_b")?.unreadFromSeq, null);
  assert.deepEqual(f.inbox.unread.counts, none);
});

test("an entry whose counts drifted past its receipt stays read once the answer comes", async () => {
  // Read to the latest message, yet counting one: the server's read zeroes it.
  const drifted: Own = { ...readOwn, unread_count: 1 };
  const inbox = await startedInbox(async (path) =>
    path === "/me/unread"
      ? { messages: 1, conversations: 1, mentions: 0 }
      : {
          data: [wireEntry("cnv_a", 1, drifted)],
          has_more: false,
          inbox_seq: 1,
          epoch: "e1",
          reset: false,
        },
  );
  const own = () => inbox.get("cnv_a")?.conversation.members.find((m) => m.userId === "me");
  const w = readAll("ra1", inbox.readAllTargets());
  assert.deepEqual(w.upTo, { cnv_a: 1 });
  inbox.readAllQueued(w);
  assert.equal(own()?.unreadCount, 0);
  inbox.readAllApplied(w, none);
  assert.equal(own()?.unreadCount, 0, "the entry held still counts one: it is not the answer");
  assert.deepEqual(inbox.unread.counts, none);
});

test("a shadowed latest message of yours is not asked for: the read stops short of it", async () => {
  const entry = wireEntry("cnv_a", 1, { ...unreadOwn, read_seq: 0, unread_from_seq: 0 });
  Object.assign(entry.conversation, {
    last_message: {
      id: "m1",
      conversation_id: "cnv_a",
      seq: 1,
      version: 1,
      sender_id: "me",
      type: "text",
      text: "hi",
      attachments: [],
      metadata: {},
      reactions: [],
      mentioned_user_ids: [],
      mention_all: false,
      moderation: "shadowed",
      created_at: "2026-12-14T12:00:00Z",
      edited_at: null,
      deleted_at: null,
    },
  });
  const inbox = await startedInbox(async (path) =>
    path === "/me/unread"
      ? { messages: 0, conversations: 1, mentions: 0 }
      : { data: [entry], has_more: false, inbox_seq: 1, epoch: "e1", reset: false },
  );
  // The server's read stays at the receipt, so the entry that shows it can.
  assert.deepEqual(inbox.readAllTargets(), { cnv_a: 0 });
});

/**
 * An inbox whose totals reads answer `before` until `pend()` is called; the next read then
 * waits for `answer(counts)`, and every read after it answers `after`.
 */
async function inboxWithLateRead(after: Counts) {
  let late: ((c: Counts) => void) | null = null;
  let pending = false;
  const before = { messages: 1, conversations: 2, mentions: 1 };
  const inbox = await startedInbox(async (path) => {
    if (path !== "/me/unread")
      return {
        data: [wireEntry("cnv_a", 1, unreadOwn)],
        has_more: false,
        inbox_seq: 1,
        epoch: "e1",
        reset: false,
      };
    if (!pending) return late === null ? before : after;
    pending = false;
    return new Promise<Counts>((r) => {
      late = r;
    });
  });
  return {
    inbox,
    pend: () => {
      pending = true;
    },
    answer: (c: Counts) => (late as ((c: Counts) => void) | null)?.(c),
  };
}

/**
 * Queues a read of every conversation, starts a totals read the server answers late with
 * `late`, and applies the write's answer (nothing unread) before it; `after` answers the
 * reads that follow. Resolves with the totals shown then.
 */
async function answeredDuringRead(late: Counts, after: Counts) {
  const { inbox, pend, answer } = await inboxWithLateRead(after);
  const w = readAll("ra1", inbox.readAllTargets());
  inbox.readAllQueued(w);
  pend();
  const refreshing = inbox.unread.refresh();
  await new Promise((r) => setImmediate(r));
  inbox.readAllApplied(w, none);
  answer(late);
  await refreshing;
  return inbox.unread.counts;
}

test("a read of the totals begun before the answer does not replace it", async () => {
  // The late read holds the totals from before the write.
  assert.deepEqual(
    await answeredDuringRead({ messages: 1, conversations: 2, mentions: 1 }, none),
    none,
  );
});

test("a read of the totals dropped for the answer is followed by one that counts a message after it", async () => {
  // A message that arrived after the write: the late read may count it, the answer cannot.
  const later = { messages: 1, conversations: 1, mentions: 0 };
  assert.deepEqual(await answeredDuringRead(later, later), later);
});

test("the inbox shows a read of every conversation a previous run left queued", async () => {
  const f = await inboxWith(
    [{ messages: 1, conversations: 2, mentions: 1 }],
    [readAll("ra1", { cnv_a: 1, cnv_b: 1 })],
  );
  assert.equal(f.own("cnv_a")?.unreadCount, 0);
  assert.equal(f.own("cnv_b")?.unreadFromSeq, null);
  assert.deepEqual(f.inbox.unread.counts, none);
});

const { api, seen } = useRecordingApi(() => [500, {}]);

test("offline, markAllRead() waits in the queue as one write, and nothing goes over REST", async () => {
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl });
  client.markAllRead().catch(() => undefined);
  client.markAllRead().catch(() => undefined);
  const queued = async () => (await client.queuedMarks()).filter((w) => w.kind === "readAll");
  const deadline = Date.now() + 2000;
  while ((await queued()).length < 2 && Date.now() < deadline)
    await new Promise((r) => setImmediate(r));
  const writes = await queued();
  assert.equal(writes.length, 2, "never merged: each answers with the totals after it");
  assert.notEqual(
    (writes[0] as { idempotencyKey: string }).idempotencyKey,
    (writes[1] as { idempotencyKey: string }).idempotencyKey,
  );
  assert.deepEqual(
    seen.filter((r) => r.url.endsWith("/me/read")),
    [],
  );
  await client.disconnect();
});

const unreadMark = (id: string, conversationId: string, seq: number | null = 1): QueuedMark => ({
  kind: "unread",
  id,
  conversationId,
  state: "queued",
  error: null,
  seq,
});

test("interleaved readAll and markUnread preserve exact queue order", async () => {
  // readAll followed by markUnread leaves the conversation marked unread.
  const f1 = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const ra1 = readAll("ra1", f1.inbox.readAllTargets());
  const u1 = unreadMark("u1", "cnv_a", 1);
  f1.inbox.readAllQueued(ra1);
  f1.inbox.markQueued(u1);
  assert.equal(f1.own("cnv_a")?.unreadFromSeq, 1);
  assert.equal(f1.own("cnv_a")?.unreadCount, 0);
  assert.deepEqual(f1.inbox.unread.counts, { messages: 0, conversations: 1, mentions: 0 });
  // Dropping markUnread reveals readAll beneath it.
  f1.inbox.markGone(u1);
  assert.equal(f1.own("cnv_a")?.unreadFromSeq, null);
  assert.equal(f1.own("cnv_a")?.unreadCount, 0);
  assert.deepEqual(f1.inbox.unread.counts, none);

  // markUnread followed by readAll clears the unread mark.
  const f2 = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const u2 = unreadMark("u2", "cnv_c", 1);
  f2.inbox.markQueued(u2);
  assert.equal(f2.own("cnv_c")?.unreadFromSeq, 1);
  const ra2 = readAll("ra2", f2.inbox.readAllTargets());
  assert.equal(ra2.upTo.cnv_c, 1);
  f2.inbox.readAllQueued(ra2);
  assert.equal(f2.own("cnv_c")?.unreadFromSeq, null);
  assert.equal(f2.own("cnv_c")?.unreadCount, 0);
  assert.deepEqual(f2.inbox.unread.counts, none);
  // Rolling back readAll restores the earlier markUnread.
  f2.inbox.readAllGone(ra2);
  assert.equal(f2.own("cnv_c")?.unreadFromSeq, 1);
  assert.deepEqual(f2.inbox.unread.counts, { messages: 1, conversations: 3, mentions: 1 });
});

test("concurrent readAll writes apply and roll back independently", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const ra1 = readAll("ra1", { cnv_a: 1, cnv_b: 1 });
  const ra2 = readAll("ra2", { cnv_a: 1 });

  f.inbox.readAllQueued(ra1);
  f.inbox.readAllQueued(ra2);
  assert.deepEqual(f.inbox.unread.counts, none);

  // Rolling back ra1 leaves ra2 covering cnv_a, while cnv_b reverts to unread.
  f.inbox.readAllGone(ra1);
  assert.equal(f.own("cnv_a")?.unreadCount, 0);
  assert.equal(f.own("cnv_b")?.unreadFromSeq, 1);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 1, mentions: 0 });

  // Applying ra2 keeps cnv_a read.
  f.inbox.readAllApplied(ra2, { messages: 0, conversations: 1, mentions: 0 });
  assert.equal(f.own("cnv_a")?.unreadCount, 0);
  assert.deepEqual(f.inbox.unread.counts, { messages: 0, conversations: 1, mentions: 0 });
});

test("readAllApplied suppresses redundant changed callbacks while readAllQueued and readAllGone emit them", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const changed: string[] = [];
  const off = f.inbox.on("changed", (e) => changed.push(e.conversation.id));

  const w = readAll("ra1", f.inbox.readAllTargets());
  f.inbox.readAllQueued(w);
  assert.deepEqual(changed, ["cnv_a", "cnv_b"]);

  // Applied keeps the same visible entry identity: no redundant changed callbacks.
  changed.length = 0;
  f.inbox.readAllApplied(w, none);
  assert.deepEqual(changed, []);

  // A second readAll that gets refused restores entries and emits changed callbacks.
  const f2 = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const changed2: string[] = [];
  const off2 = f2.inbox.on("changed", (e) => changed2.push(e.conversation.id));
  const w2 = readAll("ra2", f2.inbox.readAllTargets());
  f2.inbox.readAllQueued(w2);
  changed2.length = 0;
  f2.inbox.readAllGone(w2);
  assert.deepEqual(changed2, ["cnv_a", "cnv_b"]);

  off();
  off2();
});

test("a changed listener that reads the inbox still hears of every entry a read of all changes", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const changed: string[] = [];
  // A UI listener reads the whole inbox when it hears of one entry.
  const off = f.inbox.on("changed", (e) => {
    changed.push(e.conversation.id);
    f.inbox.state.get();
  });
  const w = readAll("ra1", f.inbox.readAllTargets());

  f.inbox.readAllQueued(w);
  assert.deepEqual(changed, ["cnv_a", "cnv_b"]);
  changed.length = 0;
  f.inbox.readAllGone(w);
  assert.deepEqual(changed, ["cnv_a", "cnv_b"]);
  off();
});

test("syncPass prunes applied readAll marks and notifies listeners once they revert", async () => {
  const f = await inboxWith([{ messages: 1, conversations: 2, mentions: 1 }]);
  const w = readAll("ra1", f.inbox.readAllTargets());
  const changed: string[] = [];
  const off = f.inbox.on("changed", (e) => changed.push(e.conversation.id));

  f.inbox.readAllQueued(w);
  assert.deepEqual(changed, ["cnv_a", "cnv_b"]);
  changed.length = 0;

  f.inbox.readAllApplied(w, none);
  assert.deepEqual(changed, []);

  // Sync without serverRead(): the server did not return updated entries, so #syncPass
  // prunes the applied readAll marks (syncedAfter < begun) and notifies listeners once.
  await f.inbox.sync();
  assert.deepEqual(changed, ["cnv_a", "cnv_b"]);
  assert.equal(f.own("cnv_a")?.unreadCount, 1);
  assert.equal(f.own("cnv_b")?.unreadFromSeq, 1);
  off();
});

test("readAllQueued, readAllApplied, and unread.counts scale linearly with unread count", async () => {
  async function measure(count: number) {
    const entries = Array.from({ length: count }, (_, i) =>
      wireEntry(`cnv_${String(i).padStart(4, "0")}`, i + 1, unreadOwn),
    );
    const inbox = await startedInbox(async (path) =>
      path === "/me/unread"
        ? { messages: count, conversations: count, mentions: count }
        : { data: entries, has_more: false, inbox_seq: count, epoch: "e1", reset: false },
    );
    let changedCount = 0;
    const off = inbox.on("changed", () => {
      changedCount++;
    });
    inbox.state.get();
    inbox.unread.state.get();

    const w = readAll("ra_scale", inbox.readAllTargets());
    const t0 = performance.now();
    inbox.readAllQueued(w);
    const t1 = performance.now();
    const counts = inbox.unread.counts;
    const t2 = performance.now();
    inbox.state.get();
    inbox.unread.state.get();
    inbox.readAllApplied(w, none);
    inbox.state.get();
    inbox.unread.state.get();
    const t3 = performance.now();

    off();
    assert.deepEqual(counts, none);
    assert.equal(changedCount, count, "readAllApplied must not fire redundant changed callbacks");
    return { total: t3 - t0, unreadCounts: t2 - t1 };
  }

  // Warm up JIT.
  await measure(50);

  const runs50 = [];
  const runs500 = [];
  for (let i = 0; i < 5; i++) {
    runs50.push(await measure(50));
    runs500.push(await measure(500));
  }
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const total50 = med(runs50.map((r) => r.total));
  const total500 = med(runs500.map((r) => r.total));
  const counts50 = med(runs50.map((r) => r.unreadCounts));
  const counts500 = med(runs500.map((r) => r.unreadCounts));

  // 10x input growth must stay near linear (quadratic O(U^2) would be ~40x-100x).
  assert.ok(
    total500 < Math.max(total50 * 25, 50),
    `expected linear scaling for readAll (50: ${total50.toFixed(2)}ms, 500: ${total500.toFixed(2)}ms)`,
  );
  assert.ok(
    counts500 < Math.max(counts50 * 25, 10),
    `expected linear scaling for unread.counts (50: ${counts50.toFixed(2)}ms, 500: ${counts500.toFixed(2)}ms)`,
  );
});
