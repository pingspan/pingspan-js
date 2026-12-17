// A ChatClient against a scripted world: a fake fetch that serves one conversation, c_1,
// from `world.messages`, and a fake WebSocket that welcomes every hello and answers sends
// with `world.answerSend`. For tests of the client's live paths without a server.
import { afterEach, beforeEach } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import { MemoryStore } from "../dist/esm/store.js";
import { wireMessage } from "./stand-in-api.ts";
import { wireConversation } from "./wire-conversation.ts";

export { wireMessage };

export interface World {
  /** Messages the server holds, by seq. */
  messages: Map<number, Record<string, unknown>>;
  convo: Record<string, unknown>;
  /** Overrides by path prefix; return undefined to fall through. */
  route?: (method: string, url: URL) => Promise<Response | undefined> | Response | undefined;
  requests: string[];
  socket: FakeSocket | null;
  sockets: FakeSocket[];
  /** Frames the client sent. */
  sent: { op: string; ref: string; d: Record<string, unknown> }[];
  /** Reply to sends (op "send") with this, or leave unanswered when null. */
  answerSend: ((d: Record<string, unknown>) => unknown) | null;
}

export const world: World = {
  messages: new Map(),
  convo: { ...wireConversation("c_1"), last_seq: 0, version: 0 },
  requests: [],
  socket: null,
  sockets: [],
  sent: [],
  answerSend: null,
};

export function resetWorld() {
  world.messages = new Map();
  world.convo = { ...wireConversation("c_1"), last_seq: 0, version: 0 };
  world.route = undefined;
  world.requests = [];
  world.socket = null;
  world.sockets = [];
  world.sent = [];
  world.answerSend = null;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function storeMessage(seq: number, over: Record<string, unknown> = {}) {
  const m = wireMessage(seq, { version: seq, ...over });
  world.messages.set(seq, m);
  world.convo = {
    ...world.convo,
    last_seq: Math.max(Number(world.convo.last_seq), seq),
    version: Math.max(Number(world.convo.version), Number(m.version)),
  };
  return m;
}

export async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  const method = init?.method ?? "GET";
  world.requests.push(`${method} ${url.pathname}${url.search}`);
  const over = await world.route?.(method, url);
  if (over !== undefined) return over;
  if (url.pathname === "/v1/conversations/c_1" && method === "GET") return json(world.convo);
  if (url.pathname === "/v1/conversations/c_1/messages") {
    const all = [...world.messages.values()].sort((a, b) => Number(a.seq) - Number(b.seq));
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const after = url.searchParams.get("after_seq");
    const before = url.searchParams.get("before_seq");
    if (after !== null) {
      const rest = all.filter((m) => Number(m.seq) > Number(after));
      return json({ data: rest.slice(0, limit), has_more: rest.length > limit });
    }
    if (before !== null) {
      const rest = all.filter((m) => Number(m.seq) < Number(before));
      return json({ data: rest.slice(-limit), has_more: rest.length > limit });
    }
    return json({ data: all.slice(-limit), has_more: all.length > limit });
  }
  if (url.pathname === "/v1/conversations/c_1/events")
    return json({ data: [], has_more: false, version: world.convo.version });
  return json({ error: { code: "not_found", message: "nf" } }, 404);
}

export class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  readyState = 0;
  constructor() {
    world.socket = this;
    world.sockets.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data: string) {
    const f = JSON.parse(data);
    world.sent.push(f);
    if (f.op === "hello") setTimeout(() => this.push({ op: "welcome", ref: f.ref, d: {} }), 0);
    if (f.op === "send" && world.answerSend) {
      const d = world.answerSend(f.d);
      setTimeout(() => this.push({ op: "reply", ref: f.ref, ok: true, d }), 0);
    }
  }
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  close(code = 1000) {
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code, reason: "" }), 0);
  }
  /** Server side drop. */
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" });
  }
}

export function install() {
  const realFetch = globalThis.fetch;
  const realWs = globalThis.WebSocket;
  globalThis.fetch = fakeFetch as typeof fetch;
  Object.assign(globalThis, { WebSocket: FakeSocket });
  return () => {
    globalThis.fetch = realFetch;
    Object.assign(globalThis, { WebSocket: realWs });
  };
}

export function newClient(store = new MemoryStore()) {
  return {
    client: new ChatClient({
      token: "t",
      apiUrl: "http://api.test/v1",
      wsUrl: "ws://ws.test/v1",
      store,
    }),
    store,
  };
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(done: () => boolean, ms = 500) {
  for (let i = 0; i < ms / 5 && !done(); i++) await wait(5);
  return done();
}

/** In each test of the file, every backoff waits its whole step (Math.random at 1). */
export function backoffsAtTheirCap() {
  const realRandom = Math.random;
  beforeEach(() => {
    Math.random = () => 1;
  });
  afterEach(() => {
    Math.random = realRandom;
  });
}
