// View-policy files (ADR-0085): a send carries the policy, a read carries the view with
// no links, and the server reads one file's links through openAttachment.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatServer } from "../dist/esm/server.js";
import { linksExpireAt, toMessage, type WireMessage } from "../dist/esm/types.js";
import { useRecordingApi } from "./stand-in-api.ts";

const withheld = {
  id: "att_1",
  storage: "cloudflare_images",
  file_id: null,
  name: null,
  key: null,
  content_type: "image/jpeg",
  size_bytes: 10,
  url: "",
  thumbnail_url: "",
  expires_at: null,
  width: 1080,
  height: 1350,
  duration_ms: null,
  labels: [],
  view: {
    open_seconds: 10,
    max_opens: 1,
    expires_at: "2026-12-27T10:00:00Z",
    state: "open",
    closed_at: null,
    opened_by: [
      {
        user_id: "bob",
        opens: 1,
        opened_at: "2026-12-13T10:00:00Z",
        window_ends_at: "2026-12-13T10:00:10Z",
      },
    ],
  },
} as const;

const wire = (attachments: unknown[]): WireMessage =>
  ({
    id: "m_1",
    conversation_id: "c_1",
    seq: 1,
    version: 2,
    client_message_id: "cm_1",
    sender_id: "u_1",
    type: "attachment",
    text: null,
    attachments,
    parent_message_id: null,
    metadata: {},
    mentioned_user_ids: [],
    mention_all: false,
    silent: false,
    moderation: "approved",
    moderation_skipped: false,
    created_at: "2026-12-13T10:00:00Z",
    edited_at: null,
    deleted_at: null,
    reactions: [],
    link_preview: null,
  }) as WireMessage;

test("a withheld file reads its view and no links, and renews nothing", () => {
  const m = toMessage(wire([withheld]));
  const [a] = m.attachments;
  assert.equal(a?.url, "");
  assert.deepEqual(a?.view, {
    openSeconds: 10,
    maxOpens: 1,
    expiresAt: "2026-12-27T10:00:00Z",
    state: "open",
    closedAt: null,
    openedBy: [
      {
        userId: "bob",
        opens: 1,
        openedAt: "2026-12-13T10:00:00Z",
        windowEndsAt: "2026-12-13T10:00:10Z",
      },
    ],
  });
  assert.equal(linksExpireAt(m), null);
  const { view: _, ...plain } = withheld;
  assert.equal("view" in (toMessage(wire([plain])).attachments[0] ?? {}), false);
});

test("an Images file's named sizes read as variants, and a file without them has none", () => {
  const sized = {
    ...withheld,
    view: undefined,
    key: "k",
    url: "https://imagedelivery.net/h/k/public?sig=a",
    variants: { full: "https://imagedelivery.net/h/k/w1600?sig=b" },
  };
  const [a, b] = toMessage(wire([sized, { ...sized, variants: undefined }])).attachments;
  assert.deepEqual(a?.variants, { full: "https://imagedelivery.net/h/k/w1600?sig=b" });
  assert.equal("variants" in (b ?? {}), false);
});

test("a processing file reads its state, and a ready one has none", () => {
  const processing = { ...withheld, view: undefined, key: "k", state: "processing" };
  const [a, b] = toMessage(wire([processing, { ...processing, state: undefined }])).attachments;
  assert.equal(a?.state, "processing");
  assert.equal("state" in (b ?? {}), false);
});

const { api, seen } = useRecordingApi((req) => [
  200,
  req.url.endsWith("/views")
    ? {
        url: "https://imagedelivery.net/h/k/public?sig=a",
        thumbnail_url: null,
        variants: {},
        expires_at: "2026-12-13T10:01:30Z",
        window_ends_at: null,
        opens_left: null,
      }
    : wire([withheld]),
]);

test("the server sends a policy and opens a file", async () => {
  const server = new ChatServer({ apiKey: "sk_test_x", baseUrl: api.baseUrl });
  await server.messages.send("c_1", {
    senderId: "u_1",
    attachments: [
      {
        storage: "cloudflare_images",
        key: "photos/a.jpg",
        contentType: "image/jpeg",
        sizeBytes: 10,
        viewPolicy: { openSeconds: 10 },
      },
      { fileId: "file_1", viewPolicy: { openSeconds: 5, maxOpens: 2, expiresAfterSeconds: 60 } },
    ],
  });
  const opened = await server.messages.openAttachment("c_1", "m_1", "att_1");
  assert.deepEqual(opened, {
    url: "https://imagedelivery.net/h/k/public?sig=a",
    thumbnailUrl: null,
    variants: {},
    expiresAt: "2026-12-13T10:01:30Z",
    windowEndsAt: null,
    opensLeft: null,
  });
  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.url}`),
    [
      "POST /v1/conversations/c_1/messages",
      "POST /v1/conversations/c_1/messages/m_1/attachments/att_1/views",
    ],
  );
  const sent = JSON.parse(seen[0]?.body ?? "{}");
  assert.deepEqual(
    sent.attachments.map((a: { view_policy: unknown }) => a.view_policy),
    [
      { open_seconds: 10, max_opens: 1, expires_after_seconds: null },
      { open_seconds: 5, max_opens: 2, expires_after_seconds: 60 },
    ],
  );
});
