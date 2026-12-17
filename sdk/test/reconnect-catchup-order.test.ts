// Reconnect catch-up order: the conversations on screen (an on() listener or a subscribed
// ConversationState) send their catch-up requests before the other handles do, which still
// catch up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ChatClient, ConversationHandle } from "../dist/esm/client.js";
import { wireMessage } from "./stand-in-api.ts";
import { install, newClient, resetWorld, until, wait, world } from "./stand-in-world.ts";
import { wireConversation } from "./wire-conversation.ts";

interface ConvoData {
  messages: Map<number, Record<string, unknown>>;
  lastSeq: number;
  version: number;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let convos = new Map<string, ConvoData>();
let intercept:
  | ((method: string, url: URL) => Promise<Response | undefined> | Response | undefined)
  | undefined;
let uninstall: () => void;
let realRandom: () => number;

function convo(id: string): ConvoData {
  let c = convos.get(id);
  if (!c) {
    c = { messages: new Map(), lastSeq: 0, version: 0 };
    convos.set(id, c);
  }
  return c;
}

function addMessage(id: string, seq: number) {
  const c = convo(id);
  const version = Math.max(c.version + 1, seq);
  c.messages.set(seq, wireMessage(seq, { conversation_id: id, version }));
  c.lastSeq = Math.max(c.lastSeq, seq);
  c.version = Math.max(c.version, version);
}

async function routeMultiConversation(method: string, url: URL): Promise<Response | undefined> {
  const over = await intercept?.(method, url);
  if (over !== undefined) return over;
  if (url.pathname === "/v1/sync")
    return json({ data: [], has_more: false, inbox_seq: 1, epoch: "e1", reset: false });
  const m = url.pathname.match(/^\/v1\/conversations\/([^/]+)(\/.*)?$/);
  if (m) {
    const id = m[1] ?? "";
    const rest = m[2] ?? "";
    const c = convo(id);
    if (rest === "" && method === "GET")
      return json({ ...wireConversation(id), last_seq: c.lastSeq, version: c.version });
    if (rest === "/messages") {
      const all = [...c.messages.values()].sort((a, b) => Number(a.seq) - Number(b.seq));
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const after = url.searchParams.get("after_seq");
      if (after !== null) {
        const restMsgs = all.filter((msg) => Number(msg.seq) > Number(after));
        return json({ data: restMsgs.slice(0, limit), has_more: restMsgs.length > limit });
      }
      return json({ data: all.slice(-limit), has_more: all.length > limit });
    }
    if (rest === "/events") {
      return json({ data: [], has_more: false, version: c.version });
    }
  }
  return json({ error: { code: "not_found", message: "nf" } }, 404);
}

async function reconnect(client: ChatClient) {
  const prevConnection = client.connection;
  world.socket?.drop();
  assert.ok(
    await until(() => client.state === "connected" && client.connection > prevConnection, 2_000),
  );
}

/** Records the order of the catch-up requests, each held `delayMs`, by conversation. */
function holdCatchUps(delayMs: number) {
  const seen = { order: [] as string[] };
  intercept = async (_method, url) => {
    const match = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/(messages|events)$/);
    if (!match?.[1]) return undefined;
    seen.order.push(match[1]);
    await wait(delayMs);
    return undefined;
  };
  return seen;
}

/** `count` handles read at seq 1, each with seq 2 stored on the server after. */
async function openHandles(client: ChatClient, count: number) {
  const handles: ConversationHandle[] = [];
  for (let i = 0; i < count; i++) addMessage(`c_${i}`, 1);
  for (let i = 0; i < count; i++) {
    const h = client.conversation(`c_${i}`);
    await h.load();
    handles.push(h);
  }
  for (let i = 0; i < count; i++) addMessage(`c_${i}`, 2);
  return handles;
}

beforeEach(() => {
  resetWorld();
  convos = new Map();
  intercept = undefined;
  world.route = routeMultiConversation;
  uninstall = install();
  realRandom = Math.random;
  Math.random = () => 0;
});

afterEach(() => {
  uninstall();
  Math.random = realRandom;
});

test("observed handles send their catch-up first; every handle still catches up", async () => {
  const { client } = newClient();
  await client.connect();
  try {
    const handles = await openHandles(client, 30);
    // The last two opened are on screen: one through ConversationState, one through on().
    const shown = handles[28];
    const listened = handles[29];
    assert.ok(shown && listened);
    shown.state.subscribe(() => undefined);
    await shown.state.start();
    const heard: number[] = [];
    listened.on("message.new", (m) => heard.push(m.seq));

    const seen = holdCatchUps(5);
    await reconnect(client);
    assert.ok(
      await until(() => handles.every((h) => h.lastSeq === 2), 3_000),
      "every handle caught up",
    );
    assert.deepEqual(seen.order.slice(0, 2).sort(), ["c_28", "c_29"]);
    assert.deepEqual(heard, [2]);
    assert.ok(shown.state.get().messages.some((r) => r.kind === "stored" && r.message.seq === 2));
    assert.deepEqual(
      (await handles[0]?.stored())?.map((m) => m.seq),
      [1, 2],
      "an unobserved handle's store holds what it missed",
    );
  } finally {
    await client.disconnect();
  }
});

test("a removed listener and an unmounted ConversationState no longer count as observing", async () => {
  const { client } = newClient();
  await client.connect();
  try {
    const handles = await openHandles(client, 10);
    const left = handles[8];
    const unmounted = handles[9];
    assert.ok(left && unmounted);
    const off = left.on("message.new", () => undefined);
    left.on("message.new", () => undefined)();
    const unsubscribe = unmounted.state.subscribe(() => undefined);
    unmounted.state.subscribe(() => undefined)();
    await unmounted.state.start();
    assert.ok(left.isObserved && unmounted.isObserved);
    off();
    unsubscribe();
    assert.ok(!left.isObserved && !unmounted.isObserved);

    const seen = holdCatchUps(5);
    await reconnect(client);
    assert.ok(await until(() => handles.every((h) => h.lastSeq === 2), 2_000));
    assert.deepEqual(seen.order.slice(0, 2), ["c_0", "c_1"]);
  } finally {
    await client.disconnect();
  }
});
