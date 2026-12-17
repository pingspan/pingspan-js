// One long-poll session against a scripted fetch (A-14): how it ends
// when the client closes it before it opened, when the server closes it, and when a
// request fails.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { LongPollSocket } from "../dist/esm/transport.js";

const json = (body: unknown, status = 200) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Requests made, as "METHOD path", and how the next of each kind is answered. */
let requests: string[] = [];
let answer: (method: string, path: string) => Promise<Response> | Response;
const realFetch = globalThis.fetch;
beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.pathname}`);
    return answer(method, url.pathname);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolves once `done` holds, failing after `ms`. */
async function until(done: () => boolean, what: string, ms = 2_000) {
  for (const end = Date.now() + ms; !done(); await wait(5))
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
}

/** A session at the stand-in URL, with its frames and closes recorded. */
function session() {
  const s = new LongPollSocket("http://rt.test/v1/realtime", "t");
  const frames: string[] = [];
  const closes: { code: number; reason: string }[] = [];
  s.onmessage = (ev) => frames.push((JSON.parse(ev.data) as { op: string }).op);
  s.onclose = (ev) => closes.push(ev);
  return { s, frames, closes };
}

const opened = { session_id: "lps_1", hold_ms: 50 };

test("closed before it opened, the session the server made is deleted and never polled", async () => {
  let release: () => void = () => {};
  answer = (method) => {
    if (method === "POST")
      return new Promise<Response>((r) => (release = () => r(json(opened, 201))));
    return json(null, 204);
  };
  const { s, closes } = session();
  s.close();
  await until(() => requests.length === 1, "the open's POST went out");
  release();
  await until(() => requests.length === 2, "the session the server made was deleted");
  assert.deepEqual(requests, ["POST /v1/realtime", "DELETE /v1/realtime/lps_1"]);
  await until(() => closes.length === 1, "the session closed");
  assert.deepEqual(closes, [{ code: 1000, reason: "" }]);
});

test("a poll that carries the server's close delivers its frames, then closes with it", async () => {
  answer = (method) =>
    method === "POST"
      ? json(opened, 201)
      : json({
          frames: [{ op: "typing" }],
          position: 1,
          close: { code: 4002, reason: "session_replaced" },
        });
  const { frames, closes } = session();
  await until(() => closes.length === 1, "the session closed");
  assert.deepEqual(frames, ["typing"]);
  assert.deepEqual(closes, [{ code: 4002, reason: "session_replaced" }]);
  assert.equal(requests.filter((r) => r.startsWith("GET")).length, 1, "no poll after the close");
});

test("a batch of frames the server fails ends the session on both sides", async () => {
  answer = (method, path) => {
    if (method === "POST" && path === "/v1/realtime") return json(opened, 201);
    if (method === "POST") return json({ error: { code: "internal", message: "x" } }, 500);
    if (method === "GET") return new Promise<Response>(() => undefined); // a poll held open
    return json(null, 204);
  };
  const { s, closes } = session();
  await until(() => requests.includes("GET /v1/realtime/lps_1"), "the session opened");
  s.send(JSON.stringify({ op: "hello", ref: "1" }));
  await until(() => closes.length === 1, "the session closed");
  assert.deepEqual(closes, [{ code: 1006, reason: "" }]);
  await until(
    () => requests.includes("DELETE /v1/realtime/lps_1"),
    "the server's session was deleted",
  );
});

test("a poll refused for the token closes as an expired token does", async () => {
  answer = (method) =>
    method === "POST"
      ? json(opened, 201)
      : json({ error: { code: "unauthorized", message: "expired" } }, 401);
  const { closes } = session();
  await until(() => closes.length === 1, "the session closed");
  assert.deepEqual(closes, [{ code: 4001, reason: "token_expired" }]);
});
