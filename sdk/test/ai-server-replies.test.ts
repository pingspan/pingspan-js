// chat.ai.reply against a stand-in that keeps a reply as Core's reply process
// does: text by code point offsets, trimmed repeats, offset_gap, reply_ended once stopped.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
// Through the build: the source imports its siblings by their .js names.
import { ChatError, ChatServer, type ReplyChunk, toWebhookEvent } from "../dist/esm/server.js";
import { readRequest, type SeenRequest, useStandInApi } from "./stand-in-api.ts";

const REPLY = "rpl_1";
/** The most a reply holds, in code points, as PingSpan refuses past it. */
const LIMIT = 20_000;

interface ReplyState {
  text: string[];
  ended: "done" | "stopped" | null;
  /** Calls to fail before handling them, by path suffix. */
  faults: { path: string; status: number; code?: string; applied?: boolean }[];
  /** Drops the next part as if it were lost after its answer. */
  loseNextPart: boolean;
  /** The reply was started before, by an earlier run: a start answers 200. */
  startedBefore: boolean;
}
let reply: ReplyState;
let seen: SeenRequest[];

const message = () => ({
  id: "msg_1",
  conversation_id: "cnv_1",
  seq: 1,
  version: 1,
  client_message_id: "c1",
  sender_id: "concierge",
  type: "text",
  text: reply.text.join(""),
  attachments: [],
  parent_message_id: null,
  metadata: {},
  mentioned_user_ids: [],
  mention_all: false,
  moderation: "allowed",
  moderation_skipped: false,
  created_at: "2026-12-16T00:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  stream: { state: reply.ended ? "done" : "streaming", finish_reason: reply.ended },
});

const api = useStandInApi(async (req, res) => {
  const r = await readRequest(req);
  seen.push(r);
  const answer = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const refuse = (status: number, code: string) =>
    answer(status, { error: { code, message: code } });
  const fault = reply.faults.findIndex((f) => r.url.endsWith(f.path));
  const f = reply.faults[fault];
  if (f && !f.applied) {
    reply.faults.splice(fault, 1);
    return refuse(f.status, f.code ?? "internal");
  }
  if (r.url.endsWith("/replies") && r.method === "POST")
    return answer(reply.startedBefore ? 200 : 201, { reply_id: REPLY, message: message() });
  if (r.method === "GET")
    return answer(200, {
      reply_id: REPLY,
      ...(reply.ended
        ? { state: "done", message: message() }
        : { state: "streaming", text: reply.text.join(""), length: reply.text.length }),
    });
  if (r.url.endsWith("/stop")) {
    if (!reply.ended) reply.ended = "stopped";
    return answer(200, { reply_id: REPLY, message: message() });
  }
  if (reply.ended) return refuse(409, "reply_ended");
  if (r.url.endsWith("/parts")) {
    const { offset, text } = JSON.parse(r.body) as { offset: number; text: string };
    if (offset > reply.text.length) return refuse(409, "offset_gap");
    const fresh = [...text].slice(reply.text.length - offset);
    if (reply.text.length + fresh.length > LIMIT) return refuse(413, "reply_too_long");
    const held = reply.text.length;
    if (!reply.loseNextPart) reply.text.push(...fresh);
    reply.loseNextPart = false;
    // The answer a lost part would have had.
    const length = held + fresh.length;
    if (f?.applied) {
      reply.faults.splice(fault, 1);
      return refuse(f.status, f.code ?? "internal");
    }
    return answer(200, { reply_id: REPLY, length });
  }
  if (r.url.endsWith("/status")) {
    const body = JSON.parse(r.body) as { state: string; label?: string };
    return answer(200, { reply_id: REPLY, state: body.state, label: body.label ?? null });
  }
  if (r.url.endsWith("/finish")) {
    reply.ended = "done";
    return answer(200, { reply_id: REPLY, message: message() });
  }
  refuse(404, "not_found");
});

beforeEach(() => {
  reply = { text: [], ended: null, faults: [], loseNextPart: false, startedBefore: false };
  seen = [];
});

const chat = () => new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl, timeoutMs: 2000 });
const calls = (suffix: string) => seen.filter((r) => r.url.endsWith(suffix));
const bodies = (suffix: string) => calls(suffix).map((r) => JSON.parse(r.body) as unknown);

/** Yields `chunks`, waiting `ms` before each. */
async function* paced(chunks: ReplyChunk[], ms = 0): AsyncGenerator<ReplyChunk> {
  for (const c of chunks) {
    if (ms) await delay(ms);
    yield c;
  }
}

test("streams the text in batched parts by code point and stores it once", async () => {
  const tokens = ["Fly ", "🛫 to ", "Lis", "bon", " ✈️", " on Sat"];
  const done = await chat().ai.reply("cnv_1", paced(tokens, 60), {
    as: "concierge",
    clientMessageId: "c1",
    parentMessageId: "msg_0",
  });
  assert.equal(done.message.text, tokens.join(""));
  assert.equal(done.finishReason, "done");
  assert.equal(done.truncated, false);
  assert.deepEqual(bodies("/replies")[0], {
    sender_id: "concierge",
    client_message_id: "c1",
    parent_message_id: "msg_0",
  });
  const parts = bodies("/parts") as { offset: number; text: string }[];
  assert.ok(parts.length < tokens.length, `${parts.length} parts for ${tokens.length} tokens`);
  // Each part starts where the text before it ends, counted in code points.
  let offset = 0;
  for (const p of parts) {
    assert.equal(p.offset, offset);
    offset += [...p.text].length;
  }
  assert.equal(calls("/finish").length, 1);
});

test("a surrogate pair split across two chunks is sent whole", async () => {
  const [high, low] = ["😀".charAt(0), "😀".charAt(1)];
  const done = await chat().ai.reply("cnv_1", paced(["a", high, low, "b"], 250), {
    as: "concierge",
  });
  assert.equal(done.message.text, "a😀b");
  for (const p of bodies("/parts") as { text: string }[]) assert.ok(p.text.isWellFormed());
});

test("sends a tool status after the text before it, then writing when text resumes", async () => {
  await chat().ai.reply(
    "cnv_1",
    paced(
      ["Let me look. ", { type: "status", state: "tool", label: "Searching flights" }, "Found 3."],
      250,
    ),
    { as: "concierge" },
  );
  const order = seen
    .filter((r) => r.url.endsWith("/parts") || r.url.endsWith("/status"))
    .map((r) => JSON.parse(r.body) as { text?: string; state?: string; label?: string });
  assert.deepEqual(order, [
    { offset: 0, text: "Let me look. " },
    { state: "tool", label: "Searching flights" },
    { state: "writing" },
    { offset: 13, text: "Found 3." },
  ]);
});

test("a stop seen on a part aborts the model and answers the stopped reply", async () => {
  let aborted = false;
  const done = await chat().ai.reply(
    "cnv_1",
    async function* (signal) {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      yield "Here are ";
      await delay(250);
      reply.ended = "stopped";
      yield "three flights";
      await delay(250);
      yield "never sent";
    },
    { as: "concierge" },
  );
  assert.ok(aborted);
  assert.equal(done.finishReason, "stopped");
  assert.equal(done.message.text, "Here are ");
  assert.equal(calls("/finish").length, 0);
});

test("handleStopped ends a reply whose model is silent, without waiting for a call", async () => {
  const server = chat();
  let signal: AbortSignal | undefined;
  const running = server.ai.reply(
    "cnv_1",
    async function* (s) {
      signal = s;
      await delay(60_000, undefined, { signal: s });
      yield "never";
    },
    { as: "concierge" },
  );
  await delay(100);
  reply.ended = "stopped";
  const event = toWebhookEvent({
    id: "evt_1",
    type: "message.stream_stopped",
    created_at: "2026-12-16T00:00:00Z",
    data: { reply_id: REPLY, message: message(), stopped_by: "u1" },
  });
  assert.equal(event?.type, "message.stream_stopped");
  if (event?.type !== "message.stream_stopped") return;
  assert.equal(server.ai.handleStopped(event), true);
  const done = await running;
  assert.equal(signal?.aborted, true);
  assert.equal(done.finishReason, "stopped");
  // Not streaming any more: a second delivery of the event finds nothing to stop.
  assert.equal(server.ai.handleStopped(event), false);
});

test("an offset_gap resends the text from what PingSpan holds", async () => {
  reply.loseNextPart = true;
  const done = await chat().ai.reply("cnv_1", paced(["one ", "two ", "three"], 250), {
    as: "concierge",
  });
  assert.equal(done.message.text, "one two three");
  assert.equal(seen.filter((r) => r.method === "GET").length, 1);
});

test("a part whose answer was lost is retried without repeating its text", async () => {
  reply.faults.push({ path: "/parts", status: 503, applied: true });
  const done = await chat().ai.reply("cnv_1", paced(["no ", "repeats"], 250), { as: "concierge" });
  assert.equal(done.message.text, "no repeats");
});

test("a source that throws sets status error, keeps the text so far and rethrows", async () => {
  const boom = new Error("model overloaded");
  await assert.rejects(
    chat().ai.reply(
      "cnv_1",
      (async function* () {
        yield "Partial";
        throw boom;
      })(),
      { as: "concierge" },
    ),
    (e) => e === boom,
  );
  assert.deepEqual(bodies("/status"), [{ state: "error" }]);
  assert.equal(calls("/finish").length, 1);
  assert.equal(reply.text.join(""), "Partial");
});

test("text past the reply's limit finishes the reply truncated and aborts the model", async () => {
  let aborted = false;
  const done = await chat().ai.reply(
    "cnv_1",
    async function* (signal) {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      for (;;) {
        yield "x".repeat(7_000);
        await delay(220);
      }
    },
    { as: "concierge" },
  );
  assert.ok(aborted);
  assert.equal(done.truncated, true);
  assert.equal(done.finishReason, "done");
  // The last part takes only the room left, so every character that fits is kept.
  assert.equal(done.message.text.length, LIMIT);
});

test("a retried start of a reply that ended answers it without running the model", async () => {
  reply = { ...reply, startedBefore: true, ended: "done", text: [..."Stored answer"] };
  let ran = false;
  const done = await chat().ai.reply(
    "cnv_1",
    async function* () {
      ran = true;
      yield "a second answer";
    },
    { as: "concierge", clientMessageId: "c1" },
  );
  assert.equal(ran, false);
  assert.equal(done.message.text, "Stored answer");
  assert.equal(calls("/parts").length, 0);
});

test("a retried start of a reply another run is streaming is refused, not spliced", async () => {
  reply = { ...reply, startedBefore: true, text: [..."The first run's "] };
  await assert.rejects(
    chat().ai.reply("cnv_1", paced(["a different answer"]), {
      as: "concierge",
      clientMessageId: "c1",
    }),
    (e) => e instanceof ChatError && e.code === "reply_streaming",
  );
  assert.equal(calls("/parts").length, 0);
  assert.equal(reply.text.join(""), "The first run's ");
});

test("the caller's signal stops the reply and rejects with aborted", async () => {
  const cancel = new AbortController();
  const running = chat().ai.reply("cnv_1", paced(["a", "b", "c"], 200), {
    as: "concierge",
    signal: cancel.signal,
  });
  await delay(250);
  cancel.abort();
  await assert.rejects(running, (e) => e instanceof ChatError && e.code === "aborted");
  assert.equal(calls("/stop").length, 1);
  assert.equal(reply.ended, "stopped");
});

test("a second run of a reply this process streams is refused, and the first keeps its stop", async () => {
  const server = chat();
  const first = server.ai.reply("cnv_1", paced(["first ", "answer"], 300), {
    as: "concierge",
    clientMessageId: "c1",
  });
  await delay(50);
  reply.startedBefore = true;
  await assert.rejects(
    server.ai.reply("cnv_1", paced(["second"]), { as: "concierge", clientMessageId: "c1" }),
    (e) => e instanceof ChatError && e.code === "reply_streaming",
  );
  assert.equal((await first).message.text, "first answer");
});
