// One client reads and writes a store at a time (#652): when a new user's client starts
// using a store, the client before it stops writing to it, and the store work it started
// ends before the new client checks the store's owner. Otherwise a page load of the old
// user still in flight lands in a store now marked as the new user's.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import { MemoryStore } from "../dist/esm/store.js";

const NOW = "2026-12-09T00:00:00Z";

const wireMessage = (seq: number, sender: string) => ({
  id: `${sender}-m${seq}`,
  conversation_id: "c1",
  seq,
  version: seq,
  client_message_id: `${sender}-cm${seq}`,
  sender_id: sender,
  type: "text",
  text: `from ${sender}`,
  attachments: [],
  parent_message_id: null,
  metadata: {},
  moderation: "allowed",
  moderation_skipped: false,
  created_at: NOW,
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
});

const wireConversation = (lastSeq: number) => ({
  id: "c1",
  type: "direct",
  state: "active",
  frozen_reason: null,
  expires_at: null,
  key: null,
  members: [],
  last_seq: lastSeq,
  version: lastSeq,
  last_message: null,
  metadata: {},
  created_at: NOW,
  updated_at: NOW,
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Answers the REST calls of every client: each user's page of c1 is one message from
 * them. `hold` keeps the first user's page waiting until released.
 */
function serve(hold: string) {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  let arrive: () => void = () => {};
  /** Resolves once the held page's request has come in. */
  const arrived = new Promise<void>((r) => (arrive = r));
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/conversations/c1/messages")) {
      if (token === hold) {
        arrive();
        await held;
      }
      return json({ data: [wireMessage(1, token)], has_more: false });
    }
    if (url.pathname.endsWith("/conversations/c1")) return json(wireConversation(1));
    return new Response("{}", { status: 404 });
  };
  return { release, arrived };
}

const client = (userId: string, store: MemoryStore) =>
  new ChatClient({ token: userId, userId, store, apiUrl: "http://api.test/v1" });

const settle = () => new Promise((r) => setTimeout(r, 10));

test("a page load in flight when the next user's client starts never reaches the store", async () => {
  const { release, arrived } = serve("alice");
  const store = new MemoryStore();
  const alice = client("alice", store);
  const loading = alice.conversation("c1").load();
  await arrived;

  // The app drops Alice's client without signOut() and creates Bob's on the same store.
  const bob = client("bob", store);
  const bobsChat = bob.conversation("c1");
  await bobsChat.load();
  release();
  // Alice's client still answers its own caller.
  assert.deepEqual(
    (await loading).map((m) => m.senderId),
    ["alice"],
  );
  await settle();

  assert.equal(await store.owner(), "bob");
  assert.deepEqual(
    (await store.messages("c1", 50)).map((m) => m.senderId),
    ["bob"],
  );
});

test("the next user's client waits for a save already running, then clears it", async () => {
  serve("nobody");
  const store = new MemoryStore();
  // A save slower than the next client's owner check, as a disk may be.
  let saving: () => void = () => {};
  const save = store.saveMessages.bind(store);
  store.saveMessages = async (msgs) => {
    if (msgs[0]?.senderId === "alice") await new Promise<void>((r) => (saving = r));
    return save(msgs);
  };
  const alice = client("alice", store);
  await alice.conversation("c1").load();

  const bob = client("bob", store);
  const owned = bob.storeOwned();
  await settle();
  assert.equal(await store.owner(), "alice", "Bob's check waits for Alice's save");
  saving();
  assert.equal(await owned, true);
  assert.equal(await store.owner(), "bob");
  assert.deepEqual(await store.messages("c1", 50), []);
});

test("a save a signing-out client still runs ends before the next user's client clears", async () => {
  serve("nobody");
  const store = new MemoryStore();
  let saving: () => void = () => {};
  let started: () => void = () => {};
  const held = new Promise<void>((r) => (started = r));
  const save = store.saveMessages.bind(store);
  store.saveMessages = async (msgs) => {
    if (msgs[0]?.senderId === "alice") {
      started();
      await new Promise<void>((r) => (saving = r));
    }
    return save(msgs);
  };
  const alice = client("alice", store);
  const chat = alice.conversation("c1");
  await chat.load();
  await held;
  // signOut() takes its handles out of the client while their saves still run: once it
  // has, the client opens a new handle for the same conversation.
  const signingOut = alice.signOut();
  for (let i = 0; i < 1000 && alice.conversation("c1") === chat; i++) await Promise.resolve();
  assert.notEqual(alice.conversation("c1"), chat, "signOut() took the handles out");
  const bob = client("bob", store);
  const owned = bob.storeOwned();
  // Without the wait for Alice's save, Bob's check would mark the store his by now.
  for (let i = 0; i < 1000 && (await store.owner()) !== "bob"; i++) await Promise.resolve();
  assert.equal(await store.owner(), "alice", "Bob's check waits for Alice's save");
  saving();
  assert.equal(await owned, true);
  await signingOut;

  assert.equal(await store.owner(), "bob");
  assert.deepEqual(await store.messages("c1", 50), []);
});

test("a client a newer one took the store from reads nothing from it", async () => {
  serve("nobody");
  const store = new MemoryStore();
  const alice = client("alice", store);
  const chat = alice.conversation("c1");
  await chat.load();
  const bob = client("bob", store);
  await bob.conversation("c1").load();

  assert.equal(await alice.storeOwned(), false);
  assert.deepEqual(await chat.stored(), []);
  assert.deepEqual(await alice.conversation("c2").stored(), []);
  // Its sign-out leaves the store, now Bob's, alone.
  await alice.signOut();
  assert.equal(await store.owner(), "bob");
  assert.deepEqual(
    (await store.messages("c1", 50)).map((m) => m.senderId),
    ["bob"],
  );
});

test("signing out a client another client for the same user took the store from still clears it", async () => {
  serve("nobody");
  const store = new MemoryStore();
  const first = client("alice", store);
  await first.conversation("c1").load();
  const second = client("alice", store);
  await second.conversation("c1").load();

  await first.signOut();
  assert.deepEqual(await store.messages("c1", 50), []);
  // The other client writes nothing into the cleared store from then on.
  assert.equal(await second.storeOwned(), false);
});

test("signing out a client never used leaves another user's store alone", async () => {
  serve("nobody");
  const store = new MemoryStore();
  const bob = client("bob", store);
  await bob.conversation("c1").load();

  await client("alice", store).signOut();
  assert.equal(await store.owner(), "bob");
  assert.deepEqual(
    (await store.messages("c1", 50)).map((m) => m.senderId),
    ["bob"],
  );
});
