// disconnect() and signOut() end the client's own work: no backoff, catch-up retry
// or inbox gap timer keeps a disconnected process awake or works for a signed-out user,
// and signOut() leaves nothing of the old user's queue for the next one.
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
import { wireConversation } from "./wire-conversation.ts";

const realRandom = Math.random;
let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => {
  restore();
  Math.random = realRandom;
});

/** The timers pending now, which keep a Node process awake. */
const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

/** A store whose saveWrite lands `ms` after it is called, as a disk write may. */
class SlowStore extends MemoryStore {
  readonly ms: number;
  constructor(ms: number) {
    super();
    this.ms = ms;
  }
  override async saveWrite(w: Parameters<MemoryStore["saveWrite"]>[0]) {
    await wait(this.ms);
    return super.saveWrite(w);
  }
}

const unavailable = () =>
  new Response(JSON.stringify({ error: { code: "unavailable", message: "busy" } }), {
    status: 503,
    // Past the SDK's longest in-request wait, so the request fails at once.
    headers: { "content-type": "application/json", "retry-after": "60" },
  });

test("disconnect() ends the wait the server advised before the next reconnect", async () => {
  const idle = timers();
  const { client } = newClient();
  await client.connect();
  world.socket?.push({ op: "reconnect", d: { reason: "draining", retry_after_ms: 20_000 } });
  world.socket?.drop();
  await until(() => client.state === "offline");
  await client.disconnect();
  await wait(20);
  assert.ok(timers() <= idle, "no 20 s timer is left after disconnect()");
});

/**
 * A connected client holding c_1 up to 1, whose history reads fail from now on, with 2
 * stored and not pushed: the next push leaves a gap that a failing catch-up retries.
 */
async function catchUpFailing() {
  storeMessage(1);
  const { client } = newClient();
  const history = { failing: false };
  world.route = (_method, url) =>
    history.failing && url.searchParams.has("after_seq") ? unavailable() : undefined;
  await client.connect();
  const h = client.conversation("c_1");
  await h.load();
  history.failing = true;
  storeMessage(2);
  return { client, h, history };
}

test("disconnect() ends a catch-up's retry wait", async () => {
  Math.random = () => 1; // every backoff waits its cap
  const idle = timers();
  const { client } = await catchUpFailing();
  // A gap at 2: the catch-up fails and waits to retry.
  world.socket?.push({ op: "message.new", d: storeMessage(3) });
  await until(() => world.requests.some((r) => r.includes("after_seq")));
  await wait(20);
  await client.disconnect();
  await wait(20);
  assert.ok(timers() <= idle, "no retry timer is left after disconnect()");
});

test("after a reconnect, live messages do not wait out the old connection's retry", async () => {
  Math.random = () => 1;
  const { client, h, history } = await catchUpFailing();
  const got: number[] = [];
  h.on("message.new", (m) => got.push(m.seq));
  world.socket?.push({ op: "message.new", d: storeMessage(3) });
  // The catch-up fails at once and its retry waits a second (the first backoff's cap
  // is 500 ms, its retry after that 1 s).
  await wait(600);
  history.failing = false;
  world.socket?.drop();
  assert.ok(await until(() => client.state === "connected", 2000));
  world.socket?.push({ op: "message.new", d: storeMessage(4) });
  // Waiting out the old retry would hold seq 4 for most of a second.
  assert.ok(await until(() => got.includes(4), 300), `got ${got}`);
  await client.disconnect();
});

test("disconnect() ends the inbox's wait for a skipped update", async () => {
  world.route = (_method, url) =>
    url.pathname === "/v1/sync"
      ? new Response(
          JSON.stringify({
            data: [
              {
                conversation: wireConversation("c_1"),
                inbox_seq: 1,
                last_activity_at: "2026-12-14T12:00:00Z",
              },
            ],
            has_more: false,
            inbox_seq: 1,
            epoch: "e1",
            reset: false,
          }),
          { headers: { "content-type": "application/json" } },
        )
      : undefined;
  const idle = timers();
  const { client } = newClient();
  await client.connect();
  await client.inbox.sync();
  await wait(20);
  const armed = timers();
  // Update 2 is missing: the inbox waits for it before it syncs.
  world.socket?.push({
    op: "inbox.updated",
    d: {
      conversation_id: "c_1",
      inbox_seq: 3,
      epoch: "e1",
      last_activity_at: "2026-12-14T12:00:01Z",
      member: wireConversation("c_1").member,
    },
  });
  assert.ok(timers() > armed, "the inbox waits for the skipped update");
  await client.disconnect();
  await wait(20);
  assert.ok(timers() <= idle, "no gap timer is left after disconnect()");
});

test("signOut() waits for the queue's own saves before clearing the store", async () => {
  const store = new SlowStore(100);
  const { client: alice } = newClient(store);
  // Offline: the send waits in the queue, its save still landing when signOut() runs.
  alice
    .conversation("c_1")
    .send({ text: "alice's secret" })
    .catch(() => undefined);
  await wait(20);
  await alice.signOut();
  await wait(150);
  assert.deepEqual(await store.writes(), [], "nothing of alice's is left for the next user");
});

test("a write the queue was sending when signOut() ran is not sent after it", async () => {
  const { client } = newClient(new SlowStore(100));
  await client.connect();
  client
    .conversation("c_1")
    .react("m_1", "like")
    .catch(() => undefined);
  // add()'s save lands at ~100 ms; the queue's save of `sending` runs ~100..200 ms.
  await wait(130);
  await client.signOut();
  await wait(300);
  assert.deepEqual(
    world.requests.filter((r) => r.startsWith("PUT")),
    [],
    "the reaction did not go out for a signed-out user",
  );
});
