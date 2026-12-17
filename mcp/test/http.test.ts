// Unit tests for the hosted server's startup config and the tickets it shares
// with the Edge API. The e2e journey (examples/e2e/mcp-hosted.test.ts) runs the
// whole sign-in against the compose stack.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jwtVerify, SignJWT } from "jose";
import { ConfigError } from "../dist/config.js";
import { loadHttpConfig } from "../dist/http/config.js";
import { askedAccess } from "../dist/http/provider.js";
import { Tickets } from "../dist/http/tickets.js";

const SECRET = "unit-test-mcp-secret-0123456789abcdef";
const ENV = {
  MCP_URL: "https://mcp.pingspan.example/mcp",
  DASHBOARD_URL: "https://dashboard.pingspan.example",
  PINGSPAN_API_URL: "https://api.pingspan.example/v1",
  MCP_SECRET: SECRET,
  DATABASE_URL: "postgres://pingspan_mcp@db:5432/pingspan",
};

test("the issuer is the MCP URL's origin, and the defaults apply", () => {
  const config = loadHttpConfig(ENV);
  assert.equal(config.issuer, "https://mcp.pingspan.example");
  assert.equal(config.mcpUrl.href, ENV.MCP_URL);
  assert.equal(config.port, 3001);
  assert.equal(config.trustProxy, false);
  assert.equal(config.databasePoolSize, 10);
});

test("the database pool's size comes from DATABASE_POOL_SIZE, a whole number of at least 1", () => {
  assert.equal(loadHttpConfig({ ...ENV, DATABASE_POOL_SIZE: "3" }).databasePoolSize, 3);
  for (const size of ["0", "-1", "2.5", "many"])
    assert.throws(() => loadHttpConfig({ ...ENV, DATABASE_POOL_SIZE: size }), ConfigError, size);
});

test("the config refuses what would leak a token or a secret, and never echoes it", () => {
  const refused: Record<string, string>[] = [
    { MCP_URL: "http://mcp.pingspan.example/mcp" },
    { MCP_URL: "https://mcp.pingspan.example/" },
    { MCP_URL: "https://mcp.pingspan.example/mcp?x=1" },
    { DASHBOARD_URL: "http://dashboard.pingspan.example" },
    { PINGSPAN_API_URL: "http://api.pingspan.example/v1" },
    { MCP_SECRET: "too-short-secret" },
    { DATABASE_URL: "mysql://db" },
    { TRUST_PROXY: "yes" },
  ];
  for (const change of refused)
    assert.throws(
      () => loadHttpConfig({ ...ENV, ...change }),
      (err: unknown) => err instanceof ConfigError && !err.message.includes("too-short-secret"),
      JSON.stringify(change),
    );
  assert.equal(
    loadHttpConfig({ ...ENV, MCP_URL: "http://mcp:3001/mcp" }).issuer,
    "http://mcp:3001",
  );
});

const key = new TextEncoder().encode(SECRET);
const consent = (claims: Record<string, unknown>, audience = "pingspan-mcp-consent", ttl = 120) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("connection-1")
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(key);
};

test("a consent ticket names its connection only for the sign-in it finishes", async () => {
  const tickets = new Tickets(key);
  const claims = { interaction: "uid-1", access: "read_only" };
  assert.deepEqual(await tickets.consent(await consent(claims), "uid-1"), {
    connection: "connection-1",
    access: "read_only",
  });
  assert.equal(await tickets.consent(await consent(claims), "uid-2"), undefined);
  // A ticket without an access the server knows names no connection.
  assert.equal(await tickets.consent(await consent({ interaction: "uid-1" }), "uid-1"), undefined);
  assert.equal(
    await tickets.consent(await consent({ ...claims, access: "admin" }), "uid-1"),
    undefined,
  );
  // Another ticket's audience, or a lifetime longer than a consent ticket's, does not pass.
  const interaction = await consent(claims, "pingspan-mcp-interaction");
  assert.equal(await tickets.consent(interaction, "uid-1"), undefined);
  const forged = await new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("connection-1")
    .setAudience("pingspan-mcp-consent")
    .setIssuedAt()
    .setExpirationTime("2m")
    .sign(new TextEncoder().encode("another-secret-0123456789abcdefghij"));
  assert.equal(await tickets.consent(forged, "uid-1"), undefined);
  assert.equal(await tickets.consent("not a jwt", "uid-1"), undefined);
});

test("an interaction ticket names each access whose scope the agent asked for", async () => {
  assert.deepEqual(askedAccess("openid mcp_test offline_access mcp_test_read_only"), [
    "full",
    "read_only",
  ]);
  assert.deepEqual(askedAccess("mcp_test_read_only"), ["read_only"]);
  assert.deepEqual(askedAccess("openid offline_access"), []);
  const ticket = await new Tickets(key).interaction(
    "uid-1",
    { id: "client-1", name: "Agent", redirectUri: "http://127.0.0.1/callback" },
    askedAccess("mcp_test"),
    Math.floor(Date.now() / 1000) + 600,
  );
  const { payload } = await jwtVerify(ticket, key, { audience: "pingspan-mcp-interaction" });
  assert.deepEqual(payload.access, ["full"]);
});

test("a connection token is ac_ and a 5-minute JWT for the Edge API", async () => {
  const token = await new Tickets(key).connectionToken("connection-1");
  assert.match(token, /^ac_/);
  const [, body] = token.slice(3).split(".");
  const claims = JSON.parse(Buffer.from(body ?? "", "base64url").toString()) as Record<
    string,
    unknown
  >;
  assert.equal(claims.sub, "connection-1");
  assert.equal(claims.aud, "pingspan-edge-mcp");
  assert.equal(Number(claims.exp) - Number(claims.iat), 300);
});
