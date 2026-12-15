// What this computer keeps, in the system keychain: macOS Keychain, Windows Credential
// Manager or the Secret Service on Linux (ADR-0051). Never in a file. One credential at a
// time: a key saved with `login --with-key`, or a browser sign-in (ADR-0052) with the app
// commands use; and, between `login --json` and `login --wait`, the sign-in that waits.
import { AsyncEntry } from "@napi-rs/keyring";
import { z } from "zod";
import { SecretKey } from "./config.js";
import { CliError } from "./errors.js";

/** Where the secrets live; tests replace it. */
export interface Vault {
  /** Its name, as people know it. */
  readonly name: string;
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  /** False when there was nothing to remove. */
  delete(account: string): Promise<boolean>;
}

const SERVICE = "pingspan-cli";

const keychainName = (platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin"
    ? "macOS Keychain"
    : platform === "win32"
      ? "Windows Credential Manager"
      : "the Secret Service keyring";

/** The system keychain. */
export function keychain(): Vault {
  const name = keychainName();
  const unavailable = (cause: unknown) =>
    new CliError(`Couldn't use ${name} on this computer (${String(cause)}).`, {
      code: "keychain_unavailable",
      fix: "Set PINGSPAN_API_KEY instead, from your secret store.",
    });
  const guarded =
    <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      try {
        return await f(...a);
      } catch (cause) {
        throw unavailable(cause);
      }
    };
  return {
    name,
    get: guarded((account: string) => new AsyncEntry(SERVICE, account).getPassword()),
    set: guarded((account: string, value: string) =>
      new AsyncEntry(SERVICE, account).setPassword(value),
    ),
    delete: guarded((account: string) => new AsyncEntry(SERVICE, account).deleteCredential()),
  };
}

const KEY = "api-key";
const SIGN_IN = "sign-in";
const WAITING = "waiting-sign-in";

/** The saved key, or null when none is saved. */
export async function readSavedKey(vault: Vault): Promise<string | null> {
  const saved = await vault.get(KEY);
  // Another program may have written the entry: check it like PINGSPAN_API_KEY (TS-10).
  if (saved !== null && !SecretKey.safeParse(saved).success)
    throw new CliError(`The key saved in ${vault.name} is not a secret key.`, {
      code: "invalid_saved_key",
      fix: "pbpaste | pingspan login --with-key",
    });
  return saved;
}

/** Keeps a key, in place of a browser sign-in. */
export async function saveKey(vault: Vault, key: string): Promise<void> {
  await vault.set(KEY, key);
  await vault.delete(SIGN_IN);
}

/**
 * A browser sign-in: its session token, for the API it came from (a token never goes to
 * another), who signed in, and the app commands use (`pingspan switch`).
 */
const SignIn = z.object({
  version: z.literal(1),
  api_url: z.string(),
  token: z.string().startsWith("cs_"),
  email: z.string(),
  computer: z.string(),
  live_allowed: z.boolean(),
  expires_at: z.string(),
  app_id: z.string().nullable(),
});
export type SignIn = z.infer<typeof SignIn>;

const parsed = <T>(schema: z.ZodType<T>, stored: string | null, vault: Vault): T | null => {
  if (stored === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(stored);
  } catch {
    json = undefined;
  }
  const result = schema.safeParse(json);
  if (!result.success)
    throw new CliError(`The sign-in saved in ${vault.name} can't be read.`, {
      code: "invalid_saved_sign_in",
      fix: "pingspan logout, then pingspan login",
    });
  return result.data;
};

export async function readSignIn(vault: Vault): Promise<SignIn | null> {
  return parsed(SignIn, await vault.get(SIGN_IN), vault);
}

/** Keeps a browser sign-in, in place of a saved key. */
export async function saveSignIn(vault: Vault, signIn: SignIn): Promise<void> {
  await vault.set(SIGN_IN, JSON.stringify(signIn));
  await vault.delete(KEY);
}

/**
 * The sign-in `login --json` started, which `login --wait` finishes: its device code is a
 * secret, so it waits in the keychain too, until it is used or expires.
 */
const Waiting = z.object({
  version: z.literal(1),
  api_url: z.string(),
  device_code: z.string(),
  expires_at: z.number(),
  interval: z.number(),
});
export type Waiting = z.infer<typeof Waiting>;

export async function readWaiting(vault: Vault): Promise<Waiting | null> {
  return parsed(Waiting, await vault.get(WAITING), vault);
}

export async function saveWaiting(vault: Vault, waiting: Waiting): Promise<void> {
  await vault.set(WAITING, JSON.stringify(waiting));
}

export async function forgetWaiting(vault: Vault): Promise<void> {
  await vault.delete(WAITING);
}

/** Removes everything saved; what there was. */
export async function forgetAll(
  vault: Vault,
): Promise<{ key: boolean; signIn: SignIn | null; unreadable: boolean }> {
  // A sign-in that can't be read is removed all the same; it just can't be signed out.
  const signIn = await readSignIn(vault).catch(() => null);
  const key = await vault.delete(KEY);
  const hadSignIn = await vault.delete(SIGN_IN);
  await vault.delete(WAITING);
  return { key, signIn, unreadable: hadSignIn && signIn === null };
}
