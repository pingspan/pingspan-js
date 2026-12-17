// Contract: the SDK verifies Standard Webhooks signatures as Core makes them.
// The cases come from testdata/standard-webhooks.json, which Core's unit tests read too.
// Also: the headers are read in any common shape, and a request with a flood of
// candidate signatures is refused before it costs more than one HMAC.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { verifyWebhook, WebhookVerificationError } from "../dist/esm/server.js";

interface Signed {
  name: string;
  id: string;
  timestamp: number;
  body: string;
  signature: string;
}

interface SignedBytes extends Omit<Signed, "body"> {
  body_base64: string;
  now: number;
  valid: boolean;
}

const fixture: {
  signing_material: string;
  signatures: Signed[];
  verifications: (Signed & { now: number; valid: boolean })[];
  byte_verifications: SignedBytes[];
} = JSON.parse(
  readFileSync(new URL("../../testdata/standard-webhooks.json", import.meta.url), "utf8"),
);

const headers = (c: Omit<Signed, "body">) => ({
  "webhook-id": c.id,
  "webhook-timestamp": String(c.timestamp),
  "webhook-signature": c.signature,
});

for (const c of fixture.signatures) {
  test(`accepts the signature of ${c.name}`, async () => {
    const parsed = await verifyWebhook(fixture.signing_material, c.body, headers(c), {
      now: c.timestamp,
    });
    assert.deepEqual(parsed, JSON.parse(c.body));
  });
}

for (const c of fixture.verifications) {
  test(`${c.valid ? "accepts" : "refuses"} ${c.name}`, async () => {
    const verify = verifyWebhook(fixture.signing_material, c.body, headers(c), { now: c.now });
    if (c.valid) await verify;
    else await assert.rejects(verify, WebhookVerificationError);
  });
}

test("accepts fetch Headers as well as a plain header object", async () => {
  const [c] = fixture.signatures;
  assert.ok(c);
  await verifyWebhook(fixture.signing_material, c.body, new Headers(headers(c)), {
    now: c.timestamp,
  });
});

test("refuses a request without the signature headers", async () => {
  await assert.rejects(verifyWebhook(fixture.signing_material, "{}", {}), WebhookVerificationError);
});

// The signature covers the bytes as sent, which are decoded only after it holds.
for (const c of fixture.byte_verifications) {
  test(`${c.valid ? "accepts" : "refuses"} as bytes: ${c.name}`, async () => {
    const bytes = Uint8Array.from(Buffer.from(c.body_base64, "base64"));
    const verify = verifyWebhook(fixture.signing_material, bytes, headers(c), { now: c.now });
    if (c.valid) assert.deepEqual(await verify, JSON.parse(new TextDecoder().decode(bytes)));
    else await assert.rejects(verify, WebhookVerificationError);
  });
}

test("one changed byte invalidates a signature over bytes", async () => {
  const c = fixture.byte_verifications.find((v) => v.valid);
  assert.ok(c);
  const bytes = Uint8Array.from(Buffer.from(c.body_base64, "base64"));
  bytes[bytes.length - 3] = (bytes[bytes.length - 3] ?? 0) ^ 1;
  await assert.rejects(
    verifyWebhook(fixture.signing_material, bytes, headers(c), { now: c.now }),
    WebhookVerificationError,
  );
});

test("reads a plain header object whatever the case of its names", async () => {
  // An API gateway event, or headers copied from a log, keep the sender's capitals.
  const [c] = fixture.signatures;
  assert.ok(c);
  const capitalised = {
    "Webhook-Id": c.id,
    "Webhook-Timestamp": String(c.timestamp),
    "Webhook-Signature": c.signature,
  };
  assert.deepEqual(
    await verifyWebhook(fixture.signing_material, c.body, capitalised, { now: c.timestamp }),
    JSON.parse(c.body),
  );
});

test("reads headers from any object with a get method, such as another realm's Headers", async () => {
  const [c] = fixture.signatures;
  assert.ok(c);
  const values = new Map(Object.entries(headers(c)));
  const foreign = { get: (name: string) => values.get(name) ?? null };
  await verifyWebhook(fixture.signing_material, c.body, foreign, {
    now: c.timestamp,
  });
});

test("accepts the right signature among a few that do not match", async () => {
  // As while a secret is rotated: the old secret's signature comes first.
  const [c] = fixture.signatures;
  assert.ok(c);
  const signature = `v1,AAAA v1,${"A".repeat(43)}= ${c.signature}`;
  await verifyWebhook(
    fixture.signing_material,
    c.body,
    { ...headers(c), "webhook-signature": signature },
    { now: c.timestamp },
  );
});

test("refuses more candidate signatures than PingSpan sends, before any HMAC", async () => {
  const [c] = fixture.signatures;
  assert.ok(c);
  // Six candidates, the valid one last: each used to cost an HMAC over the whole body.
  const signature = `${"v1,AAAA ".repeat(5)}${c.signature}`;
  await assert.rejects(
    verifyWebhook(
      fixture.signing_material,
      c.body,
      { ...headers(c), "webhook-signature": signature },
      { now: c.timestamp },
    ),
    (e) => e instanceof WebhookVerificationError && /6 signatures/.test(e.message),
  );
});
