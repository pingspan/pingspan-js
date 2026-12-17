// Releasing conversation handles (B-7): the client keeps every handle it gave out
// until release(), so a long session that opens many conversations keeps its memory only
// with it; retain() holds a handle while a screen shows it, as the React hooks do.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { MemoryStore } from "../dist/esm/store.js";
import {
  install,
  newClient,
  resetWorld,
  storeMessage,
  until,
  wait,
  world,
} from "./stand-in-world.ts";

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

/** A connected client with c_1's handle loaded; `got` lists the seqs it emits. */
async function loaded(store = new MemoryStore()) {
  storeMessage(1);
  const { client } = newClient(store);
  await client.connect();
  const h = client.conversation("c_1");
  const got: number[] = [];
  h.on("message.new", (m) => got.push(m.seq));
  await h.load();
  return { client, h, got };
}

test("a released handle hears nothing more, and the next conversation() gives a new one", async () => {
  const { client, h, got } = await loaded();
  try {
    h.release();
    const next = client.conversation("c_1");
    assert.notEqual(next, h, "the client let go of the released handle");
    const nextGot: number[] = [];
    next.on("message.new", (m) => nextGot.push(m.seq));
    await next.load();
    world.socket?.push({ op: "message.new", d: storeMessage(2) });
    assert.ok(await until(() => nextGot.includes(2)), "the new handle hears the conversation");
    assert.deepEqual(got, [], "the released handle heard nothing");
  } finally {
    await client.disconnect();
  }
});

test("release() frees a handle only once its last use ends", async () => {
  const { client, h } = await loaded();
  try {
    const first = h.retain();
    const second = h.retain();
    h.release();
    first();
    first(); // ending a use twice ends it once
    assert.equal(client.conversation("c_1"), h, "a use still holds the handle");
    second();
    assert.notEqual(client.conversation("c_1"), h, "the last use's end freed it");
  } finally {
    await client.disconnect();
  }
});

test("a use of a freed handle opens it again and catches up on what it missed", async () => {
  const { client, h, got } = await loaded();
  try {
    h.release();
    storeMessage(2); // sent while the handle was freed: no push reaches it
    const end = h.retain();
    assert.equal(client.conversation("c_1"), h, "the handle is the conversation's again");
    assert.ok(await until(() => got.includes(2)), "the catch-up emitted the missed message");
    world.socket?.push({ op: "message.new", d: storeMessage(3) });
    assert.ok(await until(() => got.includes(3)), "live messages reach it again");
    end();
  } finally {
    await client.disconnect();
  }
});

test("a freed handle opened again learns the conversation was deleted meanwhile", async () => {
  const { client, h } = await loaded();
  try {
    let deleted = false;
    h.on("conversation.deleted", () => {
      deleted = true;
    });
    h.release();
    // Deleted while the handle was freed: its conversation.deleted frame reached no one.
    world.route = (method, url) =>
      method === "GET" && url.pathname === "/v1/conversations/c_1"
        ? new Response(JSON.stringify({ error: { code: "not_found", message: "gone" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          })
        : undefined;
    const end = h.retain();
    assert.ok(await until(() => deleted), "the handle read the conversation again");
    end();
  } finally {
    await client.disconnect();
  }
});

test("a handle released with a send in flight stays until the send's outcome reaches it", async () => {
  const { client, h } = await loaded();
  world.answerSend = null;
  try {
    const sent: string[] = [];
    h.on("message.sent", ({ clientMessageId }) => sent.push(clientMessageId));
    const send = h.send({ text: "hi", clientMessageId: "cm_me" });
    assert.ok(await until(() => world.sent.some((f) => f.op === "send")));
    h.release();
    assert.equal(client.conversation("c_1"), h, "the send's outcome still has to reach it");
    const frame = world.sent.find((f) => f.op === "send");
    world.socket?.push({
      op: "reply",
      ref: frame?.ref,
      ok: true,
      d: storeMessage(2, { client_message_id: "cm_me" }),
    });
    await send;
    assert.deepEqual(sent, ["cm_me"], "the released handle told the send went out");
    assert.ok(await until(() => client.conversation("c_1") !== h), "the settled send freed it");
    const next = client.conversation("c_1");
    assert.deepEqual(
      (await next.stored()).map((m) => m.seq),
      [1, 2],
      "the sent message was saved before the handle was freed",
    );
  } finally {
    await client.disconnect();
  }
});

test("sign-out waits for a released handle's save before it clears the store", async () => {
  const order: string[] = [];
  class SlowSaves extends MemoryStore {
    override async saveMessages(ms: Parameters<MemoryStore["saveMessages"]>[0]) {
      if (ms.some((m) => m.seq === 2)) {
        await wait(20);
        order.push("saved");
      }
      return super.saveMessages(ms);
    }
    override async clear() {
      order.push("cleared");
      return super.clear();
    }
  }
  const { client, h, got } = await loaded(new SlowSaves());
  world.socket?.push({ op: "message.new", d: storeMessage(2) });
  assert.ok(await until(() => got.includes(2)));
  h.release();
  await client.signOut();
  assert.deepEqual(
    order,
    ["saved", "cleared"],
    "the old user's message did not land after the clear",
  );
});
