// The store's encryption key, made once per install and kept in the phone's secure storage
// (ADR-0030, #350). The adapters in keychain.ts and expo-secure-store.ts pass in how their
// library reads and saves it, so the package takes no dependency on either.

import { open } from "@op-engineering/op-sqlite";

/** Where the key is kept unless the app names another place. */
export const DEFAULT_KEY_NAME = "pingspan-store-key";

/** A raw SQLCipher key: 32 bytes as 64 hex digits, written x'…' so SQLCipher skips PBKDF2. */
const RAW_KEY = /^x'[0-9a-f]{64}'$/;

/**
 * 32 random bytes as a raw SQLCipher key. React Native has no Web Crypto unless the app adds
 * it (ADR-0030), so the bytes come from SQLite's randomblob(), which the phone's own random
 * source seeds, on a database held in memory.
 */
export async function randomKey(): Promise<string> {
  const db = open({ name: "pingspan-key", location: ":memory:" });
  try {
    let hex: unknown;
    await db.transaction(async (tx) => {
      const { rows } = await tx.execute("SELECT lower(hex(randomblob(32))) AS k");
      hex = rows[0]?.k;
    });
    if (typeof hex !== "string" || hex.length !== 64) throw new Error("No random key was made.");
    return `x'${hex}'`;
  } finally {
    db.close();
  }
}

/** How an adapter reads and saves the key in its library. */
export interface KeyStorage {
  /** The key saved before, or null when there is none. */
  read(): Promise<string | null>;
  save(key: string): Promise<void>;
}

/**
 * A key getter for openSQLiteStore's `encryption: { key }`: the key saved before, or a new
 * one made and saved on the first call. Calls made at once of this getter share the first
 * one's answer, so two opens on the first start cannot save two keys; two getters over the
 * same storage do not share theirs, so an app makes one getter and passes it to every open
 * (as a push handler's and the app's). A failed read rejects, and the store
 * refuses to open as key_unavailable without touching its file: a locked Keychain must not
 * cost a key that reads later. A saved value that is not a key this getter made is refused
 * too, rather than replaced, since the file may be encrypted with it.
 */
export function storedKey(storage: KeyStorage): () => Promise<string> {
  let pending: Promise<string> | null = null;
  return () => {
    pending ??= (async () => {
      const saved = await storage.read();
      if (saved !== null) {
        if (!RAW_KEY.test(saved)) throw new Error("The saved store key is not a raw 256-bit key.");
        return saved;
      }
      const key = await randomKey();
      await storage.save(key);
      return key;
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}
