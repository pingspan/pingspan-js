// A listener is app code. One that throws must not stop the SDK's own work or the
// listeners after it; its error is still reported as uncaught (src/listeners.ts).
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Inbox } from "../dist/esm/inbox.js";
import { State } from "../dist/esm/state.js";
import { LongPollSocket } from "../dist/esm/transport.js";
import { reportedErrors } from "./reported-errors.ts";
import { useStandInApi } from "./stand-in-api.ts";
import {
  install,
  newClient,
  resetWorld,
  storeMessage,
  until,
  wait,
  wireMessage,
  world,
} from "./stand-in-world.ts";
import { wireConversation } from "./wire-conversation.ts";

const boom = () => {
  throw new Error("app bug");
};

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

test("a connection.changed listener that throws on connected still lets connect() finish its welcome", async () => {
  const { client } = newClient();
  client.on("connection.changed", (s) => {
    if (s === "connected") boom();
  });
  const errors = await reportedErrors(async () => {
    // A frame made offline, which the welcome must send.
    const read = client.sendFrame("read", { conversation_id: "c_1", seq: 1 });
    void read.catch(() => undefined);
    await client.connect();
    assert.ok(
      world.sent.some((f) => f.op === "read"),
      "the offline frame went out after welcome",
    );
  });
  assert.equal(errors.length, 1);
  await client.disconnect();
});

test("a connection.changed listener that throws on offline does not stop the reconnect", async () => {
  const { client } = newClient();
  await client.connect();
  let armed = true;
  client.on("connection.changed", (s) => {
    if (s === "offline" && armed) boom();
  });
  const errors = await reportedErrors(async () => {
    world.socket?.drop();
    assert.ok(await until(() => client.state === "connected", 3_000), "the client reconnected");
  });
  armed = false;
  assert.equal(errors.length, 1);
  assert.equal(world.sockets.length, 2);
  await client.disconnect();
});

test("a message.new listener that throws leaves the message for later listeners, the state and the store", async () => {
  storeMessage(1);
  const { client, store } = newClient();
  await client.connect();
  const h = client.conversation("c_1");
  h.on("message.new", (m) => {
    if (m.seq === 2) boom();
  });
  await h.state.start();
  const seen: number[] = [];
  h.on("message.new", (m) => seen.push(m.seq));
  const errors = await reportedErrors(async () => {
    world.socket?.push({ op: "message.new", d: storeMessage(2) });
    assert.ok(await until(() => seen.includes(2)));
    await wait(20);
  });
  assert.equal(errors.length, 1);
  assert.ok(h.state.get().messages.some((r) => r.key === "m_2"));
  assert.ok(
    (await store.messages("c_1", 50)).some((m) => m.seq === 2),
    "the store holds seq 2",
  );
  await client.disconnect();
});

test("a message.pending listener that throws neither fails the send nor stops the queue", async () => {
  storeMessage(1);
  const { client } = newClient();
  world.answerSend = (d) =>
    wireMessage(2, { version: 2, client_message_id: d.client_message_id, sender_id: "me" });
  await client.connect();
  const h = client.conversation("c_1");
  await h.load();
  h.on("message.pending", boom);
  const errors = await reportedErrors(async () => {
    const sent = await h.send({ text: "hello", clientMessageId: "cm_x" });
    assert.equal(sent.seq, 2);
  });
  assert.ok(errors.length >= 2, "queued and sending were both reported");
  assert.deepEqual(await h.writes(), []);
  await client.disconnect();
});

test("an inbox changed listener that throws during a reset sync keeps every entry", async () => {
  const entry = (id: string, seq: number) => ({
    conversation: wireConversation(id),
    inbox_seq: seq,
    last_activity_at: `2026-12-09T12:00:0${seq}Z`,
  });
  let reset = false;
  const inbox = new Inbox({
    rest: async () => ({
      data: [entry("cnv_a", 1), entry("cnv_b", 2), entry("cnv_c", 3)],
      has_more: false,
      inbox_seq: 3,
      epoch: reset ? "e2" : "e1",
      reset,
    }),
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {} },
  } as never);
  await inbox.start();
  inbox.on("changed", boom);
  reset = true;
  const errors = await reportedErrors(() => inbox.sync());
  assert.ok(errors.length > 0);
  assert.equal(inbox.entries().length, 3);
  assert.equal(inbox.inboxSeq, 3);
});

test("a State subscriber that throws does not keep the others from hearing the change", async () => {
  let value = 1;
  const state = new State(() => value);
  state.get();
  state.subscribe(boom);
  let heard = 0;
  state.subscribe(() => heard++);
  const errors = await reportedErrors(async () => {
    value = 2;
    state.changed();
    await wait(5);
  });
  assert.equal(heard, 1);
  assert.equal(errors.length, 1);
});

let polls = 0;
const api = useStandInApi((req, res) => {
  const url = new URL(req.url ?? "", "http://x");
  if (req.method === "POST") {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ session_id: "lps_1", hold_ms: 20 }));
    return;
  }
  if (req.method === "GET") {
    polls++;
    const at = Number(url.searchParams.get("after")) + 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ frames: [{ op: "typing", n: at }], position: at }));
    return;
  }
  res.writeHead(204).end();
});

test("a long-poll message handler that throws does not stop the polling", async () => {
  // The long-poll session talks to the stand-in API, not the scripted world.
  restore();
  restore = () => {};
  const s = new LongPollSocket(`${api.baseUrl}/realtime`, "t");
  let delivered = 0;
  s.onmessage = () => {
    delivered++;
    if (delivered === 2) boom();
  };
  const errors = await reportedErrors(async () => {
    assert.ok(await until(() => delivered >= 4, 2_000), "frames after the throw still arrive");
  });
  s.close();
  await wait(50);
  assert.equal(errors.length, 1);
  assert.ok(polls >= 4);
});
