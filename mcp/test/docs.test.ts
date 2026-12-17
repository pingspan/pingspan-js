// docs_search and docs_read over an in-memory connection, against a stand-in for the docs
// host's fetch: the published docs' search index only exists in production.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChatServer } from "@pingspan/sdk/server";
import { loadConfig } from "../dist/config.js";
import { Docs, MAX_PAGE_CHARS } from "../dist/docs.js";
import { createServer } from "../dist/server.js";

interface Seen {
  url: string;
  headers: Record<string, string>;
}

/** A docs host that answers with `respond`, recording what it was asked. */
function host(respond: (url: URL) => Response) {
  const seen: Seen[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    seen.push({ url: url.href, headers: { ...(init?.headers as Record<string, string>) } });
    return respond(url);
  };
  return { fetch, seen };
}

async function connect(docs: Docs) {
  const server = createServer(new ChatServer({ apiKey: "sk_test_unit" }), docs);
  const client = new Client({ name: "unit", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { error: result.isError === true, data: result.structuredContent, text: result.content };
}

const answer = {
  query: "verify webhooks",
  results: [
    {
      title: "Receive webhooks",
      url: "https://pingspan.dev/docs/guides/webhooks/",
      markdown_url: "https://pingspan.dev/docs/guides/webhooks.md",
      score: 0.9,
      passages: ["Verify the signature first."],
    },
  ],
};

test("docs_search asks the docs search URL for JSON and returns its results", async () => {
  const docs = host(() => Response.json(answer));
  const client = await connect(new Docs({ fetch: docs.fetch, searchKey: "k".repeat(32) }));
  const result = await call(client, "docs_search", { query: "  verify webhooks " });
  assert.equal(result.error, false);
  assert.deepEqual(result.data, answer);
  assert.equal(docs.seen[0]?.url, "https://pingspan.dev/docs/.well-known/search?q=verify+webhooks");
  assert.equal(docs.seen[0]?.headers["Accept"], "application/json");
  assert.equal(docs.seen[0]?.headers["Authorization"], `Bearer ${"k".repeat(32)}`);
});

test("docs_search turns the host's failures into fixed errors", async () => {
  const cases: [Response | Error, string][] = [
    [new Response("slow down", { status: 429 }), "docs_rate_limited"],
    [new Response("down", { status: 503 }), "docs_unavailable"],
    // No search endpoint on the host is an outage, not a missing page.
    [new Response("missing", { status: 404 }), "docs_unavailable"],
    [new Response("who", { status: 401 }), "DOCS_SEARCH_KEY"],
    [Response.json({ results: "no" }), "docs_unavailable"],
    [new Error("offline"), "docs_unavailable"],
  ];
  for (const [response, code] of cases) {
    const docs = new Docs({
      fetch: async () => {
        if (response instanceof Error) throw response;
        return response;
      },
    });
    const result = await call(await connect(docs), "docs_search", { query: "push" });
    assert.equal(result.error, true, code);
    assert.match(JSON.stringify(result.text), new RegExp(code));
    assert.doesNotMatch(JSON.stringify(result.text), /slow down|offline|missing|who/);
  }
});

test("docs_read reads a page's Markdown twin by path or url, and cuts a long page", async () => {
  const docs = host((url) =>
    url.pathname === "/docs/sdks/typescript/reference/chat-server.md"
      ? new Response(`# ChatServer\n\n${"x".repeat(MAX_PAGE_CHARS)}`)
      : new Response("# Receive webhooks\n\nVerify the signature first.\n"),
  );
  const client = await connect(new Docs({ fetch: docs.fetch }));
  const byPath = await call(client, "docs_read", { path: "/docs/guides/webhooks/" });
  assert.deepEqual(byPath.data, {
    url: "https://pingspan.dev/docs/guides/webhooks/",
    markdown_url: "https://pingspan.dev/docs/guides/webhooks.md",
    markdown: "# Receive webhooks\n\nVerify the signature first.\n",
    truncated: false,
  });
  await call(client, "docs_read", { path: "https://pingspan.dev/docs/" });
  await call(client, "docs_read", { path: "https://pingspan.dev/docs/guides/webhooks.md#verify" });
  const long = await call(client, "docs_read", {
    path: "/docs/sdks/typescript/reference/chat-server",
  });
  assert.equal((long.data as { truncated: boolean }).truncated, true);
  assert.equal((long.data as { markdown: string }).markdown.length, MAX_PAGE_CHARS);
  assert.deepEqual(
    docs.seen.map((s) => s.url),
    [
      "https://pingspan.dev/docs/guides/webhooks.md",
      "https://pingspan.dev/docs/llms.txt",
      "https://pingspan.dev/docs/guides/webhooks.md",
      "https://pingspan.dev/docs/sdks/typescript/reference/chat-server.md",
    ],
  );
});

test("docs_read refuses anything outside the docs without fetching it", async () => {
  const docs = host(() => new Response("never"));
  const client = await connect(new Docs({ fetch: docs.fetch }));
  for (const path of [
    "https://evil.example/docs/x",
    "/pricing/",
    "/docs/../admin",
    "/docsx/page",
    "//evil.example/docs/",
    "/docs/..%2fadmin",
    "/docs/..%5Cadmin",
  ]) {
    const result = await call(client, "docs_read", { path });
    assert.equal(result.error, true, path);
    assert.match(JSON.stringify(result.text), /not_a_docs_page/);
  }
  assert.equal(docs.seen.length, 0);
  const missing = await call(
    await connect(new Docs({ fetch: async () => new Response("", { status: 404 }) })),
    "docs_read",
    { path: "/docs/nope/" },
  );
  assert.match(JSON.stringify(missing.text), /docs_page_not_found/);
});

test("PINGSPAN_DOCS_URL defaults to the published docs and must not leave the host in clear", () => {
  const key = "sk_test_unit";
  assert.equal(loadConfig({ PINGSPAN_API_KEY: key }).docsUrl, "https://pingspan.dev/docs");
  assert.equal(
    loadConfig({ PINGSPAN_API_KEY: key, PINGSPAN_DOCS_URL: "http://localhost:4321/docs" }).docsUrl,
    "http://localhost:4321/docs",
  );
  assert.throws(() =>
    loadConfig({ PINGSPAN_API_KEY: key, PINGSPAN_DOCS_URL: "http://docs.example.com/docs" }),
  );
  assert.throws(() =>
    loadConfig({ PINGSPAN_API_KEY: key, PINGSPAN_DOCS_URL: "https://pingspan.dev/docs?ref=mcp" }),
  );
});

test("docs_read reports a page whose body stops partway as unavailable", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("# Part"));
      controller.error(new Error("connection reset"));
    },
  });
  const docs = new Docs({ fetch: async () => new Response(body) });
  const result = await call(await connect(docs), "docs_read", { path: "/docs/guides/webhooks/" });
  assert.equal(result.error, true);
  assert.match(JSON.stringify(result.text), /docs_unavailable/);
  assert.doesNotMatch(JSON.stringify(result.text), /connection reset/);
});

test("docs_read reads a published url from a search on another docs host, without userinfo", async () => {
  const docs = host(() => new Response("# Receive webhooks\n"));
  const client = await connect(
    new Docs({ baseUrl: "http://localhost:8787/docs", fetch: docs.fetch }),
  );
  const published = await call(client, "docs_read", {
    path: "https://pingspan.dev/docs/guides/webhooks/",
  });
  assert.equal(published.error, false);
  assert.equal(
    (published.data as { url: string }).url,
    "http://localhost:8787/docs/guides/webhooks/",
  );
  const credentials = await call(client, "docs_read", {
    path: "http://user:pass@localhost:8787/docs/guides/webhooks/",
  });
  assert.equal(credentials.error, false);
  assert.doesNotMatch(JSON.stringify(credentials.text), /user|pass@/);
  assert.deepEqual(
    docs.seen.map((s) => s.url),
    [
      "http://localhost:8787/docs/guides/webhooks.md",
      "http://localhost:8787/docs/guides/webhooks.md",
    ],
  );
  const missing = await call(
    await connect(
      new Docs({
        baseUrl: "http://localhost:8787/docs",
        fetch: async () => new Response("", { status: 404 }),
      }),
    ),
    "docs_read",
    { path: "/docs/nope/" },
  );
  assert.match(JSON.stringify(missing.text), /http:\/\/localhost:8787\/docs\/llms\.txt/);
});

test("docs_read never cuts a page inside a surrogate pair", async () => {
  const docs = new Docs({
    fetch: async () => new Response(`${"x".repeat(MAX_PAGE_CHARS - 1)}\u{1F600}tail`),
  });
  const result = await call(await connect(docs), "docs_read", { path: "/docs/guides/webhooks/" });
  const data = result.data as { markdown: string; truncated: boolean };
  assert.equal(data.truncated, true);
  assert.equal(data.markdown.length, MAX_PAGE_CHARS - 1);
});
