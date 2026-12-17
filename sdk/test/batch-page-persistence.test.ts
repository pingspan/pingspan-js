// Batched page persistence in ConversationHandle sync loops: #emitStored, #emitChanges,
// and renewLinks persist once per fetched page instead of once per message or change,
// while live socket events keep immediate single-message persistence.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ChatStore, Message, QueuedWrite, SyncPosition } from "../dist/esm/store.js";
import { MemoryStore } from "../dist/esm/store.js";
import { reportedErrors } from "./reported-errors.ts";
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

class SpyStore implements ChatStore {
  readonly inner: MemoryStore;
  saveMessagesCalls: readonly Message[][] = [];
  saveChangesCalls: readonly Message[][] = [];
  savePositionCalls: { conversationId: string; position: SyncPosition }[] = [];

  constructor(inner = new MemoryStore()) {
    this.inner = inner;
  }

  resetCounts() {
    this.saveMessagesCalls = [];
    this.saveChangesCalls = [];
    this.savePositionCalls = [];
  }

  messages(conversationId: string, limit: number) {
    return this.inner.messages(conversationId, limit);
  }
  message(conversationId: string, messageId: string) {
    return this.inner.message(conversationId, messageId);
  }
  async saveMessages(messages: readonly Message[]) {
    this.saveMessagesCalls.push([...messages]);
    return this.inner.saveMessages(messages);
  }
  async saveChanges(messages: readonly Message[]) {
    this.saveChangesCalls.push([...messages]);
    return this.inner.saveChanges(messages);
  }
  position(conversationId: string) {
    return this.inner.position(conversationId);
  }
  async savePosition(conversationId: string, position: SyncPosition) {
    this.savePositionCalls.push({ conversationId, position });
    return this.inner.savePosition(conversationId, position);
  }
  deleteConversation(conversationId: string) {
    return this.inner.deleteConversation(conversationId);
  }
  owner() {
    return this.inner.owner();
  }
  saveOwner(userId: string) {
    return this.inner.saveOwner(userId);
  }
  writes() {
    return this.inner.writes();
  }
  saveWrite(write: QueuedWrite) {
    return this.inner.saveWrite(write);
  }
  deleteWrite(id: string) {
    return this.inner.deleteWrite(id);
  }
  clear() {
    return this.inner.clear();
  }
}

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

async function withLoadedHandle(
  fn: (ctx: {
    client: ReturnType<typeof newClient>["client"];
    h: ReturnType<ReturnType<typeof newClient>["client"]["conversation"]>;
    loaded: readonly Message[];
    spy: SpyStore;
  }) => Promise<void>,
  seed: () => void = () => {
    storeMessage(1, { version: 1 });
  },
) {
  seed();
  const spy = new SpyStore();
  const { client } = newClient(spy);
  try {
    await client.connect();
    const h = client.conversation("c_1");
    const loaded = await h.load();
    await wait(20);
    spy.resetCounts();
    await fn({ client, h, loaded, spy });
  } finally {
    await client.disconnect();
  }
}

test("a 200-message catch-up page calls saveMessages once and savePosition once", async () => {
  await withLoadedHandle(async ({ client, h, spy }) => {
    // Keep feedVersion unchanged on the server so #emitChanges issues no extra savePosition.
    for (let s = 2; s <= 201; s++) storeMessage(s, { version: 1 });
    world.convo = { ...world.convo, last_seq: 201, version: 1 };

    const seqs: number[] = [];
    h.on("message.new", (m) => seqs.push(m.seq));
    world.socket?.drop();
    client.reconnectNow();
    assert.ok(await until(() => seqs.length === 200, 2_000), `emitted ${seqs.length}`);
    await h.close();

    assert.equal(seqs.length, 200);
    assert.equal(seqs[0], 2);
    assert.equal(seqs.at(-1), 201);
    assert.equal(spy.saveMessagesCalls.length, 1, "one batched saveMessages call for the page");
    assert.equal(spy.saveMessagesCalls[0]?.length, 200);
    assert.equal(spy.savePositionCalls.length, 1, "one savePosition call for the page");
    assert.equal(spy.savePositionCalls[0]?.position.lastSeq, 201);
    const stored = await spy.messages("c_1", 250);
    assert.equal(stored.length, 201);
    assert.equal(stored.at(-1)?.seq, 201);
  });
});

test("#emitStored combines shadow-skip position update with the page flush", async () => {
  await withLoadedHandle(
    async ({ h, spy }) => {
      // Server has seq 2 and 3, seq 4 is shadowed (missing from history), and seq 5 is pushed live.
      storeMessage(2, { version: 1 });
      storeMessage(3, { version: 1 });
      const live5 = storeMessage(5, { version: 1 });
      const seqs: number[] = [];
      h.on("message.new", (m) => seqs.push(m.seq));

      world.socket?.push({ op: "message.new", d: live5 });
      assert.ok(await until(() => seqs.includes(5), 2_000), `got ${seqs}`);
      await h.close();

      assert.deepEqual(seqs, [2, 3, 5]);
      // Call 0: batched [2, 3] with shadow-skipped position lastSeq=4; Call 1: live message [5].
      assert.equal(spy.saveMessagesCalls.length, 2);
      assert.deepEqual(
        spy.saveMessagesCalls[0]?.map((m) => m.seq),
        [2, 3],
      );
      assert.deepEqual(
        spy.saveMessagesCalls[1]?.map((m) => m.seq),
        [5],
      );
      assert.equal(spy.savePositionCalls.length, 2);
      assert.equal(spy.savePositionCalls[0]?.position.lastSeq, 4);
      assert.equal(spy.savePositionCalls[1]?.position.lastSeq, 5);
    },
    () => {
      storeMessage(1);
    },
  );
});

test("#emitChanges batches held, older-only, and unheld changes into one save per page", async () => {
  // Seed 60 messages: load() fetches latest 50 (seq 11..60); loadBefore() fetches seq 6..10 (#olderOnly).
  // seq 1..5 remain unheld.
  await withLoadedHandle(
    async ({ client, h, spy }) => {
      const older = await h.loadBefore(11, { limit: 5 }); // holds seq 6..10 in #olderOnly
      assert.deepEqual(
        older.data.map((m) => m.seq),
        [6, 7, 8, 9, 10],
      );
      await wait(20);

      // Prepare change-feed events covering:
      // - held non-older-only: seq 59 (updated), seq 60 (deleted) -> saveMessages
      // - held #olderOnly: seq 8 (updated) -> saveChanges
      // - unheld: seq 2 (updated) -> saveChanges
      const editHeld = wireMessage(59, {
        version: 61,
        text: "edited-59",
        edited_at: "2026-12-01T01:00:00Z",
      });
      const delHeld = wireMessage(60, {
        version: 62,
        text: null,
        deleted_at: "2026-12-01T01:01:00Z",
      });
      const editOlder = wireMessage(8, {
        version: 63,
        text: "edited-8",
        edited_at: "2026-12-01T01:02:00Z",
      });
      const editUnheld = wireMessage(2, {
        version: 64,
        text: "edited-2",
        edited_at: "2026-12-01T01:03:00Z",
      });

      world.route = (_method, url) => {
        if (url.pathname === "/v1/conversations/c_1/events") {
          return new Response(
            JSON.stringify({
              data: [
                {
                  kind: "message.updated",
                  version: 61,
                  data: editHeld,
                  created_at: "2026-12-01T01:00:00Z",
                },
                {
                  kind: "message.deleted",
                  version: 62,
                  data: delHeld,
                  created_at: "2026-12-01T01:01:00Z",
                },
                {
                  kind: "message.updated",
                  version: 63,
                  data: editOlder,
                  created_at: "2026-12-01T01:02:00Z",
                },
                {
                  kind: "message.updated",
                  version: 64,
                  data: editUnheld,
                  created_at: "2026-12-01T01:03:00Z",
                },
              ],
              has_more: false,
              version: 64,
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return undefined;
      };

      const events: string[] = [];
      h.on("message.updated", (m) => events.push(`updated:${m.seq}`));
      h.on("message.deleted", (m) => events.push(`deleted:${m.seq}`));

      spy.resetCounts();
      // Reconnect triggers #catchUpAll -> #emitChanges.
      world.socket?.drop();
      client.reconnectNow();
      assert.ok(await until(() => events.length === 3, 2_000), `events: ${events.join(", ")}`);
      await h.close();

      // Unheld seq 2 is not emitted; held 59, 60, and older-only 8 are emitted in exact order.
      assert.deepEqual(events, ["updated:59", "deleted:60", "updated:8"]);
      assert.equal(spy.saveMessagesCalls.length, 1, "one batched saveMessages call");
      assert.deepEqual(
        spy.saveMessagesCalls[0]?.map((m) => m.seq),
        [59, 60],
      );
      assert.equal(spy.saveChangesCalls.length, 1, "one batched saveChanges call");
      assert.deepEqual(
        spy.saveChangesCalls[0]?.map((m) => m.seq),
        [8, 2],
      );
      assert.equal(spy.savePositionCalls.length, 1, "one savePosition call");
      assert.equal(spy.savePositionCalls[0]?.position.feedVersion, 64);
    },
    () => {
      for (let s = 1; s <= 60; s++) storeMessage(s, { version: s });
    },
  );
});

test("renewLinks issues one batched saveChanges and one savePosition per fetched page", async () => {
  await withLoadedHandle(
    async ({ h, loaded, spy }) => {
      const updatedSeqs: number[] = [];
      h.on("message.updated", (m) => updatedSeqs.push(m.seq));

      const renewed = await h.renewLinks(loaded);
      await h.close();

      assert.equal(renewed.length, 10);
      assert.deepEqual(updatedSeqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      assert.equal(spy.saveChangesCalls.length, 1, "one batched saveChanges call for the page");
      assert.equal(spy.saveChangesCalls[0]?.length, 10);
      assert.equal(spy.savePositionCalls.length, 1, "one savePosition call for the page");
    },
    () => {
      for (let s = 1; s <= 10; s++) storeMessage(s, { version: s });
    },
  );
});

test("live socket events preserve immediate single-message persistence", async () => {
  await withLoadedHandle(async ({ h, spy }) => {
    const seen: number[] = [];
    h.on("message.new", (m) => seen.push(m.seq));
    const edited: number[] = [];
    h.on("message.updated", (m) => edited.push(m.seq));

    world.socket?.push({ op: "message.new", d: storeMessage(2, { version: 2 }) });
    world.socket?.push({ op: "message.new", d: storeMessage(3, { version: 3 }) });
    world.socket?.push({
      op: "message.updated",
      d: wireMessage(2, { version: 4, text: "edited", edited_at: "2026-12-01T02:00:00Z" }),
    });

    assert.ok(await until(() => seen.length === 2 && edited.length === 1, 2_000));
    await h.close();

    assert.equal(spy.saveMessagesCalls.length, 3, "each live event persists immediately");
    assert.deepEqual(
      spy.saveMessagesCalls.map((batch) => batch.map((m) => m.seq)),
      [[2], [3], [2]],
    );
  });
});

test("a listener throwing mid-page during catch-up still persists messages in one batch", async () => {
  storeMessage(1, { version: 1 });
  const first = newClient();
  await first.client.connect();
  await first.client.conversation("c_1").load();
  await wait(20);
  await first.client.disconnect();

  for (let s = 2; s <= 11; s++) storeMessage(s, { version: 1 });
  world.convo = { ...world.convo, last_seq: 11, version: 1 };

  const spy = new SpyStore(first.store);
  const { client } = newClient(spy);
  try {
    const h = client.conversation("c_1");
    const seqs: number[] = [];
    h.on("message.new", (m) => {
      seqs.push(m.seq);
      if (m.seq === 5) throw new Error("app listener bug");
    });

    const errors = await reportedErrors(async () => {
      await client.connect();
      assert.ok(await until(() => seqs.length === 10, 2_000));
      await h.close();
    });

    assert.equal(errors.length, 1);
    assert.equal(spy.saveMessagesCalls.length, 1);
    assert.equal(spy.saveMessagesCalls[0]?.length, 10);
    const stored = await spy.messages("c_1", 20);
    assert.ok(
      stored.some((m) => m.seq === 4),
      "messages before the throw are persisted",
    );
    assert.ok(
      stored.some((m) => m.seq === 5),
      "message at the throw is persisted",
    );
  } finally {
    await client.disconnect();
  }
});

test("a store write failure during #emitChanges does not advance saved feedVersion", async () => {
  await withLoadedHandle(async ({ client, h, spy }) => {
    assert.equal((await spy.position("c_1"))?.feedVersion, 1);

    const edit1 = wireMessage(1, { version: 2, text: "edited", edited_at: "2026-12-01T01:00:00Z" });
    world.route = (_method, url) => {
      if (url.pathname === "/v1/conversations/c_1/events") {
        return new Response(
          JSON.stringify({
            data: [
              {
                kind: "message.updated",
                version: 2,
                data: edit1,
                created_at: "2026-12-01T01:00:00Z",
              },
            ],
            has_more: false,
            version: 2,
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return undefined;
    };

    // Force saveMessages to fail on this batch.
    const origSaveMessages = spy.saveMessages.bind(spy);
    spy.saveMessages = async () => {
      throw new Error("disk full");
    };

    const storeErrors: unknown[] = [];
    client.on("store.error", (err) => storeErrors.push(err));
    let updated = false;
    h.on("message.updated", () => {
      updated = true;
    });

    world.socket?.drop();
    client.reconnectNow();
    assert.ok(await until(() => updated, 2_000));
    await wait(30);
    assert.ok(storeErrors.length >= 1, "store.error was reported");
    // Position in store must still be at feedVersion 1, not 2.
    assert.equal((await spy.position("c_1"))?.feedVersion, 1);
    spy.saveMessages = origSaveMessages;
  });
});
