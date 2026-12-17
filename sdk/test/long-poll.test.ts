// The long-poll fallback against a stand-in for Core's /v1/realtime: a client
// whose WebSockets never open moves to long-polling after two failed opens, speaks
// chat.v1 there, skips frames a poll sends again, and moves back once a socket opens.
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import { LongPollSocket } from "../dist/esm/transport.js";
import { useStandInApi } from "./stand-in-api.ts";

interface Session {
  frames: unknown[];
  /** Frames handed out before the buffer's first one, as Core counts them. */
  acked: number;
  waiting: ServerResponse | null;
}

const sessions = new Map<string, Session>();
const pushed: unknown[] = [];
let opens = 0;
/** Refuses new sessions, as a network that now blocks long-polling. */
let refuseOpens = false;
/** Answers each poll with every frame again once, as if the answer before was lost. */
let repeatOnce = false;
/** Polls the client gave up on before they were answered. */
let abandonedPolls = 0;

function answer(s: Session, res: ServerResponse) {
  s.waiting = null;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ frames: s.frames, position: s.acked + s.frames.length }));
}

function deliver(s: Session, frame: unknown) {
  s.frames.push(frame);
  if (s.waiting) answer(s, s.waiting);
}

function body(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => resolve(text ? JSON.parse(text) : null));
  });
}

const api = useStandInApi(async (req, res) => {
  const url = new URL(req.url ?? "", "http://x");
  const [, , , id] = url.pathname.split("/");
  if (req.method === "POST" && id === undefined) {
    if (refuseOpens) {
      res.writeHead(502).end();
      return;
    }
    const sid = `lps_test.${++opens}`;
    sessions.set(sid, { frames: [], acked: 0, waiting: null });
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ session_id: sid, hold_ms: 200 }));
    return;
  }
  const s = id === undefined ? undefined : sessions.get(id);
  if (!s) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "gone" } }));
    return;
  }
  if (req.method === "POST") {
    const { frames } = (await body(req)) as { frames: { op: string; ref?: string }[] };
    pushed.push(...frames);
    res.writeHead(204).end();
    for (const f of frames)
      if (f.op === "hello")
        deliver(s, { op: "welcome", ref: f.ref, d: { session_id: "ses_1", heartbeat_ms: 25_000 } });
      else if (f.ref !== undefined) deliver(s, { op: "reply", ref: f.ref, ok: true, d: {} });
    return;
  }
  if (req.method === "DELETE") {
    sessions.delete(id ?? "");
    res.writeHead(204).end();
    return;
  }
  const after = Number(url.searchParams.get("after"));
  if (!repeatOnce && after > s.acked && after <= s.acked + s.frames.length) {
    s.frames = s.frames.slice(after - s.acked);
    s.acked = after;
  }
  repeatOnce = false;
  if (s.frames.length > 0) answer(s, res);
  else {
    s.waiting = res;
    res.on("close", () => {
      if (!res.writableEnded) abandonedPolls++;
    });
    setTimeout(() => s.waiting === res && !res.destroyed && answer(s, res), 200);
  }
});

const realWebSocket = globalThis.WebSocket;
/**
 * What stand-in sockets do: `closed` never open, `silent` open and then close without a
 * frame (a proxy that completes the upgrade and holds frames), `working` welcome a hello,
 * `hanging` neither open nor close (a network that drops the upgrade).
 */
let sockets: "closed" | "silent" | "working" | "hanging" = "closed";
let socketsMade = 0;
const hanging: StandInSocket[] = [];

class StandInSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  readonly mode = sockets;
  closed = false;
  constructor() {
    socketsMade++;
    if (this.mode === "hanging") {
      hanging.push(this);
      return;
    }
    setTimeout(() => {
      if (this.mode === "closed") this.onclose?.({ code: 1006, reason: "" });
      else this.onopen?.();
      if (this.mode === "silent") setTimeout(() => this.onclose?.({ code: 1006, reason: "" }), 0);
    }, 0);
  }
  send(data: string) {
    const frame = JSON.parse(data);
    if (this.mode === "working" && frame.op === "hello")
      setTimeout(
        () => this.onmessage?.({ data: JSON.stringify({ op: "welcome", ref: "0", d: {} }) }),
        0,
      );
  }
  close(code = 1000) {
    this.closed = true;
    setTimeout(() => this.onclose?.({ code, reason: "" }), 0);
  }
}

beforeEach(() => {
  sessions.clear();
  pushed.length = 0;
  opens = 0;
  abandonedPolls = 0;
  hanging.length = 0;
  sockets = "closed";
  socketsMade = 0;
  Object.assign(globalThis, { WebSocket: StandInSocket });
});
afterEach(() => {
  Object.assign(globalThis, { WebSocket: realWebSocket });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function client(transport?: "auto" | "websocket") {
  return new ChatClient({ token: "t", longPollUrl: `${api.baseUrl}/realtime`, transport });
}

test("after two sockets fail to open, the client connects over long-polling", async () => {
  const c = client();
  const moves: string[] = [];
  c.on("transport.changed", (t) => moves.push(t));
  await assert.rejects(c.connect());
  assert.equal(c.transport, "websocket");
  c.reconnectNow();
  for (let i = 0; i < 100 && c.state !== "connected"; i++) await wait(10);
  try {
    assert.equal(c.state, "connected");
    assert.equal(c.transport, "long_poll");
    assert.deepEqual(moves, ["long_poll"]);
    assert.equal(socketsMade, 2);
    assert.deepEqual(pushed[0], { op: "hello", ref: "0", d: { sdk: "ts/0.1.0" } });

    // A frame with a reply goes in a POST and its reply comes back on a poll.
    assert.deepEqual(await c.sendFrame("presence_sub", { user_ids: [] }), {});
  } finally {
    await c.disconnect();
  }
  for (let i = 0; i < 100 && sessions.size > 0; i++) await wait(10);
  assert.equal(sessions.size, 0, "disconnect deletes the session");
});

test("frames a poll sends again are not delivered twice", async () => {
  const socket = new LongPollSocket(`${api.baseUrl}/realtime`, "t");
  const got: string[] = [];
  socket.onmessage = (ev) => got.push(ev.data);
  await new Promise<void>((r) => (socket.onopen = r));
  socket.send(JSON.stringify({ op: "hello", ref: "1", d: {} }));
  for (let i = 0; i < 100 && got.length < 1; i++) await wait(10);
  // The next poll's answer is lost: the one after it acknowledges nothing and gets the
  // welcome again, with a new reply.
  repeatOnce = true;
  socket.send(JSON.stringify({ op: "ping", ref: "2", d: {} }));
  for (let i = 0; i < 100 && got.length < 2; i++) await wait(10);
  // The repeated answer was taken once a later poll acknowledged both frames.
  const session = [...sessions.values()][0];
  for (let i = 0; i < 100 && (session?.acked ?? 0) < 2; i++) await wait(10);
  socket.close();
  assert.deepEqual(
    got.map((f) => JSON.parse(f).op),
    ["welcome", "reply"],
  );
});

test("on long-polling, reconnectNow tries a socket and moves back once one opens", async () => {
  const c = client();
  await assert.rejects(c.connect());
  c.reconnectNow();
  for (let i = 0; i < 100 && c.state !== "connected"; i++) await wait(10);
  try {
    assert.equal(c.transport, "long_poll");
    const states: string[] = [];
    c.on("connection.changed", (st) => states.push(st));
    sockets = "working";
    c.reconnectNow();
    for (let i = 0; i < 100 && c.transport !== "websocket"; i++) await wait(10);
    assert.equal(c.transport, "websocket");
    assert.deepEqual(states, [], "the client stays connected while it switches");
    // The long-poll session was replaced by the socket.
    for (let i = 0; i < 100 && sessions.size > 0; i++) await wait(10);
    assert.equal(sessions.size, 0);
  } finally {
    await c.disconnect();
  }
});

test("disconnect() ends the poll in flight instead of leaving it open", async () => {
  const c = client();
  await assert.rejects(c.connect());
  c.reconnectNow();
  for (let i = 0; i < 100 && c.state !== "connected"; i++) await wait(10);
  assert.equal(c.transport, "long_poll");
  // Let the poll after the welcome reach the server and wait there.
  for (let i = 0; i < 100 && ![...sessions.values()].some((s) => s.waiting); i++) await wait(5);
  await c.disconnect();
  // The stand-in answers a held poll after 200 ms; one still open would end only then.
  for (let i = 0; i < 20 && abandonedPolls === 0; i++) await wait(5);
  assert.equal(abandonedPolls, 1, "the held poll was cancelled at once");
});

test("disconnect() during a WebSocket probe closes the probe socket", async () => {
  const c = client();
  await assert.rejects(c.connect());
  c.reconnectNow();
  for (let i = 0; i < 100 && c.state !== "connected"; i++) await wait(10);
  assert.equal(c.transport, "long_poll");
  sockets = "hanging";
  c.reconnectNow();
  for (let i = 0; i < 100 && hanging.length === 0; i++) await wait(5);
  await c.disconnect();
  // Left alone, the probe would wait for its open timeout and keep the process awake.
  assert.equal(hanging[0]?.closed, true);
});

test("a socket that opens but carries no welcome counts as failed", async () => {
  sockets = "silent";
  const c = client();
  await assert.rejects(c.connect());
  c.reconnectNow();
  for (let i = 0; i < 100 && c.state !== "connected"; i++) await wait(10);
  try {
    assert.equal(c.transport, "long_poll");
    // A probe through the same proxy opens and stays silent: the session stays.
    c.reconnectNow();
    for (let i = 0; i < 100 && socketsMade < 3; i++) await wait(10);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(c.transport, "long_poll");
    assert.equal(c.state, "connected");
  } finally {
    await c.disconnect();
  }
});

test("a session that fails to open sends the client back to sockets", async () => {
  const c = client();
  await assert.rejects(c.connect());
  c.reconnectNow();
  for (let i = 0; i < 100 && c.state !== "connected"; i++) await wait(10);
  const moves: string[] = [];
  c.on("transport.changed", (t) => moves.push(t));
  try {
    // The session ends on the server, and its successor cannot open: the next attempt
    // tries a socket, which now works.
    sockets = "working";
    sessions.clear();
    refuseOpens = true;
    for (let i = 0; i < 300 && c.transport !== "websocket"; i++) await wait(10);
    for (let i = 0; i < 300 && c.state !== "connected"; i++) await wait(10);
    assert.equal(c.state, "connected");
    assert.deepEqual(moves, ["websocket"]);
  } finally {
    refuseOpens = false;
    await c.disconnect();
  }
});

test("transport websocket never falls back", async () => {
  const c = client("websocket");
  await assert.rejects(c.connect());
  c.reconnectNow();
  await wait(100);
  c.reconnectNow();
  await wait(100);
  await c.disconnect();
  assert.equal(opens, 0);
  assert.equal(c.transport, "websocket");
});
