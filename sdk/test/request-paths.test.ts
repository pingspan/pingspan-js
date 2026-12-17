// Ids in request paths (E-1): every id is one encoded path segment, so an id taken from
// outside, such as a request to your backend, can never send the secret key's request to
// another resource; an id URLs would read as no segment or a step up is refused before
// anything is sent. Also: a base URL with a trailing slash still reaches the API's paths.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatError, ChatServer } from "../dist/esm/server.js";
import { useRecordingApi } from "./stand-in-api.ts";

const { api, seen } = useRecordingApi(() => [200, {}]);
const server = () => new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl, maxRetries: 0 });

test("an id with slashes, dots and a query stays inside its own segment", async () => {
  await server().conversations.delete("cnv_x/../../users/victim?");
  // Only the path matters here: the stand-in's empty answer is no message.
  await server()
    .messages.delete("cnv_1", "../../users/victim#")
    .catch(() => undefined);
  await server().mediaServices.delete("../api_keys" as "cloudflare_images");
  assert.deepEqual(
    seen.map((r) => `${r.method} ${r.url}`),
    [
      "DELETE /v1/conversations/cnv_x%2F..%2F..%2Fusers%2Fvictim%3F",
      "DELETE /v1/conversations/cnv_1/messages/..%2F..%2Fusers%2Fvictim%23",
      "DELETE /v1/media_services/..%2Fapi_keys",
    ],
  );
});

test("an id that is empty, '.' or '..' is refused and nothing is sent", async () => {
  for (const id of ["", ".", ".."]) {
    await assert.rejects(
      server().users.delete(id),
      (e) => e instanceof ChatError && e.code === "invalid_request" && !e.mayHaveApplied,
    );
    await assert.rejects(server().messages.get("cnv_1", id), ChatError);
  }
  assert.deepEqual(seen, []);
});

test("a base URL with a trailing slash reaches the same paths", async () => {
  await new ChatServer({ apiKey: "sk_test", baseUrl: `${api.baseUrl}/` }).users.delete("u1");
  assert.deepEqual(
    seen.map((r) => r.url),
    ["/v1/users/u1"],
  );
});
