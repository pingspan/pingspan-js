// The client makes message and write ids on a runtime without Web Crypto, as React Native
// is (#502): a send queued while offline gets a UUIDv7 id from the Math.random fallback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ChatClient, MemoryStore } from "../dist/esm/client.js";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("a send without Web Crypto is queued with a UUIDv7 id", async (t) => {
  const crypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  assert.ok(crypto?.configurable);
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
  t.after(() => Object.defineProperty(globalThis, "crypto", crypto));

  const store = new MemoryStore();
  const client = new ChatClient({ token: "t", store });
  const sent = client.conversation("c1").send({ text: "hi" });
  // send() queues the write after its first await, so the store fills a tick later.
  const queued = await (async () => {
    for (let tries = 0; tries < 50; tries++, await sleep(10)) {
      const [write] = await store.writes();
      if (write) return write;
    }
  })();
  assert.match(queued?.id ?? "", UUID_V7);

  await client.discardWrite(queued?.id ?? "");
  await assert.rejects(sent, { code: "write_discarded" });
});
