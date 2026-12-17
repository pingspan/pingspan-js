// What the client does with each frame Core pushes (A-14): it routes each to the
// conversation it names, ignores what it does not know, waits the pause a `reconnect`
// frame asks for, and says the app's state again on every new connection.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ConversationHandle } from "../dist/esm/client.js";
import {
  install,
  newClient,
  resetWorld,
  storeMessage,
  until,
  wait,
  world,
} from "./stand-in-world.ts";
import { wireConversation } from "./wire-conversation.ts";

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

const push = (op: string, d: unknown) => world.socket?.push({ op, d });

/** Every event `h` emits, as "<event> <detail>". */
function heard(h: ConversationHandle) {
  const got: string[] = [];
  h.on("typing", (t) => got.push(`typing ${t.userId} ${t.state}`));
  h.on("member.read", (r) => got.push(`read ${r.userId} ${r.seq}`));
  h.on("member.delivered", (r) => got.push(`delivered ${r.userId} ${r.seq}`));
  h.on("conversation.updated", (c) => got.push(`updated ${c.state}`));
  h.on("conversation.deleted", (d) => got.push(`deleted ${d.conversationId}`));
  return got;
}

test("each frame reaches the conversation it names, and only that one", async (t) => {
  storeMessage(1);
  const { client } = newClient();
  t.after(() => client.disconnect());
  await client.connect();
  const h = client.conversation("c_1");
  const other = client.conversation("c_2");
  await h.load();
  const got = heard(h);
  const elsewhere = heard(other);
  push("typing", { conversation_id: "c_1", user_id: "u_2", state: "start" });
  push("typing", { conversation_id: "c_1", user_id: "u_2", state: "paused" }); // a newer state
  push("member.read", { conversation_id: "c_1", user_id: "u_2", seq: 1 });
  push("member.delivered", { conversation_id: "c_1", user_id: "u_2", seq: 1 });
  push("conversation.updated", { ...wireConversation("c_1"), state: "frozen" });
  push("some.future.op", { conversation_id: "c_1" });
  push("conversation.deleted", { conversation_id: "c_1" });
  assert.ok(await until(() => got.length >= 6), `got ${got}`);
  await wait(10);
  assert.deepEqual(got, [
    "typing u_2 start",
    "read u_2 1",
    "delivered u_2 1",
    // A frozen conversation takes no typing: the start ends on its own.
    "typing u_2 stop",
    "updated frozen",
    "deleted c_1",
  ]);
  assert.deepEqual(elsewhere, []);
});

test("a reconnect frame's pause is waited out before the client opens again", async (t) => {
  t.mock.method(Math, "random", () => 0); // no backoff of its own
  const { client } = newClient();
  t.after(() => client.disconnect());
  await client.connect();
  push("reconnect", { reason: "draining", retry_after_ms: 300 });
  world.socket?.drop();
  await wait(150);
  assert.equal(world.sockets.length, 1, "opened again before the pause ended");
  assert.ok(await until(() => world.sockets.length === 2, 1_000));
});

test("a new connection is told the app is in the background, as the app last said", async (t) => {
  const { client } = newClient();
  t.after(() => client.disconnect());
  await client.connect();
  client.setAppState("background");
  world.socket?.drop();
  client.reconnectNow();
  assert.ok(await until(() => world.sockets.length === 2 && client.state === "connected", 1_000));
  const second = world.sent.slice(world.sent.findLastIndex((f) => f.op === "hello"));
  assert.deepEqual(
    second.filter((f) => f.op === "app_state").map((f) => f.d),
    [{ state: "background" }],
  );
});
