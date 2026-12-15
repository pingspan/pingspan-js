// The authorization server (ADR-0042): oidc-provider, configured for MCP clients. Public
// clients only, identified by a client ID metadata document or registered (RFC 7591), the
// authorization code flow with PKCE, and one resource, the canonical MCP URL (RFC 8707),
// whose scope, mcp_test or mcp_test_read_only, the access tokens carry. The person signs in and consents
// in the dashboard (the `/interaction` routes in `app.ts`); a grant names the agent connection the Edge API
// stored for it.
import { createPrivateKey, hkdfSync } from "node:crypto";
import Provider, { type Configuration, errors, type KoaContextWithOIDC } from "oidc-provider";
import type { Pool } from "pg";
import { PostgresAdapter, RecordKeys } from "./adapter.js";
import type { HttpConfig } from "./config.js";
import type { AskedAccess } from "./tickets.js";

/** Act as an mcp_test key of the connection's test environment, writes included. */
export const SCOPE = "mcp_test";
/** Make only the reads of an mcp_test key: the person chose read only (issue #441). */
export const READ_ONLY_SCOPE = "mcp_test_read_only";
/**
 * The resource's scopes. A client asks for both, as MCP clients ask for every scope the
 * resource metadata lists, and its tokens carry the one the person chose.
 */
export const SCOPES = [SCOPE, READ_ONLY_SCOPE] as const;

/** Each access whose scope the space-separated `scope` an agent requested names. */
export function askedAccess(scope: string): AskedAccess {
  const requested = new Set(scope.split(" "));
  return [
    ...(requested.has(SCOPE) ? (["full"] as const) : []),
    ...(requested.has(READ_ONLY_SCOPE) ? (["read_only"] as const) : []),
  ];
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
/** A connection lasts 30 days from consent, as the Edge API's AgentConnectionTTL. */
const GRANT_TTL_SECONDS = 30 * 24 * HOUR;
/** A sign-in in progress, and the browser session it leaves, last 10 minutes. */
const INTERACTION_TTL_SECONDS = 10 * MINUTE;

/** Where the authorization server's endpoints answer, beside /mcp on the same origin. */
const ROUTES = {
  authorization: "/oauth/authorize",
  token: "/oauth/token",
  registration: "/oauth/register",
  revocation: "/oauth/revoke",
  jwks: "/oauth/jwks",
} as const;

export function createProvider(config: HttpConfig, pool: Pool): Provider {
  const resource = config.mcpUrl.href;
  const keys = new RecordKeys(
    new Uint8Array(derive(config.secret, "pingspan-mcp record ids")),
    new Uint8Array(derive(config.secret, "pingspan-mcp record jti")),
  );
  const configuration: Configuration = {
    adapter: (model) => new PostgresAdapter(model, pool, keys),
    // The account is the agent connection the dashboard stored; its claims are its id.
    findAccount: (_ctx, sub) => ({ accountId: sub, claims: () => ({ sub }) }),
    clientAuthMethods: ["none"],
    clientDefaults: {
      // MCP clients run on the person's computer and listen on a loopback port they pick
      // at sign-in: as native clients, any port of a registered loopback redirect is
      // allowed (RFC 8252 §7.3), as Claude Code needs.
      application_type: "native",
      grant_types: ["authorization_code", "refresh_token"],
      id_token_signed_response_alg: "Ed25519",
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    enabledJWA: { idTokenSigningAlgValues: ["Ed25519"] },
    responseTypes: ["code"],
    // The resource's scopes are also scopes the server knows outside the resource,
    // because MCP clients register with the scopes the resource metadata lists, and
    // registration accepts only these.
    scopes: ["openid", "offline_access", ...SCOPES],
    pkce: { required: () => true },
    cookies: { keys: [Buffer.from(derive(config.secret, "pingspan-mcp cookies"))] },
    jwks: { keys: [signingKey(config.secret)] },
    features: {
      devInteractions: { enabled: false },
      // Sender-constrained tokens need proof the resource server would check; MCP's
      // authorization specification uses bearer tokens.
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      // A registered client needs no access token of its own: it is never read or changed
      // after registering.
      registration: { enabled: true, issueRegistrationAccessToken: false },
      revocation: { enabled: true },
      clientIdMetadataDocument: { enabled: true, ack: "draft-03" },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return {
            scope: SCOPES.join(" "),
            audience: resource,
            accessTokenTTL: HOUR,
            accessTokenFormat: "opaque",
          };
        },
      },
    },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    routes: ROUTES,
    // Tokens outlive the 10-minute browser session: they end with the grant.
    expiresWithSession: () => false,
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed("refresh_token"),
    ttl: {
      AccessToken: HOUR,
      AuthorizationCode: MINUTE,
      IdToken: HOUR,
      Grant: GRANT_TTL_SECONDS,
      Interaction: INTERACTION_TTL_SECONDS,
      Session: INTERACTION_TTL_SECONDS,
      RefreshToken: (ctx) => grantRemaining(ctx),
    },
    // Errors answer as JSON, never a page that would echo the request.
    renderError: (ctx, out) => {
      ctx.type = "json";
      ctx.body = out;
    },
  };
  const provider = new Provider(config.issuer, configuration);
  provider.proxy = config.trustProxy;
  return provider;
}

/** The seconds the grant behind a refresh token has left, so the token ends with it. */
function grantRemaining(ctx: KoaContextWithOIDC): number {
  const exp = ctx.oidc.entities.Grant?.exp;
  if (exp === undefined) return GRANT_TTL_SECONDS;
  return Math.max(1, exp - Math.floor(Date.now() / 1000));
}

/** 32 bytes for one use, derived from MCP_SECRET (HKDF-SHA256), so no key is stored. */
function derive(secret: Uint8Array, label: string): ArrayBuffer {
  return hkdfSync("sha256", secret, new Uint8Array(), label, 32);
}

// PKCS #8 header of an Ed25519 private key, before its 32-byte seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The ID token signing key: Ed25519, from a seed derived from MCP_SECRET. */
function signingKey(secret: Uint8Array) {
  const seed = Buffer.from(derive(secret, "pingspan-mcp id token key"));
  const key = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return key.export({ format: "jwk" });
}
