// Unit tests for the inbox and unread totals a store keeps: a client given the
// store again shows them before the network answers, offline too, carries on from the
// saved inbox_seq while the store holds the whole inbox, and reads it whole again once the
// store's bound left entries out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Inbox } from "../dist/esm/inbox.js";
import { type ChatStore, MemoryStore, storeFor } from "../dist/esm/store.js";
import { wireConversation } from "./wire-conversation.ts";

const page = (ids: string[], inboxSeq: number) => ({
  data: ids.map((id, i) => ({
    conversation: wireConversation(id),
    inbox_seq: i + 1,
    last_activity_at: `2026-12-14T12:00:0${i}.123456Z`,
  })),
  has_more: false,
  inbox_seq: inboxSeq,
  epoch: "e1",
  reset: false,
});

/** An inbox over `store`, answering each request with `answer`. */
function inboxOver(store: ChatStore, answer: (path: string) => Promise<unknown>, owned = true) {
  const paths: string[] = [];
  const errors: unknown[] = [];
  const inbox = new Inbox({
    rest: (_method: string, path: string) => {
      paths.push(path);
      return answer(path);
    },
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {}, follow: () => () => {} },
    store,
    storeOwned: async () => owned,
    reportStoreError: (e: unknown) => errors.push(e),
  } as never);
  return { inbox, paths, errors };
}

const ids = (list: readonly { conversation: { id: string } }[]) =>
  list.map((e) => e.conversation.id);
const offline = () => Promise.reject(new Error("offline"));
/** Waits until the store holds what `held` reads, its save having landed, for at most a second. */
async function saved(held: () => Promise<unknown>) {
  const deadline = Date.now() + 1000;
  while ((await held()) === null) {
    if (Date.now() > deadline) throw new Error("The store's save did not land.");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("a new client shows the inbox the store saved, offline, and carries on from its inbox_seq", async () => {
  const store = new MemoryStore();
  const first = inboxOver(store, async () => page(["cnv_a", "cnv_b"], 2));
  await first.inbox.start();
  await saved(() => store.inbox());

  const second = inboxOver(store, offline);
  await second.inbox.start();
  assert.deepEqual(ids(second.inbox.entries()), ["cnv_b", "cnv_a"]);
  // The sync failing leaves what the store held shown, with the error beside it.
  await second.inbox.sync().catch(() => undefined);
  const state = second.inbox.state.get();
  assert.equal(state.status, "ready");
  assert.match(String(state.error), /offline/);
  assert.deepEqual(ids(state.entries), ["cnv_b", "cnv_a"]);
  assert.match(second.paths[0] ?? "", /after=2/, "reads only what changed since");
});

test("the inbox shows before the network answers", async () => {
  const store = new MemoryStore();
  const first = inboxOver(store, async () => page(["cnv_a"], 1));
  await first.inbox.start();
  await saved(() => store.inbox());

  let answer: (v: unknown) => void = () => {};
  const second = inboxOver(store, () => new Promise((resolve) => (answer = resolve)));
  await second.inbox.start();
  assert.equal(second.inbox.state.get().status, "ready");
  assert.deepEqual(ids(second.inbox.entries()), ["cnv_a"]);
  answer({ data: [], has_more: false, inbox_seq: 1, epoch: "e1", reset: false });
});

test("past the store's bound, the inbox shows the newest and reads the whole inbox again", async () => {
  const store = new MemoryStore({ inboxEntries: 2 });
  const first = inboxOver(store, async () => page(["cnv_a", "cnv_b", "cnv_c"], 3));
  await first.inbox.start();
  await saved(() => store.inbox());

  // cnv_c was deleted meanwhile: the whole read does not list it.
  const second = inboxOver(store, async () => page(["cnv_a", "cnv_b"], 4));
  const removed: string[] = [];
  second.inbox.on("removed", (id) => removed.push(id));
  const synced = second.inbox.sync();
  await second.inbox.start();
  assert.deepEqual(ids(second.inbox.entries()), ["cnv_c", "cnv_b"], "the newest two");
  await synced;
  assert.doesNotMatch(second.paths[0] ?? "", /after=/);
  assert.deepEqual(ids(second.inbox.entries()), ["cnv_b", "cnv_a"]);
  assert.deepEqual(removed, ["cnv_c"]);
});

test("a store another user holds shows nothing", async () => {
  const store = new MemoryStore();
  const first = inboxOver(store, async () => page(["cnv_a"], 1));
  await first.inbox.start();
  await saved(() => store.inbox());

  const second = inboxOver(store, offline, false);
  await second.inbox.start();
  assert.equal(second.inbox.state.get().status, "error");
  assert.deepEqual(second.inbox.entries(), []);
});

test("the unread totals the server counted last show offline", async () => {
  const store = new MemoryStore();
  const counts = { messages: 4, conversations: 2, mentions: 1 };
  const first = inboxOver(store, async () => counts);
  await first.inbox.unread.start();
  await saved(() => store.unreadTotals());

  const second = inboxOver(store, offline);
  await second.inbox.unread.start();
  const state = second.inbox.unread.state.get();
  assert.equal(state.status, "ready");
  assert.match(String(state.error), /offline/);
  assert.deepEqual(state.counts, counts);
});

test("nothing is saved after sign-out, so the next user never sees it", async () => {
  const store = new MemoryStore();
  let checks = 0;
  const saves: string[] = [];
  store.saveInbox = async () => {
    saves.push("inbox");
  };
  store.saveUnreadTotals = async () => {
    saves.push("unread");
  };
  // The answers land after signOut() cleared the store.
  const inbox = new Inbox({
    rest: async (_m: string, path: string) =>
      path === "/me/unread" ? { messages: 1, conversations: 1, mentions: 0 } : page(["cnv_a"], 1),
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {} },
    store,
    storeOwned: async () => {
      checks++;
      return true;
    },
    signedOut: true,
  } as never);
  await inbox.start();
  await inbox.unread.start();
  // Both seeds and both saves asked the owner; each save gives up right after.
  await saved(async () => (checks >= 4 ? true : null));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(saves, []);
});

test("a store without an inbox, given as a promise, leaves the inbox to the network", async () => {
  const bare = new MemoryStore();
  const store = storeFor(
    Promise.resolve({
      ...Object.fromEntries(
        [
          "messages",
          "saveMessages",
          "saveChanges",
          "position",
          "savePosition",
          "deleteConversation",
          "owner",
          "saveOwner",
          "writes",
          "saveWrite",
          "deleteWrite",
          "clear",
        ].map((k) => [
          k,
          (bare[k as keyof MemoryStore] as (...a: unknown[]) => unknown).bind(bare),
        ]),
      ),
    } as ChatStore),
  );
  const f = inboxOver(store, async (path) =>
    path === "/me/unread" ? { messages: 2, conversations: 1, mentions: 0 } : page(["cnv_a"], 1),
  );
  await f.inbox.start();
  await f.inbox.unread.start();
  assert.deepEqual(ids(f.inbox.entries()), ["cnv_a"]);
  assert.deepEqual(f.inbox.unread.counts, { messages: 2, conversations: 1, mentions: 0 });
  assert.deepEqual(f.errors, []);
});

test("after a save fails, the next one saves the whole inbox", async () => {
  const store = new MemoryStore();
  const real = store.saveInbox.bind(store);
  let fail = true;
  store.saveInbox = async (change) => {
    if (fail) throw new Error("busy");
    return real(change);
  };
  let answer = page(["cnv_a", "cnv_b"], 2);
  const f = inboxOver(store, async () => answer);
  await f.inbox.start();
  await saved(async () => (f.errors.length > 0 ? true : null));

  // A change of one entry saves every entry, not only that one.
  fail = false;
  answer = { ...page(["cnv_a", "cnv_c"], 3), data: page(["cnv_a", "cnv_c"], 3).data.slice(1) };
  await f.inbox.sync();
  await saved(() => store.inbox());
  assert.deepEqual(ids((await store.inbox())?.entries ?? []).sort(), ["cnv_a", "cnv_b", "cnv_c"]);
});

/** A first run that leaves `store` holding the inbox (cnv_a) and the unread totals. */
async function savedFirstRun(store: ChatStore) {
  const first = inboxOver(store, async (path) =>
    path === "/me/unread" ? { messages: 1, conversations: 1, mentions: 0 } : page(["cnv_a"], 1),
  );
  await first.inbox.start();
  await first.inbox.unread.start();
  await saved(() => store.inbox());
  await saved(() => store.unreadTotals());
}

test("over what the store held, start() after a failed first sync syncs again", async () => {
  const store = new MemoryStore();
  await savedFirstRun(store);

  const second = inboxOver(store, offline);
  await second.inbox.start();
  await second.inbox.sync().catch(() => undefined);
  await second.inbox.unread.start();
  const before = second.paths.length;
  await second.inbox.start();
  await second.inbox.unread.start();
  assert.deepEqual(
    second.paths.slice(before).map((p) => p.split("?")[0]),
    ["/sync", "/me/unread"],
  );
});

test("after sign-out, a client shows nothing the store held", async () => {
  const store = new MemoryStore();
  await savedFirstRun(store);

  const inbox = new Inbox({
    rest: offline,
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {} },
    store,
    storeOwned: async () => true,
    signedOut: true,
  } as never);
  await inbox.start();
  await inbox.unread.start();
  assert.deepEqual(inbox.entries(), []);
  assert.equal(inbox.unread.counts, null);
});
