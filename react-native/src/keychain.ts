// The store key kept with react-native-keychain (#350): `encryption: { key:
// keychainKey(Keychain) }`. Typed by the calls it makes, so the package takes no dependency on
// react-native-keychain.

import { DEFAULT_KEY_NAME, storedKey } from "./store-key.ts";

/**
 * react-native-keychain's answer on Android when the saved value no longer decrypts. Android
 * backs up the library's saved values but not the Keystore key that encrypts them, so on a
 * phone restored from a backup the library makes a new Keystore key, and AES-GCM refuses the
 * old value with AEADBadTagException. That key is gone for good: retrying cannot read it.
 */
const KEY_LOST = /Authentication tag verification failed/;

/**
 * The part of react-native-keychain the helper calls. `Accessible` is the library's
 * `ACCESSIBLE` enum, read from `ACCESSIBLE` only: its `setGenericPassword` takes that enum,
 * not any string, so a plain `string` here would refuse `keychainKey(Keychain)`.
 */
export interface KeychainModule<Accessible extends string = string> {
  getGenericPassword(options: { service: string }): Promise<false | { password: string }>;
  setGenericPassword(
    username: string,
    password: string,
    options: { service: string; accessible: NoInfer<Accessible> },
  ): Promise<unknown>;
  ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: Accessible };
}

/**
 * A key getter for openSQLiteStore that makes a random 256-bit key on first use and keeps it
 * in the Keychain (iOS) or the Keystore-backed storage (Android) under `service`. The key
 * reads once the phone was unlocked after a restart, so a background push handler can open
 * the store, and stays on this device: a backup restored to another phone has no key, and the
 * store then opens as store_unreadable (see deleteSQLiteStore).
 */
export function keychainKey<Accessible extends string>(
  keychain: KeychainModule<Accessible>,
  { service = DEFAULT_KEY_NAME }: { service?: string } = {},
): () => Promise<string> {
  return storedKey({
    async read() {
      let saved: false | { password: string };
      try {
        saved = await keychain.getGenericPassword({ service });
      } catch (err) {
        // A key lost with a restore is no key: a new one is made, and the store then opens as
        // store_unreadable, as on iOS, where the key is not restored at all. Any other failure,
        // as a locked phone, rejects and leaves the file to read later.
        if (err instanceof Error && KEY_LOST.test(err.message)) return null;
        throw err;
      }
      return saved === false ? null : saved.password;
    },
    async save(key) {
      const saved = await keychain.setGenericPassword("pingspan", key, {
        service,
        accessible: keychain.ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      });
      if (saved === false) throw new Error("The Keychain did not save the store key.");
    },
  });
}
