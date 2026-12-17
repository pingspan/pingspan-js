// Unit tests for the authorization server's storage: no token, code,
// session or interaction id is stored as it is, and the library still finds each record by
// the value it presents. A small in-memory pool stands in for Postgres; the e2e journey
// (examples/e2e/mcp-hosted.test.ts) runs the whole sign-in against the real table.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { PostgresAdapter, RecordKeys } from "../dist/http/adapter.js";

type Row = {
  model: string;
  id: string;
  payload: Record<string, unknown>;
  uid: string | null;
  consumed: string | null;
};

/** A pool that answers the adapter's statements from a list of rows. */
function memoryPool(rows: Row[]): Pool {
  const query = async (text: string, params: unknown[]) => {
    const [model, value] = params as [string, string];
    if (text.startsWith("INSERT")) {
      const [, id, payload, , uid] = params as [
        string,
        string,
        Row["payload"],
        unknown,
        string | null,
      ];
      const at = rows.findIndex((r) => r.model === model && r.id === id);
      const row = { model, id, payload: structuredClone(payload), uid, consumed: null };
      if (at === -1) rows.push(row);
      else rows[at] = row;
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("SET consumed_at")) {
      const row = rows.find((r) => r.model === model && r.id === value && r.consumed === null);
      if (row !== undefined) row.consumed = "1700000000";
      return { rows: [], rowCount: row === undefined ? 0 : 1 };
    }
    if (text.startsWith("DELETE")) {
      const at = rows.findIndex((r) => r.model === model && r.id === value);
      if (at !== -1) rows.splice(at, 1);
      return { rows: [], rowCount: at === -1 ? 0 : 1 };
    }
    const byUid = text.includes("uid = $2");
    const found = rows.filter((r) => r.model === model && (byUid ? r.uid : r.id) === value);
    return {
      rows: found.map((r) => ({
        id: r.id,
        payload: structuredClone(r.payload),
        consumed: r.consumed,
      })),
      rowCount: found.length,
    };
  };
  return { query } as never;
}

const keys = () => new RecordKeys(randomBytes(32), randomBytes(32));

test("a refresh token is stored under its keyed hash, with its jti sealed", async () => {
  const rows: Row[] = [];
  const adapter = new PostgresAdapter("RefreshToken", memoryPool(rows), keys());
  const token = "refresh-token-value-0123456789abcdefghijklmnop";
  await adapter.upsert(token, { jti: token, kind: "RefreshToken", grantId: "g1" }, 60);

  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes(token), false);

  const found = await adapter.find(token);
  assert.equal(found?.jti, token);
  assert.equal(found?.grantId, "g1");
  assert.equal(await adapter.find("another-token"), undefined);
});

test("a code is consumed and destroyed by the value presented", async () => {
  const rows: Row[] = [];
  const adapter = new PostgresAdapter("AuthorizationCode", memoryPool(rows), keys());
  const code = "authorization-code-value-0123456789";
  await adapter.upsert(code, { jti: code, kind: "AuthorizationCode" }, 60);

  await adapter.consume(code);
  assert.equal((await adapter.find(code))?.consumed, 1700000000);
  await assert.rejects(adapter.consume(code), { name: "InvalidGrant" });

  await adapter.destroy(code);
  assert.equal(rows.length, 0);
});

test("a session found by its uid gets its cookie id back", async () => {
  const rows: Row[] = [];
  const adapter = new PostgresAdapter("Session", memoryPool(rows), keys());
  const cookieId = "session-cookie-id-0123456789abcdef";
  await adapter.upsert(cookieId, { jti: cookieId, kind: "Session", uid: "u1" }, 60);

  assert.equal(JSON.stringify(rows).includes(cookieId), false);
  assert.equal((await adapter.findByUid("u1"))?.jti, cookieId);
});

test("an interaction's resume URL and session cookie id are sealed too", async () => {
  const rows: Row[] = [];
  const adapter = new PostgresAdapter("Interaction", memoryPool(rows), keys());
  const uid = "interaction-uid-0123456789abcdef";
  const cookie = "session-cookie-id-0123456789abcdef";
  const returnTo = `https://mcp.pingspan.example/oauth/authorize/${uid}`;
  await adapter.upsert(
    uid,
    { jti: uid, kind: "Interaction", returnTo, session: { accountId: "a1", uid: "u1", cookie } },
    60,
  );

  const stored = JSON.stringify(rows);
  assert.equal(stored.includes(uid), false);
  assert.equal(stored.includes(cookie), false);

  const found = await adapter.find(uid);
  assert.equal(found?.returnTo, returnTo);
  assert.deepEqual(found?.session, { accountId: "a1", uid: "u1", cookie });
});

test("a record moved to another id does not open, and is not found", async () => {
  const rows: Row[] = [];
  const recordKeys = keys();
  const tokens = new PostgresAdapter("AccessToken", memoryPool(rows), recordKeys);
  await tokens.upsert("token-a", { jti: "token-a", kind: "AccessToken" }, 60);
  await tokens.upsert("token-b", { jti: "token-b", kind: "AccessToken" }, 60);
  const [a, b] = rows as [Row, Row];
  [a.payload, b.payload] = [b.payload, a.payload];

  assert.equal(await tokens.find("token-a"), undefined);
});

test("a session stored with its plain cookie id, before ids were hidden, is not found", async () => {
  const rows: Row[] = [
    {
      model: "Session",
      id: "plain-id",
      payload: { jti: "plain-id", uid: "u1" },
      uid: "u1",
      consumed: null,
    },
  ];
  const sessions = new PostgresAdapter("Session", memoryPool(rows), keys());
  assert.equal(await sessions.findByUid("u1"), undefined);
});

test("clients and grants keep their ids, which grant nothing alone", async () => {
  const rows: Row[] = [];
  const recordKeys = keys();
  await new PostgresAdapter("Client", memoryPool(rows), recordKeys).upsert(
    "client-1",
    { client_id: "client-1" },
    undefined,
  );
  await new PostgresAdapter("Grant", memoryPool(rows), recordKeys).upsert(
    "grant-1",
    { jti: "grant-1", kind: "Grant" },
    60,
  );
  assert.deepEqual(
    rows.map((r) => [r.model, r.id, r.payload.jti]),
    [
      ["Client", "client-1", undefined],
      ["Grant", "grant-1", "grant-1"],
    ],
  );
});

test("record keys must be 32 bytes", () => {
  assert.throws(() => new RecordKeys(randomBytes(16), randomBytes(32)), TypeError);
});
