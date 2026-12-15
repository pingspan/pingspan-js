// A client takes a promise of its store, so a framework can create it before the store
// opens (a first render), and names the store's install id to the socket and to
// registerDevice when given no deviceId.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import type { ChatStore } from "../dist/esm/store.js";
import { MemoryStore } from "../dist/esm/store.js";

class InstallStore extends MemoryStore {
  reads = 0;
  readonly id: string;
  constructor(id: string) {
    super();
    this.id = id;
  }
  async deviceId(): Promise<string> {
    this.reads++;
    return this.id;
  }
}

test("a client waits for a promised store and reads its device id once", async () => {
  const store = new InstallStore("install-1");
  let open: (s: ChatStore) => void = () => {};
  const opening = new Promise<ChatStore>((r) => (open = r));
  const client = new ChatClient({ token: "t", userId: "me", store: opening });
  const id = client.deviceId();
  open(store);
  assert.equal(await id, "install-1");
  assert.equal(await client.deviceId(), "install-1");
  assert.equal(store.reads, 1);
  // Store calls reach the opened store, the owner check among them.
  await client.conversation("c1").stored();
  assert.equal(await store.owner(), "me");
});

test("the deviceId option wins over the store's", async () => {
  const store = new InstallStore("install-1");
  const client = new ChatClient({ token: "t", store, deviceId: "option-id" });
  assert.equal(await client.deviceId(), "option-id");
  assert.equal(store.reads, 0);
});

test("a store without a device id gives none", async () => {
  const client = new ChatClient({ token: "t", store: Promise.resolve(new MemoryStore()) });
  assert.equal(await client.deviceId(), undefined);
});

test("clients given the same promise share one store, so the newer takes it over", async () => {
  const opening = Promise.resolve<ChatStore>(new MemoryStore());
  const a = new ChatClient({ token: "t", userId: "a", store: opening });
  const b = new ChatClient({ token: "t", userId: "b", store: opening });
  assert.equal(a.store, b.store);
});

test("a store that fails to open reports store.error and gives no device id", async () => {
  const failure = new Error("no key");
  const client = new ChatClient({ token: "t", store: Promise.reject(failure) });
  const errors: unknown[] = [];
  client.on("store.error", (e) => errors.push(e));
  assert.equal(await client.deviceId(), undefined);
  assert.deepEqual(errors, [failure]);
});

test("a device id read that failed is read again on the next call", async () => {
  const store = new InstallStore("install-1");
  let fail = true;
  store.deviceId = async () => {
    store.reads++;
    if (fail) throw new Error("busy");
    return store.id;
  };
  const client = new ChatClient({ token: "t", store });
  const errors: unknown[] = [];
  client.on("store.error", (e) => errors.push(e));
  assert.equal(await client.deviceId(), undefined);
  fail = false;
  assert.equal(await client.deviceId(), "install-1");
  assert.equal(await client.deviceId(), "install-1");
  assert.equal(store.reads, 2);
  assert.equal(errors.length, 1);
});

test("a store's device id of the wrong form is refused", async () => {
  const client = new ChatClient({ token: "t", store: new InstallStore("../x") });
  const errors: unknown[] = [];
  client.on("store.error", (e) => errors.push(e));
  assert.equal(await client.deviceId(), undefined);
  assert.equal(errors.length, 1);
});

test("a client given the store a promise opened shares that promise's store", async () => {
  const opened = new MemoryStore();
  const opening = Promise.resolve<ChatStore>(opened);
  const a = new ChatClient({ token: "t", userId: "a", store: opening });
  await opening;
  const b = new ChatClient({ token: "t", userId: "b", store: opened });
  assert.equal(a.store, b.store);
});

test("a client given a store, then one given a promise of it, hands the store over", async () => {
  const opened = new MemoryStore();
  const a = new ChatClient({ token: "t", userId: "a", store: opened });
  assert.equal(await a.storeOwned(), true);
  const b = new ChatClient({ token: "t", userId: "b", store: Promise.resolve<ChatStore>(opened) });
  assert.equal(await b.storeOwned(), true);
  // The older client was released: it reads and writes the store no more.
  assert.equal(await a.storeOwned(), false);
  assert.equal(await opened.owner(), "b");
});

test("a promised client that a newer one given the store overtook while it opened yields", async () => {
  const opened = new MemoryStore();
  let open: (s: ChatStore) => void = () => {};
  const a = new ChatClient({
    token: "t",
    userId: "a",
    store: new Promise<ChatStore>((r) => (open = r)),
  });
  const aOwned = a.storeOwned();
  const b = new ChatClient({ token: "t", userId: "b", store: opened });
  assert.equal(await b.storeOwned(), true);
  open(opened);
  assert.equal(await aOwned, false);
  assert.equal(await opened.owner(), "b");
});

test("a client that starts using a promised store while an older one signs out still owns it", async () => {
  const opened = new MemoryStore();
  let open: (s: ChatStore) => void = () => {};
  const store = new Promise<ChatStore>((r) => (open = r));
  const a = new ChatClient({ token: "t", userId: "a", store });
  const aOut = a.signOut();
  // The sign-out waits for the store to open before it takes it over to clear it.
  await new Promise<void>((r) => setImmediate(r));
  const b = new ChatClient({ token: "t", userId: "b", store });
  const bOwned = b.storeOwned();
  open(opened);
  await aOut;
  assert.equal(await bOwned, true);
  assert.equal(await opened.owner(), "b");
});
