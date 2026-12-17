// Unit tests for the pre-send hook handler: a signed request reaches `decide` typed and its
// decision is answered, a bad signature is 401 before `decide` runs, and a reject's reason
// is one PingSpan can read (E-6): a longer one is not a decision, so the hook's fail mode,
// open by default, would let the refused message through.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { type BeforeSendEvent, beforeSendHandler } from "../dist/esm/server.js";

const key = Buffer.from("pre-send-hook-test-secret-32byte");
const secret = `whsec_${key.toString("base64")}`;

const payload = JSON.stringify({
  type: "message.before_send",
  timestamp: "2026-12-16T12:00:00Z",
  data: {
    conversation_id: "cnv_1",
    sender_id: "alice",
    context: [],
    request: null,
    message: {
      id: null,
      client_message_id: "cm_1",
      type: "text",
      text: "call me on 555",
      attachments: [],
      parent_message_id: null,
      metadata: {},
    },
  },
});

const signed = (signingKey = key) => {
  const id = "msg_hook_1";
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac("sha256", signingKey).update(`${id}.${ts}.${payload}`).digest("base64");
  return new Request("https://hooks.example.com/before-send", {
    method: "POST",
    body: payload,
    headers: { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` },
  });
};

test("a signed request reaches decide typed, and its decision is the answer", async () => {
  let seen: BeforeSendEvent | undefined;
  const res = await beforeSendHandler(secret, (event) => {
    seen = event;
    return { action: "rewrite", text: "call me" };
  })(signed());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { action: "rewrite", text: "call me" });
  assert.equal(seen?.conversationId, "cnv_1");
  assert.equal(seen?.message.text, "call me on 555");
});

test("a request signed with another secret is 401, and decide never runs", async () => {
  let called = false;
  const res = await beforeSendHandler(secret, () => {
    called = true;
    return { action: "allow" };
  })(signed(Buffer.from("another-secret-of-thirty-two-byt")));
  assert.equal(res.status, 401);
  assert.equal(called, false);
});

test("a reject's reason is cut to the 256 code points PingSpan reads", async () => {
  const reason = "😀".repeat(300);
  const res = await beforeSendHandler(secret, () => ({ action: "reject", reason }))(signed());
  const answer = await res.json();
  assert.equal(answer.action, "reject");
  assert.equal(Array.from(answer.reason).length, 256);
});

test("an empty reject reason is left out", async () => {
  const res = await beforeSendHandler(secret, () => ({ action: "reject", reason: "" }))(signed());
  assert.deepEqual(await res.json(), { action: "reject" });
});
