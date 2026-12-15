// Startup configuration from the environment (SEC-1), validated with zod. The MCP server
// runs against the test environment only until key scopes exist (ADR-0004), so a live key
// is refused here. Every message is fixed text: none repeats the key (SEC-2).
import { z } from "zod";
import { DEFAULT_DOCS_URL } from "./docs.js";

export interface Config {
  apiKey: string;
  apiUrl: string;
  docsUrl: string;
}

const DEFAULT_API_URL = "http://localhost:8080/v1";

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** PINGSPAN_API_URL: where the SDK sends requests, each carrying a key or token. */
export const ApiUrl = z
  .string()
  .optional()
  .transform((url) => url || DEFAULT_API_URL)
  .pipe(
    z
      .url({ error: "PINGSPAN_API_URL is not a URL.", abort: true })
      .refine((url) => sendsKeySafely(new URL(url)), {
        error:
          "PINGSPAN_API_URL must use https://, or http:// only for a local host (localhost, a loopback address or a name without dots, such as a compose service), because every request carries the key.",
      }),
  );

/** PINGSPAN_DOCS_URL: the published docs, which docs_search and docs_read read. */
export const DocsUrl = z
  .string()
  .optional()
  .transform((url) => url || DEFAULT_DOCS_URL)
  .pipe(
    z.url({ error: "PINGSPAN_DOCS_URL is not a URL.", abort: true }).refine(
      (url) => {
        const parsed = new URL(url);
        return sendsKeySafely(parsed) && parsed.search === "" && parsed.hash === "";
      },
      {
        error:
          "PINGSPAN_DOCS_URL must use https://, or http:// only for a local host, with no query or fragment.",
      },
    ),
  );

const EnvSchema = z
  .object({
    PINGSPAN_API_KEY: z
      .string({ error: "PINGSPAN_API_KEY is not set. Set it to a secret test key (sk_test_...)." })
      .startsWith("sk_test_", {
        error:
          "PINGSPAN_API_KEY must be a secret test key (sk_test_...). The MCP server never uses live keys.",
      }),
    PINGSPAN_API_URL: ApiUrl,
    PINGSPAN_DOCS_URL: DocsUrl,
  })
  .transform(
    (env): Config => ({
      apiKey: env.PINGSPAN_API_KEY,
      apiUrl: env.PINGSPAN_API_URL,
      docsUrl: env.PINGSPAN_DOCS_URL,
    }),
  );

/** Reads the config, or throws a ConfigError listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((i) => i.message).join(" "));
  return parsed.data;
}

/** Whether the key may travel to `url`: over TLS, or in the clear only on this machine or network. */
export function sendsKeySafely(url: URL): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname;
  return host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host) || !host.includes(".");
}
