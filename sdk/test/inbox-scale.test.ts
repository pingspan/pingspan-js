// The inbox under load: a /sync outage with a stream of events runs one retry
// loop, each gap waits its own time, and a large inbox stays fast with followPresence open
// and with a read of every conversation queued.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatError } from "../dist/esm/errors.js";
import { Inbox } from "../dist/esm/inbox.js";
import { MemoryStore } from "../dist/esm/store.js";
import { toConversation } from "../dist/esm/types.js";
import { backoffsAtTheirCap, wait } from "./stand-in-world.ts";
import { wireConversation } from "./wire-conversation.ts";

backoffsAtTheirCap();

/** A stand-in client, connected while `up.value` holds, answering requests with `rest`. */
function inboxOn(rest: (path: string) => Promise<unknown>, follows = { calls: 0 }) {
  const waits = new Set<() => void>();
  const up = {
    value: true,
    connection: 1,
    /** The connection drops. */
    down() {
      this.value = false;
      for (const end of [...waits]) end();
    },
  };
  const inbox = new Inbox({
    rest: (_m: string, path: string) => rest(path),
    get state() {
      return up.value ? "connected" : "offline";
    },
    get connection() {
      return up.connection;
    },
    // As the client's: the wait ends when the connection does.
    waitOnConnection: (ms: number, connection: number) =>
      new Promise<boolean>((r) => {
        const end = () => {
          clearTimeout(timer);
          waits.delete(end);
          r(up.value && up.connection === connection);
        };
        const timer = setTimeout(end, ms);
        waits.add(end);
      }),
    ack: () => {},
    presence: {
      receive: () => {},
      follow: () => {
        follows.calls++;
        return () => {};
      },
    },
  } as never);
  return { inbox, up };
}

const page = (n: number) => ({
  data: Array.from({ length: n }, (_, i) => ({
    conversation: wireConversation(`cnv_${String(i).padStart(6, "0")}`),
    inbox_seq: i + 1,
    last_activity_at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
  })),
  has_more: false,
  inbox_seq: n,
  epoch: "e1",
  reset: false,
});

const update = (n: number, id = "cnv_000000") => ({
  conversation_id: id,
  inbox_seq: n,
  epoch: "e1",
  last_activity_at: "2026-12-09T12:00:00Z",
  member: wireConversation(id).members[0],
});

test("events during a /sync outage wait for one retry loop instead of starting more", async () => {
  let syncs = 0;
  let failing = false;
  const { inbox, up } = inboxOn(async () => {
    syncs++;
    if (failing) throw new ChatError("unavailable", "unavailable", 503);
    return page(1);
  });
  await inbox.sync();
  failing = true;
  const base = syncs;
  // Update 2 never comes: every later one waits behind the gap.
  let n = 3;
  const stream = setInterval(() => inbox.receive(update(n++)), 50);
  await wait(2_200);
  clearInterval(stream);
  up.down(); // ends the retry loop
  // One loop: the first sync after the 500 ms gap wait, then retries 0.5 s and 1 s later.
  assert.ok(syncs - base <= 4, `syncs during the outage: ${syncs - base}`);
});

test("a second gap waits its own time once the first one filled", async () => {
  let syncs = 0;
  const { inbox, up } = inboxOn(async () => {
    syncs++;
    return page(1);
  });
  await inbox.sync();
  const base = syncs;
  inbox.receive(update(3)); // 2 missing
  await wait(400);
  inbox.receive(update(2)); // fills it
  inbox.receive(update(5)); // 4 missing, from now on
  await wait(200);
  assert.equal(syncs, base, "the second gap had not waited its 500 ms yet");
  await wait(400);
  assert.equal(syncs, base + 1);
  // The stand-in's sync never reaches 5: stop waiting for it.
  inbox.pause();
  up.down();
});

test("a sync of a large inbox stays fast with followPresence open", async () => {
  const follows = { calls: 0 };
  const { inbox } = inboxOn(async () => page(3_000), follows);
  const stop = inbox.followPresence(20);
  const t0 = performance.now();
  await inbox.sync();
  await wait(0);
  const ms = performance.now() - t0;
  stop();
  // Listing the inbox again on each of the 3,000 entries took seconds.
  assert.ok(ms < 1_000, `sync took ${ms.toFixed(0)} ms`);
});

test("a read of every conversation queued over a large inbox stays fast", async () => {
  const { inbox } = inboxOn(async () => page(1_000));
  await inbox.sync();
  // The inbox screen is open, as it is when the user taps "Mark all read".
  const stop = inbox.followPresence(20);
  const upTo = inbox.readAllTargets();
  const t0 = performance.now();
  inbox.readAllQueued({
    kind: "readAll",
    id: "w1",
    conversationId: "",
    state: "queued",
    error: null,
    upTo,
    idempotencyKey: "k",
  } as never);
  inbox.entries();
  await wait(0);
  const ms = performance.now() - t0;
  stop();
  // Each conversation's marks were found by scanning every mark: seconds at 1,000.
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
});

/**
 * A synced inbox whose catch-up after a welcome is under way: its page, read before a new
 * conversation cnv_000001 was made, waits for `release()`; a later pass reads it.
 */
async function catchingUp() {
  const c = { syncs: 0, release: () => {} };
  const { inbox, up } = inboxOn(async () => {
    c.syncs++;
    if (c.syncs === 1) return page(1);
    if (c.syncs === 2) {
      await new Promise<void>((r) => (c.release = r));
      return page(1);
    }
    const two = page(2);
    return { ...two, data: two.data.slice(1) };
  });
  await inbox.sync();
  inbox.catchUp(); // a welcome
  await wait(0);
  return Object.assign(c, { inbox, up });
}

test("an event for a new conversation during a catch-up's sync is read by another pass", async () => {
  const c = await catchingUp();
  const { inbox, up } = c;
  inbox.receive(update(2, "cnv_000001"));
  c.release();
  await wait(50);
  assert.equal(c.syncs, 3, "another pass read the new conversation");
  assert.ok(inbox.entries().some((e) => e.conversation.id === "cnv_000001"));
  up.down();
});

test("an event for a new conversation in the turns just after a catch-up's last pass is read", async () => {
  // The sync's own status and the retry loop clear a few microtasks apart after its last
  // pass: an event (as a long poll hands them over) at any turn in between is read too.
  for (let turns = 0; turns < 12; turns++) {
    const c = await catchingUp();
    const { inbox, up } = c;
    c.release();
    for (let i = 0; i < turns; i++) await Promise.resolve();
    inbox.receive(update(2, "cnv_000001"));
    await wait(50);
    assert.ok(
      inbox.entries().some((e) => e.conversation.id === "cnv_000001"),
      `the event ${turns} turns after the pass was read`,
    );
    up.down();
  }
});

test("a new conversation's event a lagging sync does not reach yet waits for the gap wait", async () => {
  let syncs = 0;
  const { inbox, up } = inboxOn(async () => {
    syncs++;
    return page(1); // the read lags: it never reaches the new conversation's event
  });
  await inbox.sync();
  inbox.receive(update(2, "cnv_new"));
  await wait(300);
  up.down();
  inbox.pause();
  assert.ok(syncs <= 3, `${syncs} syncs in 300 ms: each sync started the next at once`);
});

async function seedStore(count: number, userId: (i: number) => string, capacity = count) {
  const store = new MemoryStore({ inboxEntries: capacity });
  const put = Array.from({ length: count }, (_, i) => {
    const wire = wireConversation(`cnv_${String(i).padStart(6, "0")}`);
    wire.members[1].user_id = userId(i);
    return {
      conversation: toConversation(wire),
      inboxSeq: i + 1,
      lastActivityAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    };
  });
  await store.saveInbox({ reset: true, put, remove: [], inboxSeq: count, epoch: "e1" });
  return store;
}

function storedInbox(
  store: MemoryStore,
  follow: (userIds: readonly string[]) => () => void = () => () => {},
) {
  return new Inbox({
    rest: () => new Promise(() => {}),
    state: "connected",
    connection: 1,
    waitOnConnection: () => new Promise(() => {}),
    ack: () => {},
    presence: { receive: () => {}, follow },
    store,
    storeOwned: async () => true,
    reportStoreError: () => {},
  } as never);
}

test("hydrating 200 stored entries with followPresence(20) refreshes at most twice", async () => {
  const store = await seedStore(200, (i) => `user_${String(i).padStart(3, "0")}`, 300);

  const followedLists: string[][] = [];
  let stoppedHandles = 0;
  const inbox = storedInbox(store, (userIds) => {
    followedLists.push([...userIds]);
    return () => {
      stoppedHandles++;
    };
  });

  const stop = inbox.followPresence(20);
  await inbox.start();
  await wait(10);

  assert.ok(
    followedLists.length <= 2,
    `expected at most 2 presence follow passes, got ${followedLists.length}`,
  );
  assert.equal(followedLists.length, 2);
  assert.deepEqual(followedLists[0], []);
  assert.equal(followedLists[1]?.length, 20);
  assert.equal(followedLists[1]?.[0], "user_199");
  assert.equal(followedLists[1]?.[19], "user_180");

  stop();
  assert.equal(stoppedHandles, 2);
});

test("stopping followPresence before its queued refresh cancels it", async () => {
  const store = await seedStore(10, (i) => `user_${i}`, 50);

  let followCalls = 0;
  let stopCalls = 0;
  const inbox = storedInbox(store, () => {
    followCalls++;
    return () => {
      stopCalls++;
    };
  });

  await inbox.start();
  const stop = inbox.followPresence(5);
  assert.equal(followCalls, 1);
  // The oldest entry moves to the top, which changes who is followed; the refresh it
  // queues has not run when the screen closes.
  inbox.receive({ ...update(11, "cnv_000000"), last_activity_at: "2027-01-01T00:00:00Z" });
  stop();
  await wait(10);

  assert.equal(followCalls, 1, "no refresh runs after cleanup");
  assert.equal(stopCalls, 1, "active presence handle was stopped");
});

test("Inbox.entries and MemoryStore.inbox preserve microsecond and conversation id descending order", async () => {
  const store = new MemoryStore({ inboxEntries: 10 });
  const specs = [
    { id: "cnv_a", at: "2026-12-14T12:00:00.000001Z" },
    { id: "cnv_b", at: "2026-12-14T12:00:00.000002Z" },
    { id: "cnv_c", at: "2026-12-14T12:00:00.000002Z" },
    { id: "cnv_d", at: "2026-12-14T12:00:00.000000Z" },
  ];
  await store.saveInbox({
    reset: true,
    put: specs.map((s, i) => ({
      conversation: toConversation(wireConversation(s.id)),
      inboxSeq: i + 1,
      lastActivityAt: s.at,
    })),
    remove: [],
    inboxSeq: specs.length,
    epoch: "e1",
  });

  const stored = await store.inbox();
  assert.deepEqual(
    stored?.entries.map((e) => e.conversation.id),
    ["cnv_c", "cnv_b", "cnv_a", "cnv_d"],
  );

  const inbox = storedInbox(store);
  await inbox.start();
  assert.deepEqual(
    inbox.entries().map((e) => e.conversation.id),
    ["cnv_c", "cnv_b", "cnv_a", "cnv_d"],
  );
});
