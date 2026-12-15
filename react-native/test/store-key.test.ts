// Tests of the store key helpers (#350): the random raw key, made once and kept through the
// adapters' libraries, here stand-ins typed as the adapters call them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { secureStoreKey } from "../src/expo-secure-store.ts";
import { keychainKey } from "../src/keychain.ts";
import { randomKey, storedKey } from "../src/store-key.ts";

const RAW = /^x'[0-9a-f]{64}'$/;

test("randomKey makes a raw 256-bit key, a new one each time", async () => {
  const keys = await Promise.all(Array.from({ length: 20 }, () => randomKey()));
  for (const key of keys) assert.match(key, RAW);
  assert.equal(new Set(keys).size, keys.length);
});

/** A storage that counts its saves. */
function memory(initial: string | null = null) {
  let value = initial;
  const saves: string[] = [];
  return {
    saves,
    read: async () => value,
    save: async (key: string) => {
      saves.push(key);
      value = key;
    },
  };
}

test("a key is made and saved on the first call, then read back", async () => {
  const storage = memory();
  const key = storedKey(storage);
  const first = await key();
  assert.match(first, RAW);
  assert.equal(await key(), first);
  assert.equal(await storedKey(storage)(), first);
  assert.deepEqual(storage.saves, [first]);
});

test("calls made at once on the first start save one key", async () => {
  const storage = memory();
  const key = storedKey(storage);
  const keys = await Promise.all([key(), key(), key()]);
  assert.equal(new Set(keys).size, 1);
  assert.equal(storage.saves.length, 1);
});

test("a read that fails rejects and saves nothing, and the next call reads again", async () => {
  const storage = memory("x'" + "a".repeat(64) + "'");
  let locked = true;
  const key = storedKey({
    read: async () => {
      if (locked) throw new Error("The Keychain is locked.");
      return storage.read();
    },
    save: storage.save,
  });
  await assert.rejects(key(), /locked/);
  assert.deepEqual(storage.saves, []);
  locked = false;
  assert.equal(await key(), "x'" + "a".repeat(64) + "'");
});

test("a saved value that is not a raw key is refused, not replaced", async () => {
  const storage = memory("a passphrase");
  await assert.rejects(storedKey(storage)(), /not a raw 256-bit key/);
  assert.deepEqual(storage.saves, []);
});

test("keychainKey keeps the key this device only, under its service", async () => {
  const saved = new Map<string, string>();
  const calls: unknown[] = [];
  const keychain = {
    ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "AccessibleAfterFirstUnlockThisDeviceOnly" },
    getGenericPassword: async ({ service }: { service: string }) => {
      const password = saved.get(service);
      return password === undefined ? (false as const) : { password };
    },
    setGenericPassword: async (
      username: string,
      password: string,
      options: { service: string; accessible: string },
    ) => {
      calls.push([username, options]);
      saved.set(options.service, password);
      return { service: options.service };
    },
  };
  const key = await keychainKey(keychain, { service: "chat" })();
  assert.match(key, RAW);
  assert.equal(await keychainKey(keychain, { service: "chat" })(), key);
  assert.deepEqual(calls, [
    ["pingspan", { service: "chat", accessible: "AccessibleAfterFirstUnlockThisDeviceOnly" }],
  ]);
  assert.notEqual(await keychainKey(keychain)(), key);
});

test("keychainKey makes a new key when Android lost the old one with a restore, and only then", async () => {
  let saved: string | null = null;
  let failure: Error | null = new Error(
    "Decryption failed: Authentication tag verification failed. This usually indicates that the encrypted data was modified, corrupted, or is being decrypted with the wrong key.",
  );
  const keychain = {
    ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "a" },
    getGenericPassword: async () => {
      if (failure) throw failure;
      return saved === null ? (false as const) : { password: saved };
    },
    setGenericPassword: async (_user: string, password: string) => {
      saved = password;
      failure = null;
      return true;
    },
  };
  const key = await keychainKey(keychain)();
  assert.match(key, RAW);
  assert.equal(saved, key);

  failure = new Error("User not authenticated");
  const before = saved;
  await assert.rejects(keychainKey(keychain)(), /not authenticated/);
  assert.equal(saved, before);
});

test("keychainKey refuses a save the Keychain answered false to", async () => {
  const keychain = {
    ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "a" },
    getGenericPassword: async () => false as const,
    setGenericPassword: async () => false as const,
  };
  await assert.rejects(keychainKey(keychain)(), /did not save/);
});

test("secureStoreKey keeps the key this device only, under its name", async () => {
  const saved = new Map<string, string>();
  const options: unknown[] = [];
  const secureStore = {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 7,
    getItemAsync: async (name: string, o: { keychainAccessible: number }) => {
      options.push(o);
      return saved.get(name) ?? null;
    },
    setItemAsync: async (name: string, value: string, o: { keychainAccessible: number }) => {
      options.push(o);
      saved.set(name, value);
    },
  };
  const key = await secureStoreKey(secureStore)();
  assert.match(key, RAW);
  assert.deepEqual([...saved.keys()], ["pingspan-store-key"]);
  assert.equal(await secureStoreKey(secureStore)(), key);
  for (const o of options) assert.deepEqual(o, { keychainAccessible: 7 });
});
