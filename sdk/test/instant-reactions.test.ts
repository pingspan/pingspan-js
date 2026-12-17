// A reaction is shown from the write queue before the server answers it: the
// handle tells its state about it, and the client knows whose reaction it is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient, type PendingReaction } from "../dist/esm/client.js";
import { useUnreachableSocket } from "./unreachable-socket.ts";

useUnreachableSocket();

/** An unsigned JWT naming `sub`: the client reads it only to know its user. */
const tokenFor = (sub: string) =>
  `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub, tid: "env_1" })).replace(/=+$/, "")}.sig`;

test("the client's user comes from the userId option, else from the token's sub", async () => {
  assert.equal(new ChatClient({ token: tokenFor("ana"), userId: "bob" }).userId, "bob");
  assert.equal(new ChatClient({ token: tokenFor("ana") }).userId, "ana");
  assert.equal(new ChatClient({ token: "opaque" }).userId, null);
  // A token function names its user once the client read a token.
  const client = new ChatClient({ token: async () => tokenFor("cai") });
  assert.equal(client.userId, null);
  await assert.rejects(client.connect());
  assert.equal(client.userId, "cai");
  await client.disconnect();
});

test("a reaction made offline is pending at once, and leaves when discarded", async () => {
  const client = new ChatClient({ token: tokenFor("ana") });
  const handle = client.conversation("cnv_1");
  const pending: PendingReaction[] = [];
  const unsent: PendingReaction[] = [];
  const shown = new Promise<void>((resolve) =>
    handle.on("reaction.pending", (r) => {
      pending.push(r);
      resolve();
    }),
  );
  handle.on("reaction.unsent", (r) => unsent.push(r));

  const reacted = handle.react("m1", "heart");
  reacted.catch(() => undefined);
  await shown;
  assert.equal(pending.length, 1);
  assert.deepEqual(
    { ...pending[0], writeId: undefined, createdAt: undefined },
    {
      writeId: undefined,
      conversationId: "cnv_1",
      message: "m1",
      kind: "heart",
      added: true,
      status: "queued",
      createdAt: undefined,
    },
  );
  assert.ok(Date.parse(pending[0]?.createdAt ?? "") > 0);
  assert.deepEqual(await handle.pendingReactions(), pending);

  assert.equal(await handle.discard(pending[0]?.writeId ?? ""), true);
  assert.equal(await reacted, null);
  assert.equal(unsent[0]?.writeId, pending[0]?.writeId);
  assert.deepEqual(await handle.pendingReactions(), []);
  await client.disconnect();
});

test("a queued edit carries a UUIDv4 Idempotency-Key", async () => {
  const client = new ChatClient({ token: tokenFor("ana") });
  const handle = client.conversation("cnv_1");
  const queued = new Promise((resolve) => handle.on("edit.pending", resolve));
  const edited = handle.edit("m1", { text: "hi" });
  edited.catch(() => undefined);
  await queued;
  const [write] = await handle.writes();
  assert.equal(write?.kind, "edit");
  assert.match(write?.kind === "edit" ? write.idempotencyKey : "", /^[0-9a-f]{8}-[0-9a-f]{4}-4/);
  await client.disconnect();
});

test("an unreact that cancels a queued react unsends only the react", async () => {
  const client = new ChatClient({ token: tokenFor("ana") });
  const handle = client.conversation("cnv_1");
  const pending: string[] = [];
  const unsent: string[] = [];
  handle.on("reaction.pending", (r) => pending.push(r.writeId));
  handle.on("reaction.unsent", (r) => unsent.push(r.writeId));
  const reacted = handle.react("m1", "heart");
  const unreacted = handle.unreact("m1", "heart");
  assert.equal(await reacted, null);
  assert.equal(await unreacted, null);
  assert.deepEqual(unsent, pending);
  assert.equal(pending.length, 1);
  await client.disconnect();
});
