// Unit tests for typing a verified webhook body (toWebhookEvent): an unknown type is
// acknowledged as null, and a known type whose data is missing throws, so the receiver answers
// an error status and PingSpan retries the delivery rather than it being acknowledged and lost.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { toWebhookEvent } from "../dist/esm/server.js";

const event = (type: string, data?: unknown) => ({
  id: "evt_1",
  type,
  created_at: "2026-12-05T00:00:00Z",
  ...(data === undefined ? {} : { data }),
});

test("a known type is typed", () => {
  assert.deepEqual(toWebhookEvent(event("user.deleted", { user_id: "alice" })), {
    id: "evt_1",
    type: "user.deleted",
    createdAt: "2026-12-05T00:00:00Z",
    data: { userId: "alice" },
  });
});

test("a type this SDK version does not know is null", () => {
  assert.equal(toWebhookEvent(event("later.added", {})), null);
});

test("a known type without its data throws", () => {
  assert.throws(() => toWebhookEvent(event("user.deleted")), TypeError);
  assert.throws(() => toWebhookEvent(event("message.created", "not an object")), TypeError);
});

test("an attachment release names each file by its key and hold", () => {
  const data = {
    conversation_id: "cnv_1",
    message_id: "msg_1",
    attachments: [
      {
        id: "att_1",
        storage: "cloudflare_stream",
        key: "0123",
        held_until: "2026-12-20T00:00:00Z",
      },
    ],
  };
  assert.deepEqual(toWebhookEvent(event("attachment.released", data))?.data, {
    conversationId: "cnv_1",
    messageId: "msg_1",
    attachments: [
      { id: "att_1", storage: "cloudflare_stream", key: "0123", heldUntil: "2026-12-20T00:00:00Z" },
    ],
  });
});

test("a changed hold names each kept file by its key and new end", () => {
  const data = {
    conversation_id: "cnv_1",
    message_id: "msg_1",
    attachments: [
      { storage: "cloudflare_images", key: "img", held_until: "2027-06-14T00:00:00Z" },
      { storage: "cloudflare_stream", key: "0123", held_until: null },
    ],
  };
  assert.deepEqual(toWebhookEvent(event("attachment.held", data))?.data, {
    conversationId: "cnv_1",
    messageId: "msg_1",
    attachments: [
      { storage: "cloudflare_images", key: "img", heldUntil: "2027-06-14T00:00:00Z" },
      { storage: "cloudflare_stream", key: "0123", heldUntil: null },
    ],
  });
});

test("view-policy events are typed", () => {
  const opened = {
    conversation_id: "cnv_1",
    message_id: "msg_1",
    attachment_id: "att_1",
    user_id: "bob",
    opens: 1,
    opened_at: "2026-12-13T14:02:26Z",
    window_ends_at: "2026-12-13T14:02:36Z",
  };
  assert.deepEqual(toWebhookEvent(event("attachment.opened", opened))?.data, {
    conversationId: "cnv_1",
    messageId: "msg_1",
    attachmentId: "att_1",
    userId: "bob",
    opens: 1,
    openedAt: "2026-12-13T14:02:26Z",
    windowEndsAt: "2026-12-13T14:02:36Z",
  });

  const closed = {
    conversation_id: "cnv_1",
    message_id: "msg_1",
    attachment_id: "att_1",
    reason: "opens_used",
    closed_at: "2026-12-13T14:04:06Z",
  };
  assert.deepEqual(toWebhookEvent(event("attachment.closed", closed))?.data, {
    conversationId: "cnv_1",
    messageId: "msg_1",
    attachmentId: "att_1",
    reason: "opens_used",
    closedAt: "2026-12-13T14:04:06Z",
  });
  assert.throws(() => toWebhookEvent(event("attachment.closed")), TypeError);
});

test("a stopped reply is typed, so the agent's server can stop its model", () => {
  const typed = toWebhookEvent(
    event("message.stream_stopped", {
      reply_id: "rpl_1",
      stopped_by: "bob",
      message: {
        id: "msg_1",
        conversation_id: "cnv_1",
        seq: 4,
        version: 9,
        client_message_id: "r-1",
        sender_id: "concierge",
        type: "text",
        text: "Here are three",
        attachments: [],
        parent_message_id: null,
        metadata: {},
        mentioned_user_ids: [],
        mention_all: false,
        silent: false,
        moderation: "approved",
        moderation_skipped: false,
        created_at: "2026-12-16T09:12:00Z",
        edited_at: null,
        deleted_at: null,
        reactions: [],
        link_preview: null,
      },
    }),
  );
  assert.equal(typed?.type, "message.stream_stopped");
  if (typed?.type !== "message.stream_stopped") return;
  assert.equal(typed.data.replyId, "rpl_1");
  assert.equal(typed.data.stoppedBy, "bob");
  assert.equal(typed.data.message.text, "Here are three");
});
