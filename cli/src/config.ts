// The CLI's settings from the environment (SEC-1, TS-10). Every message is fixed text:
// none repeats a key (SEC-2).
import { z } from "zod";
import { CliError, EXIT } from "./errors.js";

const DEFAULT_API_URL = "https://api.pingspan.dev/v1";

/** A secret key, as PingSpan issues them. */
export const SecretKey = z.string().regex(/^sk_(test|live)_[A-Za-z0-9]+$/);

const Env = z.object({
  PINGSPAN_API_KEY: z
    .string()
    .optional()
    .transform((k) => k || undefined)
    .refine((k) => k === undefined || SecretKey.safeParse(k).success, {
      error: "PINGSPAN_API_KEY is not a secret key: it starts with sk_test_ or sk_live_.",
    }),
  PINGSPAN_API_URL: z
    .string()
    .optional()
    .transform((url) => url || DEFAULT_API_URL)
    .pipe(
      z
        .url({ error: "PINGSPAN_API_URL is not a URL.", abort: true })
        .refine((url) => sendsKeySafely(new URL(url)), {
          error:
            "PINGSPAN_API_URL must use https://, or http:// only for a local host (localhost, a loopback address or a name without dots), because every request carries your key.",
        }),
    ),
});

export interface Config {
  /** The key in PINGSPAN_API_KEY, which wins over a saved one. */
  envKey: string | undefined;
  apiUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success)
    throw new CliError(parsed.error.issues.map((i) => i.message).join(" "), {
      code: "invalid_config",
      exit: EXIT.usage,
    });
  return { envKey: parsed.data.PINGSPAN_API_KEY, apiUrl: parsed.data.PINGSPAN_API_URL };
}

/** Whether a key may travel to `url`: over TLS, or in the clear only on this machine or network. */
function sendsKeySafely(url: URL): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname;
  // An IPv6 hostname has no dots but may be anywhere: only [::1] is this machine.
  if (host.startsWith("[")) return host === "[::1]";
  return /^127(\.\d{1,3}){3}$/.test(host) || !host.includes(".");
}
