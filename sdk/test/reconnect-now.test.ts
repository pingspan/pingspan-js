// reconnectNow() against a socket that never opens: the reconnect loop's backoff is cut
// short, and a client that was disconnected does not reopen.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import { MemoryStore } from "../dist/esm/store.js";
import { backoffsAtTheirCap, wait } from "./stand-in-world.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";

const socket = useUnreachableSocket();
// Every backoff step waits its full cap, so only reconnectNow() ends one early.
backoffsAtTheirCap();

/**
 * Moves mocked time on by `ms` in 5 ms steps, letting the promises each step settles run
 * before the next (setImmediate is left real).
 */
async function advance(t: TestContext, ms: number) {
  for (let left = ms; left > 0; left -= 5) {
    t.mock.timers.tick(Math.min(5, left));
    await new Promise((r) => setImmediate(r));
  }
}

/** Moves mocked time on in 5 ms steps until `p` settles, then rejects as it did. */
async function settled(t: TestContext, p: Promise<unknown>) {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 200 && !done; i++) await advance(t, 5);
  return p;
}

/** Resolves once `done` holds, or fails after about `ms`, well within a backoff step. */
async function until(done: () => boolean, what: string, ms = 200) {
  for (let i = 0; i < ms / 5 && !done(); i++) await wait(5);
  assert.ok(done(), what);
}

test("reconnectNow ends the backoff and tries again at once", async () => {
  const client = new ChatClient({ token: "t" });
  await assert.rejects(client.connect());
  await wait(20);
  assert.equal(socket.opened, 1, "the first backoff step is still running");
  client.reconnectNow();
  await until(() => socket.opened === 2, "reconnectNow opened the next socket");
  await client.disconnect();
});

test("reconnectNow ends a newer loop's backoff after an older loop's wait ran out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = new ChatClient({ token: "t" });
  await assert.rejects(settled(t, client.connect()));
  // A second connect() fails too and starts a newer loop, waiting 1 s, while the first
  // loop's 500 ms wait is still running.
  await assert.rejects(settled(t, client.connect()));
  try {
    await advance(t, 600);
    assert.equal(socket.opened, 2, "both loops are still waiting");
    client.reconnectNow();
    await advance(t, 5);
    assert.equal(socket.opened, 3, "reconnectNow cut the newer loop's backoff short");
  } finally {
    await client.disconnect();
  }
});

test("reconnectNow does nothing once the client is disconnected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = new ChatClient({ token: "t" });
  await assert.rejects(settled(t, client.connect()));
  await client.disconnect();
  client.reconnectNow();
  await advance(t, 31_000); // past the longest backoff step
  assert.equal(socket.opened, 1);
});

test("a disconnect while the token is read opens no socket, and a later connect opens one", async () => {
  let release: (token: string) => void = () => {};
  let calls = 0;
  const client = new ChatClient({
    token: () => {
      calls++;
      return calls === 1 ? new Promise<string>((r) => (release = r)) : Promise.resolve("t");
    },
  });
  const first = client.connect();
  await client.disconnect();
  release("t");
  await assert.rejects(first, { code: "connect_cancelled" });
  assert.equal(socket.opened, 0);
  // As StrictMode does: disconnect, then connect again while the first token is read.
  const again = new ChatClient({
    token: () => {
      calls++;
      return new Promise<string>((r) => setTimeout(() => r("t"), 5));
    },
  });
  const a = again.connect();
  await again.disconnect();
  const b = again.connect();
  await assert.rejects(a, { code: "connect_cancelled" });
  await assert.rejects(b);
  assert.equal(socket.opened, 1, "only the later connect() opened a socket");
  await again.disconnect();
});

test("a disconnect while the socket awaits welcome cancels connect with connect_cancelled", async () => {
  let socketOpened = () => {};
  const openedPromise = new Promise<void>((r) => (socketOpened = r));
  class HeldSocket {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    readyState = 0;
    constructor() {
      socketOpened();
    }
    send() {}
    close(code = 1000) {
      queueMicrotask(() => this.onclose?.({ code, reason: "" }));
    }
  }
  Object.assign(globalThis, { WebSocket: HeldSocket });
  const client = new ChatClient({ token: "t" });
  const pending = client.connect();
  await openedPromise;
  await client.disconnect();
  await assert.rejects(pending, { code: "connect_cancelled" });
});

test("constructing ChatClient with userId and store does not touch the store until connect()", async () => {
  const store = new MemoryStore();
  await store.saveOwner("alice");
  const bob = new ChatClient({ token: "t", userId: "bob", store });
  await Promise.resolve();
  assert.equal(await store.owner(), "alice");
  await assert.rejects(bob.connect());
  await bob.disconnect();
  await bob.storeOwned();
  assert.equal(await store.owner(), "bob");
});

test("a token function that fails on the first connect keeps the client trying", async () => {
  let calls = 0;
  const client = new ChatClient({
    token: async () => {
      calls++;
      if (calls === 1) throw new TypeError("offline");
      return "t";
    },
  });
  try {
    await assert.rejects(client.connect(), TypeError);
    assert.equal(socket.opened, 0, "no socket without a token");
    client.reconnectNow();
    await until(() => socket.opened === 1, "the reconnect loop read the token again and opened");
  } finally {
    await client.disconnect();
  }
});
