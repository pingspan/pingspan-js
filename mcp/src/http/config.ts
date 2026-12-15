// The hosted server's startup configuration from the environment (SEC-1, ADR-0042),
// validated with zod. Every message is fixed text: none repeats a secret (SEC-2).
import { z } from "zod";
import { ApiUrl, ConfigError, DocsUrl, sendsKeySafely } from "../config.js";

export interface HttpConfig {
  /** The canonical MCP URL: the resource every access token is issued for. */
  mcpUrl: URL;
  /** The authorization server's issuer: the MCP URL's origin. */
  issuer: string;
  dashboardUrl: URL;
  apiUrl: string;
  docsUrl: string;
  /**
   * Shared with the docs Worker (its secret MCP_SEARCH_KEY): every agent here searches from
   * this server's address, so the Worker gives searches carrying it a limit of their own.
   * Unset, searches share one address's limit.
   */
  docsSearchKey: string | undefined;
  /** Shared with the Edge API; signs the tickets and connection tokens. */
  secret: Uint8Array;
  databaseUrl: string;
  /** The most connections the server holds to Postgres; sized per environment so every
   * host fits the server's connection limit (infra database_pools). */
  databasePoolSize: number;
  port: number;
  /** Whether a proxy in front sets X-Forwarded-Proto and X-Forwarded-For. */
  trustProxy: boolean;
}

// The Edge API refuses a shorter MCP_SECRET too (app.MinPepperSize).
const MIN_SECRET_BYTES = 32;

/** A URL that is https, or http on a local host (`sendsKeySafely`), with no query or fragment. */
const ServiceUrl = (name: string) =>
  z
    .url({ error: `${name} is not a URL.`, abort: true })
    .transform((url) => new URL(url))
    .refine((url) => sendsKeySafely(url) && url.search === "" && url.hash === "", {
      error: `${name} must use https://, or http:// only for a local host, with no query or fragment.`,
    });

const EnvSchema = z
  .object({
    MCP_URL: ServiceUrl("MCP_URL").refine((url) => url.pathname !== "/", {
      error: "MCP_URL must name the MCP endpoint's path, such as https://mcp.pingspan.dev/mcp.",
    }),
    DASHBOARD_URL: ServiceUrl("DASHBOARD_URL"),
    PINGSPAN_API_URL: ApiUrl,
    PINGSPAN_DOCS_URL: DocsUrl,
    DOCS_SEARCH_KEY: z
      .string()
      .optional()
      .refine((key) => !key || Buffer.byteLength(key) >= MIN_SECRET_BYTES, {
        error: `DOCS_SEARCH_KEY must be at least ${MIN_SECRET_BYTES} bytes.`,
      }),
    MCP_SECRET: z
      .string({ error: "MCP_SECRET is not set." })
      .refine((secret) => Buffer.byteLength(secret) >= MIN_SECRET_BYTES, {
        error: `MCP_SECRET must be at least ${MIN_SECRET_BYTES} bytes.`,
      }),
    DATABASE_URL: z.string({ error: "DATABASE_URL is not set." }).regex(/^postgres(ql)?:\/\//, {
      error: "DATABASE_URL must be a postgres:// or postgresql:// URL.",
    }),
    DATABASE_POOL_SIZE: z.coerce
      .number({ error: "DATABASE_POOL_SIZE must be a whole number of connections." })
      .int({ error: "DATABASE_POOL_SIZE must be a whole number of connections." })
      .min(1, { error: "DATABASE_POOL_SIZE must be at least 1." })
      .default(10),
    PORT: z.coerce
      .number({ error: "PORT must be a port number." })
      .int()
      .min(1)
      .max(65535)
      .default(3001),
    TRUST_PROXY: z
      .enum(["true", "false"], { error: "TRUST_PROXY must be true or false." })
      .default("false"),
  })
  .transform(
    (env): HttpConfig => ({
      mcpUrl: env.MCP_URL,
      issuer: env.MCP_URL.origin,
      dashboardUrl: env.DASHBOARD_URL,
      apiUrl: env.PINGSPAN_API_URL,
      docsUrl: env.PINGSPAN_DOCS_URL,
      docsSearchKey: env.DOCS_SEARCH_KEY || undefined,
      secret: new TextEncoder().encode(env.MCP_SECRET),
      databaseUrl: env.DATABASE_URL,
      databasePoolSize: env.DATABASE_POOL_SIZE,
      port: env.PORT,
      trustProxy: env.TRUST_PROXY === "true",
    }),
  );

/** Reads the config, or throws a ConfigError listing every problem. */
export function loadHttpConfig(env: NodeJS.ProcessEnv): HttpConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((i) => i.message).join(" "));
  return parsed.data;
}
