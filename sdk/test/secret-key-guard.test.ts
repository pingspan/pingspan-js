// The client's guard against server credentials (E-7): a secret key or another server
// credential never leaves a device, whether it is given as a string or answered by the
// token function, and whichever request would carry it.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatClient, SecretKeyInClientError } from "../dist/esm/client.js";
import { useStandInApi } from "./stand-in-api.ts";

const seen: (string | undefined)[] = [];
const api = useStandInApi((req, res) => {
  seen.push(req.headers.authorization);
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"data":[]}');
});

const serverCredentials = ["sk_live_secret", "ac_connection", "cs_session", "ct_environment"];

test("a server credential given as the token is refused at construction", () => {
  for (const token of serverCredentials)
    assert.throws(() => new ChatClient({ token, apiUrl: api.baseUrl }), SecretKeyInClientError);
});

test("a server credential from the token function is refused on REST, never sent", async () => {
  seen.length = 0;
  for (const token of serverCredentials) {
    const client = new ChatClient({ token: async () => token, apiUrl: api.baseUrl });
    await assert.rejects(client.listDevices(), SecretKeyInClientError);
  }
  assert.deepEqual(seen, []);
});
