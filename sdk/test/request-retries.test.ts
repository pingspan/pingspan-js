// The REST layer's retry policy (E-12) and what its errors say when a write may have been
// applied (E-3, E-4, E-5): each test names the double write, lost key or wrong answer it
// stops.
import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "../dist/esm/http.js";
// Through the build: the source imports its siblings by their .js names.
import { ChatError, ChatServer } from "../dist/esm/server.js";
import { readRequest, type SeenRequest, useStandInApi } from "./stand-in-api.ts";

// Each test scripts the stand-in's answers in order; the last one repeats.
type Answer = { status: number; body?: unknown; headers?: Record<string, string>; hang?: true };
let script: Answer[] = [];
const seen: SeenRequest[] = [];
const api = useStandInApi(async (req, res) => {
  seen.push(await readRequest(req));
  const answer = (script.length > 1 ? script.shift() : script[0]) ?? { status: 500 };
  // An answer that never comes: the attempt times out, as when it was lost.
  if (answer.hang) return;
  res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
  res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
});
const play = (...answers: Answer[]) => {
  script = answers;
  seen.length = 0;
};
const http = (maxRetries = 2) => ({
  baseUrl: api.baseUrl,
  credential: async () => "sk_test",
  maxRetries,
  timeoutMs: 300,
});
const refusal = (status: number, code: string, headers?: Record<string, string>): Answer => ({
  status,
  body: { error: { code, message: code } },
  ...(headers ? { headers } : {}),
});

test("a 413 is not retried and says nothing was applied", async () => {
  play(refusal(413, "payload_too_large"));
  await assert.rejects(
    request(http(), "POST", "/files", {}),
    (e) => e instanceof ChatError && e.status === 413 && !e.mayHaveApplied && !e.retryable,
  );
  assert.equal(seen.length, 1);
});

test("a Retry-After longer than the SDK waits goes to the caller at once", async () => {
  play(refusal(429, "rate_limited", { "retry-after": "31" }), { status: 200, body: {} });
  await assert.rejects(
    request(http(), "GET", "/usage"),
    (e) => e instanceof ChatError && e.retryAfterMs === 31_000,
  );
  assert.equal(seen.length, 1);
});

test("a key still in use is waited for, without spending a retry, and its answer kept", async () => {
  // The one retry allowed is still there after the wait, for the 502 that follows it.
  play(
    refusal(409, "idempotency_key_in_use", { "retry-after": "0" }),
    { status: 502 },
    { status: 201, body: { id: "x" } },
  );
  const { status } = await request(
    http(1),
    "POST",
    "/conversations",
    {},
    {
      headers: { "Idempotency-Key": "k1" },
    },
  );
  assert.equal(status, 201);
  assert.deepEqual(
    seen.map((r) => r.idempotencyKey),
    ["k1", "k1", "k1"],
  );
});

test("a write that is not replayed fails with outcome_unknown once its answer was a 5xx", async () => {
  play({ status: 502 });
  await assert.rejects(
    request(http(), "POST", "/hooks/before_send", {}, { retry: "never", ifLost: "Read it." }),
    (e) =>
      e instanceof ChatError &&
      e.code === "outcome_unknown" &&
      e.mayHaveApplied &&
      e.message.endsWith("Read it."),
  );
  assert.equal(seen.length, 1);
});

test("a delete whose lost attempt removed the resource counts the 404 to its retry as done", async () => {
  const chat = new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl, maxRetries: 1 });
  const deletes: [string, () => Promise<void>][] = [
    ["users", () => chat.users.delete("u1")],
    [
      "webhook endpoints",
      () => chat.webhookEndpoints.delete("0193b6a0-7c2e-7c4a-9a51-2f3c4d5e6f70"),
    ],
    ["push providers", () => chat.pushProviders.delete("fcm")],
    ["push templates", () => chat.pushTemplates.delete({ kind: "message", platform: "android" })],
    ["media services", () => chat.mediaServices.delete("cloudflare_images")],
  ];
  for (const [name, remove] of deletes) {
    play({ status: 502 }, refusal(404, "not_found"));
    await assert.doesNotReject(remove(), name);
  }
});

test("a 404 to a first delete is still not_found", async () => {
  play(refusal(404, "not_found"));
  const chat = new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl, maxRetries: 1 });
  await assert.rejects(
    chat.webhookEndpoints.delete("0193b6a0-7c2e-7c4a-9a51-2f3c4d5e6f70"),
    (e) => e instanceof ChatError && e.code === "not_found",
  );
});

test("a credential refused after a lost attempt says the write may have applied, with its key", async () => {
  play({ status: 200, hang: true });
  let reads = 0;
  const lost = {
    ...http(2),
    credential: async () => {
      if (reads++ === 0) return "ct_first";
      // The command line's session ended: the token endpoint refuses.
      throw new ChatError("The sign-in ended.", "unauthenticated", 401);
    },
  };
  await assert.rejects(
    request(lost, "POST", "/users/u1/read", undefined, {
      headers: { "Idempotency-Key": "k2" },
      keyGenerated: true,
    }),
    (e) =>
      e instanceof ChatError &&
      e.code === "unauthenticated" &&
      e.mayHaveApplied &&
      e.idempotencyKey === "k2" &&
      !e.retryable,
  );
  assert.equal(seen.length, 1);
});

test("a send whose made-up client_message_id may have been stored is not retryable, and names it", async () => {
  play({ status: 503 });
  const chat = new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl, maxRetries: 0 });
  const err = await chat.messages.send("cnv_1", { senderId: "alice", text: "hi" }).catch((e) => e);
  assert.ok(err instanceof ChatError);
  const sent = JSON.parse(seen[0]?.body ?? "{}").client_message_id;
  assert.equal(err.mayHaveApplied, true);
  assert.equal(err.retryable, false);
  assert.equal(err.clientMessageId, sent);
  assert.match(err.message, new RegExp(`clientMessageId ${sent}`));
});

test("a send with its own client_message_id stays retryable after a 5xx", async () => {
  play({ status: 503 });
  const chat = new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl, maxRetries: 0 });
  const err = await chat.messages
    .sendSystem("cnv_1", { text: "You matched", clientMessageId: "match-1" })
    .catch((e) => e);
  assert.ok(err instanceof ChatError);
  assert.equal(err.retryable, true);
  assert.equal(err.clientMessageId, "match-1");
});
