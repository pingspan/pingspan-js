// Unit test for the tools a read-only agent connection gets (issue #441): only those
// marked readOnlyHint, and every tool for a read-and-write caller.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChatServer } from "@pingspan/sdk/server";
import { Docs } from "../dist/docs.js";
import { createServer } from "../dist/server.js";

async function tools(readOnly: boolean) {
  const chat = new ChatServer({ apiKey: "sk_test_unit", baseUrl: "http://127.0.0.1:9/v1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer(chat, new Docs(), { readOnly });
  const client = new Client({ name: "unit", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools: listed } = await client.listTools();
  await client.close();
  return listed;
}

test("a read-only connection gets only the tools that read", async () => {
  const all = await tools(false);
  const reads = await tools(true);
  assert.ok(reads.length > 0);
  assert.ok(reads.length < all.length);
  assert.deepEqual(
    reads.map((tool) => tool.name),
    all.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name),
  );
  assert.ok(!reads.some((tool) => tool.name === "messages_send"));
  assert.ok(reads.some((tool) => tool.name === "users_get"));
});
