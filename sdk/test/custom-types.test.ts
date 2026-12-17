// Custom message types: a message's customType read from the wire, kept in
// quotes, cleared by a delete, sent by the server client, and given to the pre-send hook.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { toLocal } from "../dist/esm/inbox-writes.js";
import { tombstoneOf } from "../dist/esm/message-overlay.js";
import { ChatServer } from "../dist/esm/server.js";
import { quoteOf, toMessage, type WireMessage } from "../dist/esm/types.js";
import { toBeforeSendEvent } from "../dist/esm/webhooks.js";
import { useRecordingApi } from "./stand-in-api.ts";

const flights = { flights: [{ from: "LHR", to: "JFK" }] };

const wire = (extra: Partial<WireMessage>): WireMessage => ({
  id: "m_1",
  conversation_id: "c_1",
  seq: 1,
  version: 1,
  client_message_id: "cm_1",
  sender_id: "agent_1",
  type: "custom",
  custom_type: "flight_options",
  text: null,
  attachments: [],
  parent_message_id: null,
  parent: null,
  metadata: flights,
  mentioned_user_ids: [],
  mention_all: false,
  silent: false,
  moderation: "allowed",
  moderation_skipped: false,
  created_at: "2026-12-16T10:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
  ...extra,
});

test("a custom message keeps its custom type through quotes, and a delete clears it", () => {
  const m = toMessage(wire({}));
  assert.equal(m.type, "custom");
  assert.equal(m.customType, "flight_options");
  assert.equal(m.text, null);
  assert.deepEqual(m.metadata, flights);
  assert.equal(quoteOf(m).customType, "flight_options");

  const gone = tombstoneOf(m, "2026-12-16T10:01:00Z");
  assert.equal(gone.customType, null);
  assert.equal(gone.type, "text");

  // A server from before custom types leaves the field out.
  const { custom_type: _custom, ...old } = wire({ type: "text", text: "hi" });
  assert.equal(toMessage(old as WireMessage).customType, null);
});

test("a queued send shows its custom type while it waits", () => {
  const local = toLocal({
    kind: "send",
    id: "cm_1",
    conversationId: "c_1",
    state: "queued",
    error: null,
    text: null,
    attachments: [],
    parentMessageId: null,
    metadata: flights,
    customType: "flight_options",
  });
  assert.equal(local.customType, "flight_options");
});

const { api, seen } = useRecordingApi(() => [201, wire({})]);

test("the server client sends a custom type with metadata alone", async () => {
  const server = new ChatServer({ apiKey: "sk_test_x", baseUrl: api.baseUrl });
  const m = await server.messages.send("c_1", {
    senderId: "agent_1",
    customType: "flight_options",
    metadata: flights,
  });
  assert.equal(m.customType, "flight_options");
  const body = JSON.parse(seen[0]?.body ?? "{}");
  assert.equal(body.custom_type, "flight_options");
  assert.deepEqual(body.metadata, flights);
  assert.equal(body.text, undefined);
});

test("the pre-send hook reads the custom type of the draft", () => {
  const event = toBeforeSendEvent({
    type: "message.before_send",
    timestamp: "2026-12-16T10:00:00.000Z",
    data: {
      conversation_id: "c_1",
      sender_id: "agent_1",
      request: null,
      context: [],
      message: {
        id: null,
        client_message_id: "cm_1",
        type: "custom",
        custom_type: "flight_options",
        text: null,
        attachments: [],
        parent_message_id: null,
        metadata: flights,
      },
    },
  });
  assert.equal(event?.message.type, "custom");
  assert.equal(event?.message.customType, "flight_options");
});
