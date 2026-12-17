// The client's connection lifecycle against a scripted WebSocket: connect() is
// idempotent, a half-open socket is found and replaced, a refusal the SDK does not know
// stops the client, acks go before an app state change, and a token function that turns
// to another user stops the client.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const realWebSocket = globalThis.WebSocket;

/** How each new socket behaves after its welcome: answering pings, or hearing nothing. */
let afterWelcome: "alive" | "half-open" = "alive";
let heartbeatMs = 25_000;
/** Whether the socket's frame limit refuses pings, as Core's does under a flood. */
let pingsRefused = false;
const made: Scripted[] = [];

class Scripted {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  sent: { op: string; d?: Record<string, unknown> }[] = [];
  closed = false;
  dead = false;
  readonly protocols: string[];
  constructor(_url: string, protocols: string[]) {
    this.protocols = protocols;
    made.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }
  send(data: string) {
    if (this.closed) return;
    const f = JSON.parse(data);
    this.sent.push(f);
    if (this.dead) return; // half-open: the bytes go nowhere
    const answer = (frame: unknown) =>
      setTimeout(() => this.onmessage?.({ data: JSON.stringify(frame) }), 0);
    if (f.op === "hello") {
      answer({ op: "welcome", ref: "0", d: { heartbeat_ms: heartbeatMs } });
      if (afterWelcome === "half-open") setTimeout(() => (this.dead = true), 1);
    } else if (f.op === "ping") {
      // As Core: a refused frame with a ref is answered, one without is dropped.
      if (!pingsRefused) answer({ op: "pong", ref: f.ref, d: {} });
      else if (f.ref !== undefined)
        answer({
          op: "reply",
          ref: f.ref,
          ok: false,
          error: { code: "rate_limited", message: "", retry_after_ms: 100 },
        });
    }
  }
  serverClose(code: number, reason = "") {
    this.closed = true;
    this.onclose?.({ code, reason });
  }
  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    setTimeout(() => this.onclose?.({ code, reason: "" }), 0);
  }
}

beforeEach(() => {
  made.length = 0;
  afterWelcome = "alive";
  heartbeatMs = 25_000;
  pingsRefused = false;
  Object.assign(globalThis, { WebSocket: Scripted });
});
afterEach(() => {
  Object.assign(globalThis, { WebSocket: realWebSocket });
});

const client = () =>
  new ChatClient({ token: "t", transport: "websocket", apiUrl: "http://127.0.0.1:9/v1" });

test("overlapping connect() calls share one opening, and both resolve", async () => {
  const c = new ChatClient({ token: async () => "t", transport: "websocket" });
  await Promise.all([c.connect(), c.connect()]);
  assert.equal(c.state, "connected");
  assert.equal(made.length, 1);
  await c.disconnect();
});

test("connect() while connected keeps the working socket", async () => {
  const c = client();
  await c.connect();
  const states: string[] = [];
  c.on("connection.changed", (s) => states.push(s));
  await c.connect();
  assert.equal(made.length, 1);
  assert.equal(made[0]?.closed, false);
  assert.deepEqual(states, []);
  await c.disconnect();
});

test("a socket that stops answering pings is dropped and replaced", async () => {
  afterWelcome = "half-open";
  heartbeatMs = 20;
  const c = client();
  await c.connect();
  afterWelcome = "alive";
  // Two heartbeats without a pong, then a backoff of at most 500 ms.
  for (let i = 0; i < 150 && made.length < 2; i++) await wait(5);
  for (let i = 0; i < 150 && c.state !== "connected"; i++) await wait(5);
  assert.equal(made.length, 2, "a new socket was opened");
  assert.equal(c.state, "connected");
  assert.equal(made[0]?.closed, true);
  await c.disconnect();
});

test("a socket that answers its pings stays", async () => {
  heartbeatMs = 20;
  const c = client();
  await c.connect();
  await wait(150);
  assert.equal(made.length, 1);
  assert.ok((made[0]?.sent.filter((f) => f.op === "ping").length ?? 0) >= 3);
  await c.disconnect();
});

test("a live socket whose frame limit refuses its pings stays", async () => {
  heartbeatMs = 20;
  pingsRefused = true;
  const c = client();
  await c.connect();
  for (let i = 0; i < 150 && (made[0]?.sent.filter((f) => f.op === "ping").length ?? 0) < 4; i++)
    await wait(5);
  assert.equal(made.length, 1, "no socket dropped as dead");
  assert.equal(made[0]?.closed, false);
  await c.disconnect();
});

test("a signOut() while connect() reads the token cancels it, as a disconnect() does", async () => {
  let release: (t: string) => void = () => undefined;
  const c = new ChatClient({
    token: () => new Promise<string>((r) => (release = r)),
    transport: "websocket",
    apiUrl: "http://127.0.0.1:9/v1",
  });
  const opening = c.connect();
  for (let i = 0; i < 150 && c.state !== "connecting"; i++) await wait(5);
  const out = c.signOut();
  release("t");
  await assert.rejects(opening, { code: "connect_cancelled" });
  await out;
  assert.equal(made.length, 0);
});

test("reconnectNow() on a socket that looks connected drops it when no pong comes", async () => {
  afterWelcome = "half-open";
  const c = client();
  await c.connect();
  await wait(5);
  afterWelcome = "alive";
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    c.reconnectNow();
    mock.timers.tick(5_000);
  } finally {
    mock.timers.reset();
  }
  assert.equal(made[0]?.closed, true);
  assert.equal(c.state, "offline");
  // The backoff's timer was a mocked one: end it as the next network change would.
  c.reconnectNow();
  for (let i = 0; i < 150 && c.state !== "connected"; i++) await wait(5);
  assert.equal(c.state, "connected");
  assert.equal(made.length, 2);
  await c.disconnect();
});

test("a refusal the SDK does not know stops the client with its reason", async () => {
  const c = client();
  await c.connect();
  const errors: { code: string }[] = [];
  c.on("error", (e) => errors.push(e));
  made[0]?.serverClose(4003, "app_suspended");
  assert.deepEqual(
    errors.map((e) => e.code),
    ["app_suspended"],
  );
  assert.equal(c.state, "offline");
  await assert.rejects(c.sendFrame("read", { conversation_id: "c", seq: 1 }), {
    code: "app_suspended",
  });
  await wait(600);
  assert.equal(made.length, 1, "no reconnect");
});

test("setAppState() sends the acks collected in the foreground before it", async () => {
  const c = client();
  await c.connect();
  for (let i = 0; i < 3; i++) c.ack(`c_${i}`, 1);
  // Core decides a push 1.5 s after the send from the receipt and the app state: acks
  // for messages shown in the foreground must reach it before `background`.
  c.setAppState("background");
  assert.deepEqual(
    made[0]?.sent.slice(-4).map((f) => f.op),
    ["ack", "ack", "ack", "app_state"],
  );
  await c.disconnect();
});

/** A user token for `sub`, as far as the client reads it. */
const tokenFor = (sub: string) =>
  `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;

test("a token function that returns another user's token stops the client", async () => {
  let user = "alice";
  const c = new ChatClient({ token: async () => tokenFor(user), transport: "websocket" });
  await c.connect();
  const errors: { code: string }[] = [];
  c.on("error", (e) => errors.push(e));
  user = "bob";
  made[0]?.serverClose(1006);
  for (let i = 0; i < 150 && errors.length === 0; i++) await wait(5);
  assert.deepEqual(
    errors.map((e) => e.code),
    ["user_changed"],
  );
  assert.equal(made.length, 1, "no socket opened with bob's token");
  await assert.rejects(c.connect(), { code: "user_changed" });
});
