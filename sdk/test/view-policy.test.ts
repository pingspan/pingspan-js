// View-policy files: a send carries the policy, a read carries the view with
// no links, the server reads one file's links through openAttachment, a member closes a
// window early, and attachmentViewer says what a member may still open.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { type Attachment, attachmentViewer, ChatClient } from "../dist/esm/client.js";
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
        closed_at: null,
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
        closedAt: null,
      },
    ],
  });
  assert.equal(linksExpireAt(m), null);
  // A copy stored before closing existed, such as a report's, has no closed_at.
  const { closed_at: _closed, ...older } = withheld.view.opened_by[0];
  const [copy] = toMessage(
    wire([{ ...withheld, view: { ...withheld.view, opened_by: [older] } }]),
  ).attachments;
  assert.equal(copy?.view?.openedBy[0]?.closedAt, null);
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

/** An unsigned JWT naming `sub`: the client reads it only to know its user. */
const tokenFor = (sub: string) =>
  `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub, tid: "env_1" })).replace(/=+$/, "")}.sig`;

test("a member closes their window with its own key and gets the message after it", async () => {
  const client = new ChatClient({ token: tokenFor("bob"), apiUrl: api.baseUrl });
  seen.length = 0;
  const m = await client.conversation("c_1").closeAttachment("m_1", "att_1");
  assert.equal(m.id, "m_1");
  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.url}`),
    ["POST /v1/conversations/c_1/messages/m_1/attachments/att_1/views/close"],
  );
  // Keyed, so a retry after a lost answer cannot close a window opened since.
  assert.match(seen[0]?.idempotencyKey ?? "", /^[0-9a-f-]{36}$/);
  await client.disconnect();
});

const at = (iso: string) => Date.parse(iso);
/** The test file with bob's entry replaced (or removed with null) and the view's fields. */
const file = (
  entry: Partial<(typeof withheld.view.opened_by)[number]> | null,
  view: Partial<typeof withheld.view> = {},
): Attachment => {
  const opener = { ...withheld.view.opened_by[0], ...entry };
  const [a] = toMessage(
    wire([
      { ...withheld, view: { ...withheld.view, ...view, opened_by: entry ? [opener] : [] } },
    ]),
  ).attachments;
  assert.ok(a);
  return a;
};

test("a member who never opened may open while opens are left, until it expires", () => {
  const a = file(null, { max_opens: 2 });
  assert.deepEqual(attachmentViewer(a, "bob", at("2026-12-13T10:00:00Z")), {
    canOpen: true,
    opensLeft: 2,
    windowEndsAt: null,
    changesAt: "2026-12-27T10:00:00.000Z",
  });
  assert.equal(attachmentViewer(a, "bob", at("2026-12-27T10:00:00Z"))?.canOpen, false);
  const { view: _, ...plain } = withheld;
  const [none] = toMessage(wire([plain])).attachments;
  assert.ok(none);
  assert.equal(attachmentViewer(none, "bob"), null);
});

test("an open window shows until it ends; no new one opens while its links last", () => {
  const a = file({});
  assert.deepEqual(attachmentViewer(a, "bob", at("2026-12-13T10:00:05Z")), {
    canOpen: true,
    opensLeft: 0,
    windowEndsAt: "2026-12-13T10:00:10Z",
    changesAt: "2026-12-13T10:00:10.000Z",
  });
  // The window ended: an open would only give its links again, for 90 s from the open.
  assert.deepEqual(attachmentViewer(a, "bob", at("2026-12-13T10:00:30Z")), {
    canOpen: false,
    opensLeft: 0,
    windowEndsAt: null,
    changesAt: "2026-12-13T10:01:30.000Z",
  });
  assert.deepEqual(attachmentViewer(a, "bob", at("2026-12-13T10:01:30Z")), {
    canOpen: false,
    opensLeft: 0,
    windowEndsAt: null,
    changesAt: null,
  });
  // With an open left, the next window opens once those links end.
  const two = file({}, { max_opens: 2 });
  assert.equal(attachmentViewer(two, "bob", at("2026-12-13T10:00:30Z"))?.canOpen, false);
  assert.equal(attachmentViewer(two, "bob", at("2026-12-13T10:01:30Z"))?.canOpen, true);
});

test("a window the member closed gives nothing again; a next one needs an open left", () => {
  const closed = { window_ends_at: "2026-12-13T10:00:04Z", closed_at: "2026-12-13T10:00:04Z" };
  assert.deepEqual(attachmentViewer(file(closed), "bob", at("2026-12-13T10:00:05Z")), {
    canOpen: false,
    opensLeft: 0,
    windowEndsAt: null,
    changesAt: null,
  });
  const again = attachmentViewer(file(closed, { max_opens: 2 }), "bob", at("2026-12-13T10:00:05Z"));
  assert.equal(again?.canOpen, true);
  assert.equal(again?.opensLeft, 1);
});

test("a closed view opens for nobody", () => {
  const a = file({}, { state: "closed", closed_at: "2026-12-13T10:00:06Z" });
  assert.equal(attachmentViewer(a, "bob", at("2026-12-13T10:00:07Z"))?.canOpen, false);
  assert.equal(attachmentViewer(a, "ana", at("2026-12-13T10:00:07Z"))?.canOpen, false);
});
