// Membership changes (mute, hide, notify mode) and accepts or declines of a message request
// are queued writes shown in the inbox at once (ADR-0030): the entry and the unread totals
// show them offline, the server's answer replaces them, and a refusal shows the entry as
// the server holds it again. Leave, block and unblock are never queued: offline they fail
// with `offline`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient } from "../dist/esm/client.js";
import { ChatError } from "../dist/esm/errors.js";
import { Inbox } from "../dist/esm/inbox.js";
import type { Member } from "../dist/esm/types.js";
import type { QueuedWrite } from "../dist/esm/write-queue.js";
import { useRecordingApi } from "./stand-in-api.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";
import { startedInbox, wireConversation } from "./wire-conversation.ts";

useUnreachableSocket();

/** An inbox whose server holds cnv_a with your member at `status` and 1 unread message. */
async function inboxWith(status = "accepted", queued: QueuedWrite[] = []) {
  const inbox = await startedInbox(
    async (path) =>
      path === "/me/unread"
        ? { messages: 1, conversations: 1, mentions: 0 }
        : {
            data: [
              {
                conversation: wireConversation("cnv_a", status),
                inbox_seq: 1,
                last_activity_at: "2026-12-14T12:00:00Z",
              },
            ],
            has_more: false,
            inbox_seq: 1,
            epoch: "e1",
            reset: false,
          },
    queued,
  );
  return {
    inbox,
    own: () => inbox.get("cnv_a")?.conversation.members.find((m) => m.userId === "me"),
  };
}

const write = (id: string, w: object) =>
  ({ id, conversationId: "cnv_a", state: "queued", error: null, ...w }) as QueuedWrite & {
    kind: "membership" | "accept" | "decline";
  };
const mute = (id: string) => write(id, { kind: "membership", update: { mutedUntil: "2099-01-01T00:00:00Z" } });
const none = { messages: 0, conversations: 0, mentions: 0 };

test("a queued mute shows the conversation muted and leaves it out of the totals; a refusal undoes it", async () => {
  const f = await inboxWith();
  assert.deepEqual(f.inbox.unread.counts, { messages: 1, conversations: 1, mentions: 0 });
  f.inbox.markQueued(mute("m1"));
  assert.equal(f.own()?.mutedUntil, "2099-01-01T00:00:00Z");
  assert.deepEqual(f.inbox.unread.counts, none);
  f.inbox.markGone(mute("m1"));
  assert.equal(f.own()?.mutedUntil, null);
  assert.deepEqual(f.inbox.unread.counts, { messages: 1, conversations: 1, mentions: 0 });
});

test("a queued hide hides the conversation only when it covers the latest message", async () => {
  const f = await inboxWith();
  f.inbox.markQueued(write("h1", { kind: "membership", update: { hidden: true, seenSeq: 0 } }));
  assert.equal(f.own()?.hidden, false, "a message arrived after what the user saw");
  f.inbox.markGone(write("h1", { kind: "membership", update: {} }));
  f.inbox.markQueued(write("h2", { kind: "membership", update: { hidden: true, seenSeq: 1 } }));
  assert.equal(f.own()?.hidden, true);
  assert.deepEqual(
    f.inbox.entries().map((e) => e.conversation.id),
    [],
  );
});

test("a queued hide with no seen message hides the conversation, as the server does", async () => {
  const f = await inboxWith();
  f.inbox.markQueued(write("h1", { kind: "membership", update: { hidden: true, seenSeq: null } }));
  assert.equal(f.own()?.hidden, true);
});

test("an applied membership change shows the server's answer until the inbox holds it", async () => {
  const f = await inboxWith();
  f.inbox.markQueued(mute("m1"));
  const answer = { ...f.own(), mutedUntil: "2099-01-01T00:00:00.000Z" } as Member;
  f.inbox.markApplied(mute("m1"), answer);
  assert.equal(f.own()?.mutedUntil, "2099-01-01T00:00:00.000Z");
});

test("a queued accept moves a request into the inbox; a decline out of the requests", async () => {
  const f = await inboxWith("pending");
  assert.deepEqual(
    f.inbox.entries({ status: "pending" }).map((e) => e.conversation.id),
    ["cnv_a"],
  );
  f.inbox.markQueued(write("a1", { kind: "accept" }));
  assert.deepEqual(
    f.inbox.entries().map((e) => e.conversation.id),
    ["cnv_a"],
  );
  f.inbox.markGone(write("a1", { kind: "accept" }));
  f.inbox.markQueued(write("d1", { kind: "decline" }));
  assert.deepEqual(f.inbox.entries({ status: "pending" }), []);
  assert.deepEqual(
    f.inbox.entries({ status: "declined" }).map((e) => e.conversation.id),
    ["cnv_a"],
  );
});

test("the inbox shows the membership changes a previous run left queued", async () => {
  const f = await inboxWith("accepted", [mute("m1")]);
  assert.equal(f.own()?.mutedUntil, "2099-01-01T00:00:00Z");
});

const { api, seen } = useRecordingApi(() => [500, {}]);

test("offline, membership changes and decisions wait in the queue, and none goes over REST", async () => {
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl });
  const conversation = client.conversation("cnv_1");
  for (const p of [
    conversation.updateMembership({ mutedUntil: null }),
    conversation.updateMembership({ notify: "all" }),
    conversation.accept(),
  ])
    p.catch(() => undefined);
  const deadline = Date.now() + 2000;
  let writes = await conversation.writes();
  while (writes.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r));
    writes = await conversation.writes();
  }
  assert.deepEqual(
    writes.map((w) => [w.kind, "update" in w ? w.update : null]),
    [
      ["membership", { mutedUntil: null, notify: "all" }],
      ["accept", null],
    ],
  );
  assert.deepEqual(
    seen.filter((r) => r.url.includes("/conversations/")),
    [],
  );
  await client.disconnect();
});

test("offline, leave, block and unblock fail with `offline` and are not queued", async () => {
  const client = new ChatClient({ token: "t", apiUrl: "http://127.0.0.1:9" });
  const conversation = client.conversation("cnv_1");
  // At once, so their retries' backoff runs side by side.
  await Promise.all(
    [conversation.leave(), client.block("u"), client.unblock("u")].map((call) =>
      assert.rejects(call, (e) => e instanceof ChatError && e.code === "offline" && e.retryable),
    ),
  );
  assert.deepEqual(await conversation.writes(), []);
  await client.disconnect();
});

const inboxApi = useRecordingApi((r) =>
  r.url.includes("/sync")
    ? [
        200,
        {
          data: [
            {
              conversation: wireConversation("cnv_a"),
              inbox_seq: 1,
              last_activity_at: "2026-12-14T12:00:00Z",
            },
          ],
          has_more: false,
          inbox_seq: 1,
          epoch: "e1",
          reset: false,
        },
      ]
    : [500, {}],
);

test("a hide from an inbox row covers the latest message the inbox showed, not later ones", async () => {
  const client = new ChatClient({ token: "t", apiUrl: inboxApi.api.baseUrl });
  await client.inbox.sync();
  const conversation = client.conversation("cnv_a");
  assert.equal(conversation.lastSeq, null, "the handle emitted no message");
  conversation.updateMembership({ hidden: true }).catch(() => undefined);
  const deadline = Date.now() + 2000;
  let writes = await conversation.writes();
  while (writes.length < 1 && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r));
    writes = await conversation.writes();
  }
  assert.deepEqual(
    writes.map((w) => ("update" in w ? w.update : null)),
    [{ hidden: true, seenSeq: 1 }],
  );
  await client.disconnect();
});
