// The conversation handle's live delivery and gap repair (B-12): pushes in any
// order come out once each, in seq order, and changes missed between pushes are read from
// the change feed.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  install,
  newClient,
  resetWorld,
  storeMessage,
  until,
  wait,
  world,
} from "./stand-in-world.ts";

let restore = () => {};
/** The after_version of each change feed read. */
let feedReads: number[] = [];
beforeEach(() => {
  resetWorld();
  restore = install();
  // The change feed: each message's latest change after a version, oldest first.
  world.route = (method, url) => {
    if (method !== "GET" || url.pathname !== "/v1/conversations/c_1/events") return undefined;
    feedReads.push(Number(url.searchParams.get("after_version")));
    const after = Number(url.searchParams.get("after_version"));
    const data = [...world.messages.values()]
      .filter((m) => Number(m.version) > after)
      .sort((a, b) => Number(a.version) - Number(b.version))
      .map((m) => ({
        version: m.version,
        kind: m.deleted_at
          ? "message.deleted"
          : m.edited_at
            ? "message.updated"
            : "message.created",
        data: m,
        created_at: "2026-12-16T00:00:00Z",
      }));
    return new Response(JSON.stringify({ data, has_more: false, version: world.convo.version }), {
      headers: { "content-type": "application/json" },
    });
  };
  feedReads = [];
});
afterEach(() => restore());

/** A client connected to c_1 with its history loaded, and what its handle emits. */
async function opened() {
  const { client, store } = newClient();
  await client.connect();
  const h = client.conversation("c_1");
  await h.load();
  const got: string[] = [];
  h.on("message.new", (m) => got.push(`new ${m.seq}`));
  h.on("message.updated", (m) => got.push(`updated ${m.seq} ${m.text}`));
  h.on("message.deleted", (m) => got.push(`deleted ${m.seq}`));
  return { client, store, h, got };
}

const push = (op: string, d: unknown) => world.socket?.push({ op, d });

test("pushes out of order come out in seq order, the gap read from history", async () => {
  storeMessage(1);
  const { client, got } = await opened();
  try {
    storeMessage(2);
    push("message.new", storeMessage(3));
    push("message.new", world.messages.get(2));
    assert.ok(await until(() => got.length >= 2), `got ${got}`);
    await wait(20);
    assert.deepEqual(got, ["new 2", "new 3"]);
    assert.ok(
      world.requests.some(
        (r) => r.startsWith("GET /v1/conversations/c_1/messages?") && r.includes("after_seq=1"),
      ),
      "the gap before 3 was never read from history",
    );
  } finally {
    await client.disconnect();
  }
});

test("a push repeated, or one already loaded, is emitted at most once", async () => {
  storeMessage(1);
  const { client, got } = await opened();
  try {
    const m2 = storeMessage(2);
    push("message.new", m2);
    push("message.new", m2);
    push("message.new", world.messages.get(1));
    assert.ok(await until(() => got.length >= 1));
    await wait(20);
    assert.deepEqual(got, ["new 2"]);
  } finally {
    await client.disconnect();
  }
});

test("a change is emitted once per version, and an older one is dropped", async () => {
  storeMessage(1);
  const { client, got } = await opened();
  try {
    const edited = storeMessage(1, { version: 2, text: "v2", edited_at: "2026-12-16T00:00:01Z" });
    push("message.updated", edited);
    push("message.updated", edited);
    push("message.updated", { ...edited, version: 1, text: "old" });
    assert.ok(await until(() => got.length >= 1));
    await wait(20);
    assert.deepEqual(got, ["updated 1 v2"]);
    assert.deepEqual(feedReads, [], "the next version needs no read of the feed");
  } finally {
    await client.disconnect();
  }
});

test("a change past a missed one reads the feed, and emits the missed change too", async () => {
  storeMessage(1);
  storeMessage(2);
  const { client, got } = await opened();
  try {
    // Version 3 (an edit of 1) never came live; version 4 (a delete of 2) does.
    storeMessage(1, { version: 3, text: "edited", edited_at: "2026-12-16T00:00:01Z" });
    const deleted = storeMessage(2, { version: 4, text: null, deleted_at: "2026-12-16T00:00:02Z" });
    push("message.deleted", deleted);
    assert.ok(await until(() => got.length >= 2), `got ${got}`);
    await wait(20);
    assert.deepEqual(got.sort(), ["deleted 2", "updated 1 edited"]);
    assert.deepEqual(feedReads, [2], "the feed is read once, from the version held");
  } finally {
    await client.disconnect();
  }
});

test("a change of a message not held yet is dropped: the message comes as it is now", async () => {
  storeMessage(1);
  const { client, got } = await opened();
  try {
    storeMessage(2);
    const edited = storeMessage(2, { version: 3, text: "now", edited_at: "2026-12-16T00:00:01Z" });
    push("message.updated", edited);
    assert.ok(await until(() => got.length >= 1), `got ${got}`);
    await wait(20);
    assert.deepEqual(got, ["new 2"]);
  } finally {
    await client.disconnect();
  }
});

test("messages and changes made while the socket was down come after the next welcome", async () => {
  storeMessage(1);
  const { client, got } = await opened();
  try {
    world.socket?.drop();
    storeMessage(2);
    storeMessage(1, { version: 3, text: "while away", edited_at: "2026-12-16T00:00:01Z" });
    client.reconnectNow();
    assert.ok(await until(() => got.length >= 2, 2_000), `got ${got}`);
    assert.deepEqual(got, ["new 2", "updated 1 while away"]);
  } finally {
    await client.disconnect();
  }
});

/**
 * Serves a PATCH of message m_1 with a 412 while its If-Match is not `current.version`, and
 * GET of it as `current`; records each PATCH's If-Match and Idempotency-Key.
 */
function editsAgainst(current: () => Record<string, unknown>) {
  const patches: { ifMatch: string | null; key: string | null }[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  world.route = (method, url) => {
    if (url.pathname !== "/v1/conversations/c_1/messages/m_1") return undefined;
    if (method === "GET") return json(current());
    return undefined;
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (init?.method === "PATCH" && url.pathname === "/v1/conversations/c_1/messages/m_1") {
      const headers = new Headers(init.headers);
      patches.push({ ifMatch: headers.get("if-match"), key: headers.get("idempotency-key") });
      const now = current();
      if (headers.get("if-match") !== `"${now.version}"`)
        return json({ error: { code: "version_mismatch", message: "moved" } }, 412);
      const body = JSON.parse(String(init.body)) as { text: string };
      return json({ ...now, version: Number(now.version) + 1, text: body.text });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  return patches;
}

test("an edit refused for a version only a reaction moved is sent again on the new version", async () => {
  storeMessage(1, { sender_id: "me" });
  const { client, h } = await opened();
  try {
    const moved = {
      ...world.messages.get(1),
      version: 2,
      reactions: [{ kind: "heart", count: 1 }],
    };
    const patches = editsAgainst(() => moved);
    const edited = await h.edit("m_1", { text: "fixed" });
    assert.equal(edited.text, "fixed");
    assert.deepEqual(
      patches.map((p) => p.ifMatch),
      ['"1"', '"2"'],
    );
    assert.notEqual(patches[0]?.key, patches[1]?.key, "a new precondition takes a new key");
  } finally {
    await client.disconnect();
  }
});

test("an edit refused because the text changed elsewhere fails, and one already applied resolves", async () => {
  storeMessage(1, { sender_id: "me" });
  const { client, h } = await opened();
  try {
    let now: Record<string, unknown> = {
      ...world.messages.get(1),
      version: 2,
      text: "from another device",
    };
    const patches = editsAgainst(() => now);
    await assert.rejects(h.edit("m_1", { text: "mine" }), { code: "version_mismatch" });
    assert.equal(patches.length, 1, "no second attempt over another device's edit");
    await h.discard((await h.writes())[0]?.id ?? "");

    // An earlier attempt applied it, its answer lost: the message already says it.
    patches.length = 0;
    now = { ...now, version: 3, text: "applied" };
    const edited = await h.edit("m_1", { text: "applied" });
    assert.equal(edited.text, "applied");
  } finally {
    await client.disconnect();
  }
});
