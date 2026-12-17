// Unit tests for the pre-delete hook handler: a signed request is typed and
// answered with the app's decision, a bad signature is 401 before `decide` runs, and each
// actor and kind reaches `decide` in the SDK's shape.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { beforeDeleteHandler, toBeforeDeleteEvent } from "../dist/esm/server.js";

const key = Buffer.from("pre-delete-hook-test-secret-32by");
const secret = `whsec_${key.toString("base64")}`;

const body = (data: Record<string, unknown>) =>
  JSON.stringify({ type: "message.before_delete", timestamp: "2026-12-14T12:00:00Z", data });

const signed = (payload: string, signingKey = key) => {
  const id = "msg_hook_1";
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac("sha256", signingKey).update(`${id}.${ts}.${payload}`).digest("base64");
  return new Request("https://hooks.example.com/before-delete", {
    method: "POST",
    body: payload,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": ts,
      "webhook-signature": `v1,${sig}`,
    },
  });
};

const userDelete = {
  kind: "user",
  actor: { type: "server", user_id: null, via: "dashboard" },
  conversation_id: null,
  message: null,
  user_id: "alice",
  attachment_ids: null,
};

test("a signed request reaches decide and its decision is answered", async () => {
  const seen: unknown[] = [];
  const handle = beforeDeleteHandler(secret, (event) => {
    seen.push(event);
    return { action: "reject", reason: "Held for a legal case." };
  });
  const res = await handle(signed(body(userDelete)));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { action: "reject", reason: "Held for a legal case." });
  assert.deepEqual(seen, [
    {
      timestamp: "2026-12-14T12:00:00Z",
      kind: "user",
      actor: { type: "server", via: "dashboard" },
      conversationId: null,
      message: null,
      userId: "alice",
      attachmentIds: null,
    },
  ]);
});

test("a request signed with another secret is 401 and decide never runs", async () => {
  let called = false;
  const handle = beforeDeleteHandler(secret, () => {
    called = true;
    return { action: "allow" };
  });
  const res = await handle(
    signed(body(userDelete), Buffer.from("another-secret-of-thirty-two-byt")),
  );
  assert.equal(res.status, 401);
  assert.equal(called, false);
});

test("a body that is not a pre-delete request is 400", async () => {
  const handle = beforeDeleteHandler(secret, () => ({ action: "allow" }));
  const res = await handle(signed(JSON.stringify({ type: "message.before_send", data: {} })));
  assert.equal(res.status, 400);
});

test("a malformed secret fails at setup", () => {
  assert.throws(() => beforeDeleteHandler("not-a-secret", () => ({ action: "allow" })));
});

test("user and system actors and a view-once release are typed", () => {
  const byUser = toBeforeDeleteEvent(
    JSON.parse(
      body({
        ...userDelete,
        kind: "conversation",
        actor: { type: "user", user_id: "bob", via: null },
        conversation_id: "cnv_1",
        user_id: null,
      }),
    ),
  );
  assert.deepEqual(byUser?.actor, { type: "user", userId: "bob" });
  assert.equal(byUser?.conversationId, "cnv_1");

  const release = toBeforeDeleteEvent(
    JSON.parse(
      body({
        ...userDelete,
        kind: "view_once",
        actor: { type: "system", user_id: null, via: null },
        conversation_id: "cnv_1",
        user_id: null,
        attachment_ids: ["att_1"],
      }),
    ),
  );
  assert.deepEqual(release?.actor, { type: "system" });
  assert.deepEqual(release?.attachmentIds, ["att_1"]);
});

test("a signed pre-delete request without its fields is 400 and decide never runs", async () => {
  let called = false;
  const handle = beforeDeleteHandler(secret, () => {
    called = true;
    return { action: "allow" };
  });
  const res = await handle(signed(body({ kind: "message" })));
  assert.equal(res.status, 400);
  assert.equal(called, false);
});

test("an actor type this SDK version does not know is unknown, never system", () => {
  const later = toBeforeDeleteEvent(
    JSON.parse(body({ ...userDelete, actor: { type: "moderator", user_id: null, via: null } })),
  );
  assert.deepEqual(later?.actor, { type: "unknown", sentAs: "moderator" });
});

test("a reject whose reason PingSpan cannot read still reaches it as a reject", async () => {
  const answer = async (reason: string) =>
    (
      await beforeDeleteHandler(secret, () => ({ action: "reject", reason }))(
        signed(body(userDelete)),
      )
    ).json();
  // An empty reason or one over 256 code points would not match BeforeDeleteDecision, and
  // an open fail mode would then let the refused delete go ahead.
  assert.deepEqual(await answer(""), { action: "reject" });
  const long = await answer("🔒".repeat(300));
  assert.equal(long.action, "reject");
  assert.equal(Array.from(long.reason).length, 256);
});
