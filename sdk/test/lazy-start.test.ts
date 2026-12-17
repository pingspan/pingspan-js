// A ChatClient touches neither the store nor the network until it is used: a
// framework may create a client and throw it away, as React does with a state initializer
// under StrictMode, and that client must not clear the store the kept one uses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import { MemoryStore } from "../dist/esm/store.js";
import { useUnreachableSocket } from "./unreachable-socket.ts";

/** A store another user left, which records every call made on it. */
class Recording extends MemoryStore {
  calls: string[] = [];
}
for (const name of ["owner", "saveOwner", "writes", "clear"] as const) {
  const original = MemoryStore.prototype[name] as (...a: unknown[]) => Promise<unknown>;
  Recording.prototype[name] = function (this: Recording, ...args: unknown[]) {
    this.calls.push(name);
    return original.apply(this, args);
  } as never;
}

async function leftBy(userId: string) {
  const store = new Recording();
  await store.saveOwner(userId);
  store.calls = [];
  return store;
}

const socket = useUnreachableSocket();

const settle = () => new Promise((r) => setTimeout(r, 10));

/** Resolves once `done` holds, or fails after about `ms`. */
async function until(done: () => boolean | Promise<boolean>, what: string, ms = 2000) {
  for (let i = 0; i < ms / 5 && !(await done()); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(await done(), what);
}

test("creating a client touches neither the store nor the network", async () => {
  const store = await leftBy("u_other");
  new ChatClient({ token: "t", userId: "u_me", store });
  await settle();
  assert.deepEqual(store.calls, []);
  assert.equal(socket.opened, 0);
  assert.equal(await store.owner(), "u_other");
});

test("the first connect() clears a store another user left, once", async () => {
  const store = await leftBy("u_other");
  const client = new ChatClient({ token: "t", userId: "u_me", store });
  // The unreachable socket closes at once, so the client may already be reconnecting
  // (its first backoff can be near 0 ms) when the store's read lands: count opens from
  // where each connect starts, not exact totals. A failed wait still disconnects, so the
  // reconnect loop never keeps the test run alive.
  try {
    void client.connect().catch(() => undefined);
    await until(
      () => socket.opened >= 1 && store.calls.includes("writes"),
      "the first connect read",
    );
    await client.disconnect();
    const before = socket.opened;
    void client.connect().catch(() => undefined);
    await until(() => socket.opened > before, "the second connect opened a socket");
  } finally {
    await client.disconnect();
  }
  assert.equal(store.calls.filter((c) => c === "clear").length, 1);
  assert.equal(store.calls.filter((c) => c === "writes").length, 1);
  assert.equal(await store.owner(), "u_me");
});

test("a send before any connect starts the store's work too", async () => {
  const store = await leftBy("u_other");
  const client = new ChatClient({ token: "t", userId: "u_me", store });
  const handle = client.conversation("c1");
  void handle.send({ text: "hi" }).catch(() => undefined);
  await until(async () => (await store.writes()).length === 1, "the send was saved");
  assert.ok(store.calls.includes("clear"));
  assert.equal(await store.owner(), "u_me");
  assert.equal((await store.writes()).length, 1);
  await client.signOut();
});

test("signOut() waits for an owner check a handle started, then clears the store", async () => {
  const store = await leftBy("u_other");
  // A store that answers slower than the sign-out reaches its clear, as a disk may.
  const owner = store.owner.bind(store);
  store.owner = async () => {
    await new Promise((r) => setTimeout(r, 5));
    return owner();
  };
  const client = new ChatClient({ token: "t", userId: "u_me", store });
  client.conversation("c1");
  await client.signOut();
  // The check a handle started ends before the clear: none of its writes land after it.
  assert.equal(store.calls.at(-1), "clear");
  assert.equal(await store.owner(), null);
});
