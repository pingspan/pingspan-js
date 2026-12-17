// What a device does with an AI reply streaming into a conversation: deltas grow
// the message's text in handle.state, joined without overlap by code point; a gap, or a
// reply met in history, asks for the text so far; the agent's status shows while it
// streams; the reply's end clears both; and a member stops it.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ConversationHandle } from "../dist/esm/client.js";
import { LiveReplies } from "../dist/esm/live-replies.js";
import { isStreaming, replyIdOf, toMessage } from "../dist/esm/types.js";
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

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

const streaming = { state: "streaming", finish_reason: null };
const push = (op: string, d: unknown) => world.socket?.push({ op, d });
const delta = (offset: number, text: string) =>
  push("message.delta", { conversation_id: "c_1", message_id: "m_2", offset, text });
const status = (state: string | null, label: string | null = null) =>
  push("agent_status", { conversation_id: "c_1", message_id: "m_2", user_id: "bot", state, label });

/** Answers the client's last `op` frame with `d`, as Core does. */
function answer(op: string, d: unknown, ok = true) {
  const f = world.sent.findLast((x) => x.op === op);
  assert.ok(f, `no ${op} frame sent`);
  world.socket?.push(
    ok ? { op: "reply", ref: f.ref, ok, d } : { op: "reply", ref: f.ref, ok, error: d },
  );
}

/** The text handle.state shows for message m_2. */
function shown(h: ConversationHandle) {
  const row = h.state.get().messages.find((r) => r.kind === "stored" && r.message.id === "m_2");
  return row?.kind === "stored" ? row.message.text : undefined;
}

/** A connected client showing c_1 with message 1, and the reply m_2 just started. */
async function started(t: { after: (fn: () => void) => void }) {
  storeMessage(1);
  const { client } = newClient();
  t.after(() => client.disconnect());
  await client.connect();
  const h = client.conversation("c_1");
  await h.state.start();
  const reply = storeMessage(2, { sender_id: "bot", text: null, stream: streaming });
  push("message.new", reply);
  assert.ok(await until(() => shown(h) !== undefined));
  return { client, h };
}

test("a message's stream maps from the wire, and a server before AI replies gives none", () => {
  const m = toMessage(wireMessage(2, { stream: streaming }) as never);
  assert.deepEqual(m.stream, { state: "streaming", finishReason: null });
  assert.equal(isStreaming(m), true);
  const old = toMessage(wireMessage(1) as never);
  assert.equal(old.stream, null);
  assert.equal(isStreaming(old), false);
  assert.equal(
    replyIdOf({
      conversationId: "cnv_01JDQ3YV2W8F5K1H7M3P9S6D4A",
      id: "msg_01JDQ41C6V3M8X2P7R5T9K4N1B",
    }),
    "rpl_01JDQ3YV2W8F5K1H7M3P9S6D4A01JDQ41C6V3M8X2P7R5T9K4N1B",
  );
});

test("deltas grow the reply's text in the state, trimmed by code point where they overlap", async (t) => {
  const { h } = await started(t);
  const heard: string[] = [];
  h.on("message.delta", (d) => heard.push(`${d.offset}:${d.text}`));
  delta(0, "Hi 👋");
  delta(3, "👋 there"); // repeats the emoji: one code point, two UTF-16 units
  delta(0, "Hi"); // all held already
  assert.ok(await until(() => shown(h) === "Hi 👋 there"), `shown ${shown(h)}`);
  assert.deepEqual(heard, ["0:Hi 👋", "4: there"]);
  // Starts at 0 with nothing to sync: the start came live.
  assert.equal(
    world.sent.some((f) => f.op === "reply_sync"),
    false,
  );
});

test("a gap in the offsets asks for the text so far, which replaces what was held", async (t) => {
  const { h } = await started(t);
  delta(0, "Hello");
  delta(9, "lost"); // 5..9 never came
  delta(12, "more"); // one sync at a time
  assert.ok(await until(() => world.sent.some((f) => f.op === "reply_sync")));
  await wait(10);
  assert.equal(world.sent.filter((f) => f.op === "reply_sync").length, 1);
  assert.deepEqual(world.sent.findLast((f) => f.op === "reply_sync")?.d, {
    reply_id: replyIdOf({ conversationId: "c_1", id: "m_2" }),
  });
  answer("reply_sync", {
    reply_id: "r",
    state: "streaming",
    conversation_id: "c_1",
    message_id: "m_2",
    text: "Hello world, more",
    length: 17,
    status: { state: "writing", label: null },
  });
  assert.ok(await until(() => shown(h) === "Hello world, more"), `shown ${shown(h)}`);
  delta(17, "!");
  assert.ok(await until(() => shown(h) === "Hello world, more!"));
  assert.deepEqual(
    h.state.get().agents.map((a) => `${a.userId} ${a.state}`),
    ["bot writing"],
  );
});

test("the agent's status shows while the reply streams, and its end clears status and live text", async (t) => {
  const { h } = await started(t);
  status("tool", "Searching flights");
  delta(0, "Three flights");
  assert.ok(await until(() => h.state.get().agents.length === 1));
  assert.deepEqual(h.state.get().agents, [
    {
      conversationId: "c_1",
      messageId: "m_2",
      userId: "bot",
      state: "tool",
      label: "Searching flights",
    },
  ]);
  const ended = storeMessage(2, {
    version: 3,
    sender_id: "bot",
    text: "Three flights found",
    stream: { state: "done", finish_reason: "done" },
  });
  push("message.updated", ended);
  assert.ok(await until(() => shown(h) === "Three flights found"), `shown ${shown(h)}`);
  assert.deepEqual(h.state.get().agents, []);
  // A delta or status sent before the end, arriving after it, changes nothing.
  delta(13, " late");
  status("writing");
  await wait(10);
  assert.equal(shown(h), "Three flights found");
  assert.deepEqual(h.state.get().agents, []);
  assert.equal(
    world.sent.some((f) => f.op === "reply_sync"),
    false,
  );
});

test("a reply still streaming that comes from history is synced, and one that ended meanwhile is applied", async (t) => {
  storeMessage(1);
  storeMessage(2, { sender_id: "bot", text: null, stream: streaming });
  const { client } = newClient();
  t.after(() => client.disconnect());
  await client.connect();
  const h = client.conversation("c_1");
  await h.state.start();
  assert.ok(await until(() => world.sent.some((f) => f.op === "reply_sync")));
  answer("reply_sync", {
    reply_id: "r",
    state: "done",
    message: wireMessage(2, {
      version: 3,
      sender_id: "bot",
      text: "All done",
      stream: { state: "done", finish_reason: "done" },
    }),
  });
  assert.ok(await until(() => shown(h) === "All done"), `shown ${shown(h)}`);
});

test("stopReply sends stop_reply and resolves with the stopped message", async (t) => {
  const { h } = await started(t);
  delta(0, "Partial");
  const stopped = h.stopReply("m_2");
  assert.ok(await until(() => world.sent.some((f) => f.op === "stop_reply")));
  const ended = wireMessage(2, {
    version: 3,
    sender_id: "bot",
    text: "Partial",
    stream: { state: "done", finish_reason: "stopped" },
  });
  answer("stop_reply", { reply_id: "r", message: ended });
  const m = await stopped;
  assert.deepEqual(m.stream, { state: "done", finishReason: "stopped" });
  assert.ok(await until(() => h.state.get().messages.at(-1)?.kind === "stored"));
  assert.equal(shown(h), "Partial");
});

test("stopReply on a reply that already ended resolves with how it ended", async (t) => {
  const { h } = await started(t);
  world.route = (method, url) =>
    method === "GET" && url.pathname.startsWith("/v1/replies/")
      ? new Response(
          JSON.stringify({
            reply_id: "r",
            state: "done",
            message: wireMessage(2, {
              version: 3,
              sender_id: "bot",
              text: "Finished",
              stream: { state: "done", finish_reason: "done" },
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      : undefined;
  const stopped = h.stopReply("m_2");
  assert.ok(await until(() => world.sent.some((f) => f.op === "stop_reply")));
  answer(
    "stop_reply",
    { code: "reply_ended", message: "The reply has ended.", status: 409 },
    false,
  );
  const m = await stopped;
  assert.equal(m.text, "Finished");
  assert.equal(m.stream?.finishReason, "done");
});

test("a reconnect asks for the text so far of every reply still streaming", async (t) => {
  const { client, h } = await started(t);
  delta(0, "Before");
  status("writing");
  world.socket?.drop();
  client.reconnectNow();
  assert.ok(await until(() => world.sent.some((f) => f.op === "reply_sync"), 1_000));
  answer("reply_sync", {
    reply_id: "r",
    state: "streaming",
    conversation_id: "c_1",
    message_id: "m_2",
    text: "Before and after",
    length: 16,
    status: { state: "tool", label: "Booking" },
  });
  assert.ok(await until(() => shown(h) === "Before and after"), `shown ${shown(h)}`);
  assert.ok(await until(() => h.state.get().agents[0]?.label === "Booking"));
});

test("a conversation that closes clears the agent's status but keeps the text until the reply's end", async (t) => {
  const { h } = await started(t);
  delta(0, "Three flights");
  status("writing");
  assert.ok(await until(() => h.state.get().agents.length === 1));
  push("conversation.updated", { ...world.convo, state: "frozen" });
  assert.ok(await until(() => h.state.get().agents.length === 0));
  assert.equal(shown(h), "Three flights");
});

test("a stop whose connection drops before the answer fails as offline and is not sent again", async (t) => {
  const { client, h } = await started(t);
  const stopped = h.stopReply("m_2");
  assert.ok(await until(() => world.sent.some((f) => f.op === "stop_reply")));
  world.socket?.drop();
  await assert.rejects(stopped, (e: unknown) => (e as { code?: string }).code === "offline");
  client.reconnectNow();
  assert.ok(await until(() => client.state === "connected", 1_000));
  await wait(20);
  assert.equal(world.sent.filter((f) => f.op === "stop_reply").length, 1);
});

test("replies forgotten at a history reset are held again, not taken for ended", () => {
  const live = new LiveReplies();
  live.start("m_2", "bot");
  live.status({
    conversationId: "c_1",
    messageId: "m_2",
    userId: "bot",
    state: "writing",
    label: null,
  });
  assert.deepEqual(live.clear(), ["m_2"]);
  assert.deepEqual(live.statuses(), []);
  assert.equal(live.start("m_2", "bot"), true);
  live.end("m_2");
  assert.equal(live.start("m_2", "bot"), false, "an ended reply is not held again");
});
