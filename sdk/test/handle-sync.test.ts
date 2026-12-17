// The conversation handle's delivery engine: a send made before the handle had a
// start holds up nothing, and its message is still emitted once its answer comes.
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

/** `p`, or a failure once it took longer than a second. */
const soon = <T>(p: Promise<T>, what: string) =>
  Promise.race([
    p,
    wait(1_000).then(() => {
      throw new Error(`${what} waited for the unanswered send`);
    }),
  ]);

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

test("a send made before the handle has a start holds up neither load() nor live messages", async () => {
  storeMessage(1);
  const { client } = newClient();
  world.answerSend = null; // the server is slow to answer the send
  // The conversation is read slowly too, so the handle has no start when the send goes.
  world.route = async (method, url) => {
    if (method === "GET" && url.pathname === "/v1/conversations/c_1") await wait(30);
    return undefined;
  };
  await client.connect();
  try {
    const h = client.conversation("c_1");
    h.send({ text: "hi", clientMessageId: "cm_me" }).catch(() => undefined);
    const got: number[] = [];
    h.on("message.new", (m) => got.push(m.seq));
    await wait(10);
    await soon(h.load(), "load()");
    world.socket?.push({ op: "message.new", d: storeMessage(2) });
    assert.ok(await until(() => got.includes(2)), "the live message was delivered");
  } finally {
    await client.disconnect();
  }
});

/**
 * A send made before the handle has a start, which the server stored as 2 before the
 * handle read the conversation and has not answered yet; `got` lists what it emits.
 */
async function earlySend() {
  storeMessage(1);
  const { client } = newClient();
  world.answerSend = null;
  await client.connect();
  const h = client.conversation("c_1");
  const sent = h.send({ text: "hi", clientMessageId: "cm_me" });
  const got: number[] = [];
  h.on("message.new", (m) => got.push(m.seq));
  await until(() => world.sent.some((f) => f.op === "send"));
  const mine = storeMessage(2, { client_message_id: "cm_me", sender_id: "me" });
  return { client, h, sent, got, mine };
}

test("an early send answered after a later message was shown is still emitted", async () => {
  const { client, sent, got, mine } = await earlySend();
  try {
    // The push of 3 gives the handle its start, read after 2 was stored: 2 is below it.
    world.socket?.push({ op: "message.new", d: storeMessage(3) });
    assert.ok(await until(() => got.includes(3)));
    const frame = world.sent.find((f) => f.op === "send");
    world.socket?.push({ op: "reply", ref: frame?.ref, ok: true, d: mine });
    assert.equal((await sent).seq, 2);
    assert.ok(await until(() => got.includes(2)), `got ${got}`);
    await wait(20);
    assert.equal(got.filter((s) => s === 2).length, 1);
  } finally {
    await client.disconnect();
  }
});

test("an early send a load() page returned is not emitted again when answered", async () => {
  const { client, h, sent, got, mine } = await earlySend();
  try {
    const page = await soon(h.load(), "load()");
    assert.deepEqual(
      page.map((m) => m.seq),
      [1, 2],
    );
    const frame = world.sent.find((f) => f.op === "send");
    world.socket?.push({ op: "reply", ref: frame?.ref, ok: true, d: mine });
    assert.equal((await sent).seq, 2);
    await wait(20);
    assert.deepEqual(got, [], "load() returned 2 already");
  } finally {
    await client.disconnect();
  }
});

test("load() over a restored position's gap reads each page once", async () => {
  storeMessage(1);
  const first = newClient();
  await first.client.connect();
  await first.client.conversation("c_1").load();
  await wait(20);
  await first.client.disconnect();
  for (let s = 2; s <= 1001; s++) storeMessage(s);
  world.requests = [];
  const { client } = newClient(first.store);
  try {
    await client.connect();
    const h = client.conversation("c_1");
    const seen = new Map<number, number>();
    h.on("message.new", (m) => seen.set(m.seq, (seen.get(m.seq) ?? 0) + 1));
    await h.load();
    await wait(100);
    const reads = world.requests.filter((r) => r.includes("after_seq"));
    // 1,000 messages in pages of 200, with the catch-up and load() walking them together.
    assert.ok(reads.length <= 6, `${reads.length} reads: ${reads.join(", ")}`);
    assert.ok(
      [...seen.values()].every((n) => n === 1),
      "each message emitted once",
    );
  } finally {
    await client.disconnect();
  }
});

test("a pushed message history does not hold yet is emitted once history reaches it", async () => {
  const realRandom = Math.random;
  Math.random = () => 0; // every backoff waits nothing
  storeMessage(1);
  const { client } = newClient();
  // History lags behind the pushes: 3 shows from the second read on, 4 never does.
  let reads = 0;
  world.route = (_method, url) => {
    if (!url.searchParams.has("after_seq")) return undefined;
    reads++;
    const after = Number(url.searchParams.get("after_seq"));
    const hidden = (seq: number) => seq === 4 || (reads === 1 && seq === 3);
    const data = [...world.messages.values()].filter(
      (m) => Number(m.seq) > after && !hidden(Number(m.seq)),
    );
    return new Response(JSON.stringify({ data, has_more: false }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await client.connect();
    const h = client.conversation("c_1");
    await h.load();
    const got: number[] = [];
    h.on("message.new", (m) => got.push(m.seq));
    storeMessage(2);
    storeMessage(3);
    world.socket?.push({ op: "message.new", d: storeMessage(4) });
    assert.ok(await until(() => got.includes(4), 1_000), `got ${got}`);
    assert.deepEqual(got, [2, 3, 4]);
  } finally {
    Math.random = realRandom;
    await client.disconnect();
  }
});

/** c_1 as the server holds it, with the other member's read receipt at `seq`. */
const readBy = (seq: number) => {
  const c = world.convo as { members: Record<string, unknown>[] };
  return {
    ...world.convo,
    members: c.members.map((m) =>
      m.user_id === "them" ? { ...m, read_seq: seq, delivered_seq: seq } : m,
    ),
  };
};

test("a conversation.updated listener sees the receipts the update carries", async () => {
  storeMessage(1, { sender_id: "me" });
  const { client } = newClient();
  await client.connect();
  try {
    const h = client.conversation("c_1");
    const [m] = await h.load();
    assert.ok(m);
    const seen: string[] = [];
    h.on("conversation.updated", () => seen.push(h.status(m)));
    world.socket?.push({ op: "conversation.updated", d: readBy(1) });
    assert.ok(await until(() => seen.length > 0));
    assert.deepEqual(seen, ["read"]);
  } finally {
    await client.disconnect();
  }
});

test("receipts a read of the conversation carries move the status shown", async () => {
  storeMessage(1, { sender_id: "me" });
  const { client } = newClient();
  await client.connect();
  try {
    const h = client.conversation("c_1");
    await h.state.start();
    const status = () => {
      const row = h.state.get().messages.at(-1);
      return row?.kind === "stored" ? row.status : undefined;
    };
    assert.equal(status(), "sent");
    world.convo = readBy(1);
    let changes = 0;
    h.state.subscribe(() => changes++);
    await h.get();
    await wait(5);
    assert.ok(changes > 0, "the state told its subscribers");
    assert.equal(status(), "read");
  } finally {
    await client.disconnect();
  }
});

test("status() counts every receipt but the sender's own", async () => {
  const { client } = newClient();
  const h = client.conversation("c_1");
  // Receipts heard live: you read far ahead, one member read to 5, another received 8.
  h.receiveRead({ conversationId: "c_1", userId: "me", seq: 10 });
  h.receiveRead({ conversationId: "c_1", userId: "u_a", seq: 5 });
  h.receiveDelivered({ conversationId: "c_1", userId: "u_b", seq: 8 });
  const mine = (seq: number) => ({ ...storeMessage(seq), senderId: "me", seq }) as never;
  assert.equal(h.status(mine(5)), "read");
  assert.equal(h.status(mine(7)), "delivered");
  assert.equal(h.status(mine(9)), "sent", "your own read is not a receipt of yours");
  assert.equal(h.status(mine(11)), "sent");
  // Another member's message: your read counts.
  assert.equal(h.status({ ...storeMessage(9), senderId: "u_a", seq: 9 } as never), "read");
});

test("a message the store failed to save is saved with the next, and the position moves on", async () => {
  /** Fails the next saveMessages once armed. */
  class FlakyStore extends MemoryStore {
    failNext = false;
    override async saveMessages(ms: Parameters<MemoryStore["saveMessages"]>[0]) {
      if (this.failNext) {
        this.failNext = false;
        throw new Error("disk full");
      }
      return super.saveMessages(ms);
    }
  }
  storeMessage(1);
  const store = new FlakyStore();
  const { client } = newClient(store);
  client.on("error", () => undefined);
  await client.connect();
  try {
    const h = client.conversation("c_1");
    const got: number[] = [];
    h.on("message.new", (m) => got.push(m.seq));
    await h.load();
    store.failNext = true;
    world.socket?.push({ op: "message.new", d: storeMessage(2) });
    assert.ok(await until(() => got.includes(2)));
    world.socket?.push({ op: "message.new", d: storeMessage(3) });
    assert.ok(await until(() => got.includes(3)));
    await wait(20);
    assert.deepEqual(
      (await store.messages("c_1", 10)).map((m) => m.seq),
      [1, 2, 3],
    );
    assert.equal((await store.position("c_1"))?.lastSeq, 3);
  } finally {
    await client.disconnect();
  }
});

test("an edit pushed while history lags behind a pushed message is not held up by the retries", async (t) => {
  t.mock.method(Math, "random", () => 1); // every backoff waits its whole length
  storeMessage(1);
  const { client } = newClient();
  // History never shows past 1: the replica lags behind the push of 3.
  world.route = (_method, url) => {
    if (!url.searchParams.has("after_seq")) return undefined;
    return new Response(JSON.stringify({ data: [], has_more: false }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await client.connect();
    const h = client.conversation("c_1");
    await h.load();
    const edits: string[] = [];
    h.on("message.updated", (m) => edits.push(m.text ?? ""));
    storeMessage(2);
    world.socket?.push({ op: "message.new", d: storeMessage(3) });
    await wait(10);
    const edited = storeMessage(1, {
      version: 4,
      text: "edited",
      edited_at: "2026-12-16T00:00:00Z",
    });
    world.socket?.push({ op: "message.updated", d: edited });
    // One in-queue catch-up waits 0.5 s; the retries after it (1 + 2 + 4 + 8 + 16 s) must not.
    assert.ok(
      await until(() => edits.includes("edited"), 1_500),
      "the edit waited for the retries",
    );
  } finally {
    await client.disconnect();
  }
});
