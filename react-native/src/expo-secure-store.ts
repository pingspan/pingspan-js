// The store key kept with expo-secure-store (#350): `encryption: { key:
// secureStoreKey(SecureStore) }`. Typed by the calls it makes, so the package takes no
// dependency on expo-secure-store.

import { DEFAULT_KEY_NAME, storedKey } from "./store-key.ts";

/** The part of expo-secure-store the helper calls. */
export interface SecureStoreModule {
  getItemAsync(key: string, options: { keychainAccessible: number }): Promise<string | null>;
  setItemAsync(key: string, value: string, options: { keychainAccessible: number }): Promise<void>;
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
}

/**
 * A key getter for openSQLiteStore that makes a random 256-bit key on first use and keeps it
 * with expo-secure-store under `name`. The key reads once the phone was unlocked after a
 * restart, so a background push handler can open the store, and stays on this device: a
 * backup restored to another phone has no key, and the store then opens as store_unreadable
 * (see deleteSQLiteStore). On Android, expo-secure-store answers null itself for a value whose
 * Keystore key was not restored, and its config plugin keeps its values out of backups.
 */
export function secureStoreKey(
  secureStore: SecureStoreModule,
  { name = DEFAULT_KEY_NAME }: { name?: string } = {},
): () => Promise<string> {
  const options = { keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
  return storedKey({
    read: () => secureStore.getItemAsync(name, options),
    save: (key) => secureStore.setItemAsync(name, key, options),
  });
}
