// Unit tests for which refusals a retry can get past: a 429 over a send limit passes once
// its wait ends, so the retries and the write queue keep the send; one while the
// organization is at its monthly limit lasts until an owner raises it, and an upload past
// the environment's storage until files are removed, so they do not.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatError } from "../dist/esm/client.js";

test("a send over a user's send limit is retried after its wait", () => {
  assert.equal(
    new ChatError("over", "send_limit_exceeded", 429, null, null, false, 30_000).retryable,
    true,
  );
});

test("a send while the organization is at its monthly or test limit is not retried", () => {
  assert.equal(new ChatError("paused", "usage_limit_reached", 429).retryable, false);
  assert.equal(new ChatError("paused", "test_limit_reached", 429).retryable, false);
});

test("an upload past the environment's storage is not retried", () => {
  assert.equal(new ChatError("full", "storage_limit_reached", 429).retryable, false);
});
