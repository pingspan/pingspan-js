// Uploads to managed storage: createFile, a PUT of the bytes to the presigned
// URL with its headers, then completeFile, against a stand-in API and object store.
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { beforeEach, test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatServer } from "../dist/esm/server.js";
import { toWireAttachments } from "../dist/esm/types.js";
import { useStandInApi } from "./stand-in-api.ts";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

const seen: Seen[] = [];
/** How the stand-in store answers each PUT, in order; 200 once these run out. */
let putAnswers: number[] = [];
/** Called with each request as it ends, before its answer; completeFile answers after `completeMs`. */
let onRequest: (method: string, url: string) => void = () => undefined;
let completeMs = 0;
/** Leaves each PUT unanswered. */
let holdPut = false;

const api = useStandInApi((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    onRequest(req.method ?? "", req.url ?? "");
    const file = {
      id: "file_1",
      state: "pending",
      name: "beach.jpg",
      content_type: "image/jpeg",
      size_bytes: 3,
      created_at: "2026-12-09T10:00:00Z",
      expires_at: "2026-12-09T11:00:00Z",
    };
    if (req.method === "POST" && req.url === "/v1/files") {
      const declared = JSON.parse(body.toString()) as Record<string, unknown>;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...file,
          ...declared,
          upload: {
            method: "PUT",
            url: `${api.baseUrl.replace("/v1", "")}/store/upload?sig=1`,
            headers: { "Content-Type": declared.content_type },
            expires_at: "2026-12-09T10:15:00Z",
          },
        }),
      );
    } else if (req.method === "PUT" && req.url?.startsWith("/store/")) {
      if (holdPut) return; // never answered: the bytes are still on their way
      res.writeHead(putAnswers.shift() ?? 200);
      res.end();
    } else if (req.method === "POST" && req.url === "/v1/files/file_1/complete") {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...file, state: "ready" }));
      }, completeMs);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
});
beforeEach(() => {
  seen.length = 0;
  putAnswers = [];
  onRequest = () => undefined;
  completeMs = 0;
  holdPut = false;
});

const chat = () => new ChatServer({ apiKey: "sk_test_x", baseUrl: api.baseUrl });

test("upload declares the file, puts its bytes with the signed headers, then completes it", async () => {
  const file = await chat().files.upload({
    file: new Uint8Array([1, 2, 3]),
    name: "beach.jpg",
    contentType: "image/jpeg",
  });
  assert.equal(file.state, "ready");
  assert.equal(file.id, "file_1");
  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.url.split("?")[0]}`),
    ["POST /v1/files", "PUT /store/upload", "POST /v1/files/file_1/complete"],
  );
  const [create, put, complete] = seen;
  assert.deepEqual(JSON.parse(create?.body.toString() ?? ""), {
    name: "beach.jpg",
    content_type: "image/jpeg",
    size_bytes: 3,
  });
  assert.ok(create?.headers["idempotency-key"]);
  assert.ok(complete?.headers["idempotency-key"]);
  // The bytes go to the store, never with the API key.
  assert.equal(put?.headers["content-type"], "image/jpeg");
  assert.equal(put?.headers["content-length"], "3");
  assert.equal(put?.headers.authorization, undefined);
  assert.deepEqual([...(put?.body ?? [])], [1, 2, 3]);
});

test("a Blob gives its type, and a declared type re-types it for the PUT", async () => {
  await chat().files.upload({ file: new Blob(["abc"], { type: "image/png" }), name: "a.png" });
  assert.equal(seen[1]?.headers["content-type"], "image/png");
  seen.length = 0;
  await chat().files.upload({
    file: new Blob(["abc"], { type: "application/octet-stream" }),
    name: "a.jpg",
    contentType: "image/jpeg",
  });
  assert.equal(JSON.parse(seen[0]?.body.toString() ?? "").content_type, "image/jpeg");
  assert.equal(seen[1]?.headers["content-type"], "image/jpeg");
});

test("a URI is read through the platform's fetch, and names the file by its last segment", async () => {
  const uri = `${api.baseUrl.replace("/v1", "")}/files/photo%201.jpg`;
  // The stand-in answers 404 to that path: a URI that cannot be read fails before any upload.
  await assert.rejects(chat().files.upload({ file: { uri } }), { code: "file_unreadable" });
  assert.deepEqual(
    seen.map((s) => s.method),
    ["GET"],
  );
  seen.length = 0;
  // A data: URL has no path to name the file by, so it needs a name.
  await assert.rejects(chat().files.upload({ file: { uri: "data:image/gif;base64,R0lGOA==" } }), {
    code: "invalid_request",
  });
  assert.equal(seen.length, 0);
  await chat().files.upload({ file: { uri: "data:image/gif;base64,R0lGOA==" }, name: "x.gif" });
  assert.equal(JSON.parse(seen[0]?.body.toString() ?? "").content_type, "image/gif");
});

test("bytes need a name and a type", async () => {
  await assert.rejects(chat().files.upload({ file: new Uint8Array([1]), contentType: "a/b" }), {
    code: "invalid_request",
  });
  await assert.rejects(chat().files.upload({ file: new Uint8Array([1]), name: "a" }), {
    code: "invalid_request",
  });
  assert.equal(seen.length, 0);
});

test("a PUT the store fails for a moment is retried; one it refuses fails as upload_refused", async () => {
  putAnswers = [503];
  await chat().files.upload({ file: new Uint8Array([1, 2, 3]), name: "a", contentType: "a/b" });
  assert.equal(seen.filter((s) => s.method === "PUT").length, 2);
  seen.length = 0;
  putAnswers = [403];
  await assert.rejects(
    chat().files.upload({ file: new Uint8Array([1, 2, 3]), name: "a", contentType: "a/b" }),
    { code: "upload_refused", status: 403 },
  );
  // Nothing is completed after a refused PUT.
  assert.deepEqual(
    seen.map((s) => s.method),
    ["POST", "PUT"],
  );
});

test("an aborted upload fails as upload_aborted", async () => {
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(
    chat().files.upload({
      file: new Uint8Array([1]),
      name: "a",
      contentType: "a/b",
      signal: stop.signal,
    }),
    { code: "upload_aborted" },
  );
  // Aborted before it began, no file is declared.
  assert.equal(seen.length, 0);
});

const abortedUpload = (signal: AbortSignal) =>
  assert.rejects(
    chat().files.upload({
      file: new Uint8Array([1]),
      name: "a",
      contentType: "a/b",
      signal,
    }),
    { code: "upload_aborted" },
  );

test("an abort while the file is completed fails the upload at once", async () => {
  const stop = new AbortController();
  completeMs = 2_000; // the preview takes a while
  onRequest = (_, url) => url.endsWith("/complete") && stop.abort();
  const start = Date.now();
  await abortedUpload(stop.signal);
  assert.ok(Date.now() - start < 1_000, "the upload waited for completeFile");
});

test("an abort while a failed PUT waits to be tried again fails the upload at once", async (t) => {
  const stop = new AbortController();
  putAnswers = [503, 503];
  t.mock.method(Math, "random", () => 1); // the first backoff is its whole 500 ms
  onRequest = (method) => method === "PUT" && setTimeout(() => stop.abort(), 50);
  const start = Date.now();
  await abortedUpload(stop.signal);
  assert.ok(Date.now() - start < 400, "the upload waited out the backoff");
  assert.equal(seen.filter((s) => s.method === "PUT").length, 1);
});

test("a received external attachment sent on as it is goes by its URL, not as a file", () => {
  const external = {
    fileId: null,
    url: "https://cdn.test/a.png",
    contentType: "image/png",
    sizeBytes: 3,
  };
  assert.deepEqual(toWireAttachments([external, { fileId: "file_1" }]), [
    {
      url: "https://cdn.test/a.png",
      key: null,
      content_type: "image/png",
      size_bytes: 3,
      thumbnail_url: null,
      width: null,
      height: null,
      duration_ms: null,
    },
    { file_id: "file_1" },
  ]);
});

test("a media service file goes by its storage and key, with no URL", () => {
  assert.deepEqual(
    toWireAttachments([
      {
        storage: "cloudflare_stream",
        key: "0123456789abcdef0123456789abcdef",
        contentType: "video/mp4",
        sizeBytes: 4_200_000,
        durationMs: 12_000,
      },
    ]),
    [
      {
        storage: "cloudflare_stream",
        key: "0123456789abcdef0123456789abcdef",
        content_type: "video/mp4",
        size_bytes: 4_200_000,
        width: null,
        height: null,
        duration_ms: 12_000,
      },
    ],
  );
});

test("mediaServices.put sends the service's keys under its own name", async () => {
  await chat()
    .mediaServices.put({
      service: "cloudflare_images",
      accountHash: "Vi7wi5KSItxGFsWRG2Us6Q",
      signingKey: "0123456789abcdef0123456789abcdef",
      variant: "public",
      variants: { full: "w1600" },
      deliveryBaseUrl: "https://images.example.com/cdn-cgi/imagedelivery",
    })
    .catch(() => undefined);
  const put = seen.find((s) => s.method === "PUT");
  assert.equal(put?.url, "/v1/media_services/cloudflare_images");
  assert.deepEqual(JSON.parse(put?.body.toString() ?? "{}"), {
    cloudflare_images: {
      account_hash: "Vi7wi5KSItxGFsWRG2Us6Q",
      signing_key: "0123456789abcdef0123456789abcdef",
      variant: "public",
      thumbnail_variant: null,
      variants: { full: "w1600" },
      delivery_base_url: "https://images.example.com/cdn-cgi/imagedelivery",
    },
  });
});

test("mediaServices.put sends testKey as test_key so the keys are checked before they save", async () => {
  await chat()
    .mediaServices.put({
      service: "cloudflare_stream",
      customerCode: "f33zs165nr7gyfy4",
      keyId: "8f926b2b01f383510025a78a4dcbf6a0",
      privateKey: "LS0t",
      testKey: "0123456789abcdef0123456789abcdef",
    })
    .catch(() => undefined);
  const put = seen.find((s) => s.method === "PUT");
  assert.deepEqual(JSON.parse(put?.body.toString() ?? "{}"), {
    cloudflare_stream: {
      customer_code: "f33zs165nr7gyfy4",
      key_id: "8f926b2b01f383510025a78a4dcbf6a0",
      private_key: "LS0t",
    },
    test_key: "0123456789abcdef0123456789abcdef",
  });
});

test("mediaFiles.register posts the file with the owner's id as the API names it", async () => {
  await chat()
    .mediaFiles.register({
      storage: "cloudflare_stream",
      key: "0123456789abcdef0123456789abcdef",
      ownerUserId: "alice",
      state: "processing",
    })
    .catch(() => undefined);
  const post = seen.find((s) => s.method === "POST");
  assert.equal(post?.url, "/v1/media_files");
  assert.deepEqual(JSON.parse(post?.body.toString() ?? "{}"), {
    storage: "cloudflare_stream",
    key: "0123456789abcdef0123456789abcdef",
    owner_user_id: "alice",
    state: "processing",
  });
});

test("mediaFiles.setState puts the file and its new state", async () => {
  await chat()
    .mediaFiles.setState("cloudflare_stream", "0123456789abcdef0123456789abcdef", "ready")
    .catch(() => undefined);
  const put = seen.find((s) => s.method === "PUT");
  assert.equal(put?.url, "/v1/media_files/state");
  assert.deepEqual(JSON.parse(put?.body.toString() ?? "{}"), {
    storage: "cloudflare_stream",
    key: "0123456789abcdef0123456789abcdef",
    state: "ready",
  });
});

test("mediaFiles.reference asks for the file by storage and key", async () => {
  await chat()
    .mediaFiles.reference("cloudflare_images", "2cdc28f0-017a-49c4-9ed7-87056c83901")
    .catch(() => undefined);
  const get = seen.find((s) => s.method === "GET");
  assert.equal(
    get?.url,
    "/v1/media_references?storage=cloudflare_images&key=2cdc28f0-017a-49c4-9ed7-87056c83901",
  );
});

test("an abort while the bytes are put fails the upload, and nothing is completed", async () => {
  const stop = new AbortController();
  holdPut = true;
  onRequest = (method) => method === "PUT" && stop.abort();
  await assert.rejects(
    chat().files.upload({
      file: new Uint8Array([1, 2, 3]),
      name: "a",
      contentType: "a/b",
      signal: stop.signal,
    }),
    { code: "upload_aborted" },
  );
  assert.deepEqual(
    seen.map((s) => s.method),
    ["POST", "PUT"],
  );
});

test("onProgress reports every byte sent once the PUT is done", async () => {
  const progress: { sentBytes: number; totalBytes: number }[] = [];
  await chat().files.upload({
    file: new Uint8Array([1, 2, 3]),
    name: "a",
    contentType: "a/b",
    onProgress: (p) => progress.push(p),
  });
  assert.deepEqual(progress.at(-1), { sentBytes: 3, totalBytes: 3 });
});
