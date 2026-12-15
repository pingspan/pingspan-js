// The server client's credential function, which the command line uses to mint short
// environment tokens: read before each request, a failure to get one is retried as a
// network error since nothing was sent, and an API error minting it passes as it is.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatError, ChatServer } from "../dist/esm/server.js";
import { useStandInApi } from "./stand-in-api.ts";

const seen: (string | undefined)[] = [];
const api = useStandInApi((req, res) => {
  seen.push(req.headers.authorization);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "0193b6a0-7c2e-7c4a-9a51-2f3c4d5e6f70", mode: "test" }));
});

test("the credential function is read for each request", async () => {
  seen.length = 0;
  let n = 0;
  const chat = new ChatServer({ apiKey: async () => `ct_token${++n}`, baseUrl: api.baseUrl });
  await chat.environment.get();
  await chat.environment.get();
  assert.deepEqual(seen, ["Bearer ct_token1", "Bearer ct_token2"]);
});

test("a credential that fails for a moment is retried, with nothing sent", async () => {
  seen.length = 0;
  let n = 0;
  const chat = new ChatServer({
    apiKey: async () => {
      if (++n === 1) throw new Error("token endpoint down");
      return "ct_token";
    },
    baseUrl: api.baseUrl,
  });
  await chat.environment.get();
  assert.deepEqual(seen, ["Bearer ct_token"]);
});

test("an API error minting the credential fails the call as it is", async () => {
  seen.length = 0;
  const ended = new ChatError("The sign-in ended.", "unauthenticated", 401);
  const chat = new ChatServer({
    apiKey: async () => {
      throw ended;
    },
    baseUrl: api.baseUrl,
  });
  await assert.rejects(chat.environment.get(), (e) => e === ended);
  assert.deepEqual(seen, []);
});
