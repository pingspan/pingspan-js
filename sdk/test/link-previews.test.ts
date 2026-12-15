// Link previews (ADR-0068): finding the link PingSpan previews, the composer's delayed
// lookups, and the server client's requests, against a stand-in API.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { firstLink } from "../dist/esm/client.js";
import { LinkPreviews, lookupTransition } from "../dist/esm/link-previews.js";
import { ChatServer } from "../dist/esm/server.js";
import { linksExpireAt, toMessage, type WireMessage } from "../dist/esm/types.js";
import { useRecordingApi } from "./stand-in-api.ts";

test("firstLink takes the first https link, without the punctuation that ends its sentence", () => {
  // The same cases as Core's LinkPreview.first_url/2, so a composer previews the link the
  // send does.
  for (const [text, url] of [
    ["see https://example.com/a.", "https://example.com/a"],
    ["(see https://example.com/a)", "https://example.com/a"],
    [
      "https://en.wikipedia.org/wiki/Elixir_(language)!",
      "https://en.wikipedia.org/wiki/Elixir_(language)",
    ],
    ["one https://a.example/x, two https://b.example/y", "https://a.example/x"],
    ['"https://example.com/q?x=1&y=2"', "https://example.com/q?x=1&y=2"],
    ["<https://example.com/b>", "https://example.com/b"],
    ["看这个https://example.com/a，很好", "https://example.com/a"],
    ["https://example.com/a next", "https://example.com/a"],
    ["Https://example.com/A", "https://example.com/A"],
  ])
    assert.equal(firstLink(text), url, text);
  for (const text of [
    "http://example.com",
    "https://user:pw@example.com/",
    // PingSpan reads the host and user info as written, where `new URL` would not.
    "https:///example.com",
    "https://@example.com/",
    "https://",
    `https://example.com/${"a".repeat(2100)}`,
    "no link here",
    null,
  ])
    assert.equal(firstLink(text), null, String(text));
});

const preview = (expiresAt: string) => ({
  url: "https://example.com/a",
  title: "A page",
  description: null,
  site_name: "Example",
  image: { url: "https://files.example/p.webp", width: 512, height: 256, expires_at: expiresAt },
});

const wire = (extra: Partial<WireMessage>): WireMessage => ({
  id: "m_1",
  conversation_id: "c_1",
  seq: 1,
  version: 1,
  client_message_id: "cm_1",
  sender_id: "u_1",
  type: "text",
  text: "https://example.com/a",
  attachments: [],
  parent_message_id: null,
  metadata: {},
  mentioned_user_ids: [],
  mention_all: false,
  silent: false,
  moderation: "approved",
  moderation_skipped: false,
  created_at: "2026-12-10T10:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
  ...extra,
});

test("a message's preview image is a signed link the renewal of links counts", () => {
  const m = toMessage(wire({ link_preview: preview("2026-12-11T10:00:00Z") }));
  assert.equal(m.linkPreview?.siteName, "Example");
  assert.equal(m.linkPreview?.image?.width, 512);
  assert.equal(linksExpireAt(m), Date.parse("2026-12-11T10:00:00Z"));
  // A server from before link previews leaves the field out.
  const { link_preview: _, ...older } = wire({});
  assert.equal(toMessage(older as WireMessage).linkPreview, null);
});

/** Waits until `done`, failing after a timeout (TEST-9). */
async function until(done: () => boolean, what: string, ms = 2000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("a lookup takes the transitions its table lists and refuses the others", () => {
  for (const [from, event, to] of [
    ["none", "follow", "waiting"],
    ["waiting", "due", "loading"],
    ["waiting", "dropped", "none"],
    ["loading", "answered", "ready"],
    ["loading", "failed", "error"],
    ["ready", "follow", "waiting"],
    ["ready", "dropped", "none"],
    ["error", "follow", "waiting"],
    ["error", "dropped", "none"],
  ] as const)
    assert.equal(lookupTransition(from, event), to);
  for (const [from, event] of [
    ["loading", "dropped"],
    ["none", "due"],
    ["ready", "answered"],
  ] as const)
    assert.throws(() => lookupTransition(from, event), { name: "LookupTransitionError" });
});

test("a link is looked up once it stayed, and one unfollowed before is never looked up", async () => {
  const asked: string[] = [];
  const previews = new LinkPreviews(async (url) => {
    asked.push(url);
    return { url, title: "T", description: null, siteName: null, image: null };
  });
  const stop = previews.follow("https://example.com/a");
  previews.follow("https://example.com/b")();
  assert.equal(previews.state.get().get("https://example.com/a")?.status, "waiting");
  await until(
    () => previews.state.get().get("https://example.com/a")?.status === "ready",
    "the link was answered",
  );
  assert.deepEqual(asked, ["https://example.com/a"]);
  assert.equal(previews.state.get().has("https://example.com/b"), false);
  // A held preview without an image is not looked up again: the follow keeps it ready.
  stop();
  previews.follow("https://example.com/a");
  assert.equal(previews.state.get().get("https://example.com/a")?.status, "ready");
  assert.deepEqual(asked, ["https://example.com/a"]);
});

test("a failed lookup is kept as an error, and the next follow tries again", async () => {
  let fail = true;
  const previews = new LinkPreviews(async () => {
    if (fail) throw new Error("offline");
    return null;
  });
  previews.follow("https://example.com/a")();
  const stop = previews.follow("https://example.com/a");
  await until(
    () => previews.state.get().get("https://example.com/a")?.status === "error",
    "the lookup failed",
  );
  const failed = previews.state.get().get("https://example.com/a");
  assert.equal(failed?.status, "error");
  assert.equal(failed?.status === "error" && failed.error.code, "network_error");
  stop();
  fail = false;
  previews.follow("https://example.com/a");
  await until(
    () => previews.state.get().get("https://example.com/a")?.status === "ready",
    "the second lookup was answered",
  );
  assert.deepEqual(previews.state.get().get("https://example.com/a"), {
    status: "ready",
    preview: null,
  });
});

test("a page that gave nothing is looked up again once PingSpan no longer keeps it", async (t) => {
  let asked = 0;
  const previews = new LinkPreviews(async () => {
    asked++;
    return null;
  });
  const link = "https://example.com/nothing";
  const stop = previews.follow(link);
  await until(() => previews.state.get().get(link)?.status === "ready", "the link was answered");
  stop();
  // Within the hour PingSpan keeps it, a follow keeps the answer.
  previews.follow(link)();
  assert.equal(previews.state.get().get(link)?.status, "ready");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60 * 60_000);
  previews.follow(link);
  assert.equal(previews.state.get().get(link)?.status, "waiting");
  t.mock.restoreAll();
  await until(() => asked === 2, "the link was looked up again");
});

const { api, seen } = useRecordingApi((req) => [
  req.method === "POST" ? 201 : 200,
  req.url.startsWith("/v1/link_preview")
    ? { link_preview: preview("2026-12-11T10:00:00Z") }
    : wire({}),
]);

test("the server client looks a link up, removes a preview and sends without one", async () => {
  const server = new ChatServer({ apiKey: "sk_test_x", baseUrl: api.baseUrl });
  const p = await server.messages.linkPreview("https://example.com/a?b=c&d");
  assert.equal(p?.title, "A page");
  await server.messages.removeLinkPreview("c_1", "m_1");
  await server.messages.send("c_1", {
    senderId: "u_1",
    text: "https://example.com/a",
    skipLinkPreview: true,
  });
  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.url}`),
    [
      "GET /v1/link_preview?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc%26d",
      "DELETE /v1/conversations/c_1/messages/m_1/link_preview",
      "POST /v1/conversations/c_1/messages",
    ],
  );
  assert.equal(JSON.parse(seen[2]?.body ?? "{}").skip_link_preview, true);
});

test("the client looks a link up with its scheme in lowercase, as the API takes it", async () => {
  const { ChatClient } = await import("../dist/esm/client.js");
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request) => {
    asked.push(new URL(String(input)).searchParams.get("url") ?? "");
    return new Response(JSON.stringify({ link_preview: null }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const client = new ChatClient({ token: "t", apiUrl: "http://api.test/v1" });
    const stop = client.linkPreviews.follow("Https://example.com/Post");
    await until(
      () => client.linkPreviews.state.get().get("Https://example.com/Post")?.status === "ready",
      "the lookup answered",
    );
    stop();
    assert.deepEqual(asked, ["https://example.com/Post"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
