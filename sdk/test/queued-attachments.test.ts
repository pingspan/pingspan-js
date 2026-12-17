// Photos and files queue with their send: a send that attaches a file on the
// device (`{ file: { uri } }`) queues offline, shows the file from its URI, and uploads it
// when the send goes out. The client's file keeper copies a picker's file so it outlives
// the wait, and the copy is released once the send is stored. A refused upload fails the
// send.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ChatClient, type FileKeeper, type LocalMessage } from "../dist/esm/client.js";
import { MemoryStore } from "../dist/esm/store.js";
import { toWireAttachments } from "../dist/esm/types.js";
import { type SeenRequest, useRecordingApi, wireMessage } from "./stand-in-api.ts";

/** How the stand-in API answers createFile: 201, or a refusal. */
let createStatus = 201;
const file = {
  id: "file_1",
  state: "ready",
  name: "beach.jpg",
  content_type: "image/jpeg",
  size_bytes: 3,
  created_at: "2026-12-14T10:00:00Z",
  expires_at: "2100-01-01T00:00:00Z",
};
const { api, seen } = useRecordingApi((r: SeenRequest): [number, unknown] => {
  if (r.method === "POST" && r.url === "/v1/files")
    return createStatus === 201
      ? [
          201,
          {
            ...file,
            state: "pending",
            upload: {
              method: "PUT",
              url: `${api.baseUrl.replace("/v1", "")}/store/upload`,
              headers: { "Content-Type": "image/jpeg" },
              expires_at: "2100-01-01T00:00:00Z",
            },
          },
        ]
      : [createStatus, { error: { code: "file_too_large", message: "too large" } }];
  if (r.method === "PUT") return [200, {}];
  if (r.url === "/v1/files/file_1/complete") return [200, file];
  return [404, {}];
});

/** The frames the client sent; sockets answer hello with welcome and a send with its message. */
const frames: { op: string; ref: string; d: Record<string, unknown> }[] = [];
let online = true;
const realWebSocket = globalThis.WebSocket;
class ReplySocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  constructor() {
    setTimeout(() => (online ? this.onopen?.() : this.onclose?.({ code: 1006, reason: "" })), 0);
  }
  send(data: string) {
    const f = JSON.parse(data);
    frames.push(f);
    const answer = (d: unknown) =>
      setTimeout(
        () => this.onmessage?.({ data: JSON.stringify({ op: "reply", ref: f.ref, ok: true, d }) }),
        0,
      );
    if (f.op === "hello")
      setTimeout(
        () => this.onmessage?.({ data: JSON.stringify({ op: "welcome", ref: f.ref, d: {} }) }),
        0,
      );
    else if (f.op === "send")
      answer(
        wireMessage(1, {
          conversation_id: f.d.conversation_id,
          client_message_id: f.d.client_message_id,
          sender_id: "me",
          type: "attachment",
          text: null,
        }),
      );
    else if (f.ref !== undefined) answer({});
  }
  close(code = 1000) {
    setTimeout(() => this.onclose?.({ code, reason: "" }), 0);
  }
}
beforeEach(() => {
  frames.length = 0;
  online = true;
  createStatus = 201;
  Object.assign(globalThis, { WebSocket: ReplySocket });
});
afterEach(() => {
  Object.assign(globalThis, { WebSocket: realWebSocket });
});

/**
 * A keeper that "copies" a file to `<picked>#kept<n>`, answering `contentType` as the
 * original's type, and records what it released.
 */
function keeper(contentType?: string) {
  const released: string[] = [];
  let n = 0;
  const files: FileKeeper = {
    keep: async () => ({
      uri: `data:image/jpeg;base64,AQID#kept${++n}`,
      ...(contentType === undefined ? {} : { contentType }),
    }),
    release: async (uri) => {
      released.push(uri);
    },
  };
  return { files, released };
}

const picked = "data:image/jpeg;base64,AQID";
const photo = { file: { uri: picked }, name: "beach.jpg", contentType: "image/jpeg" };

async function until(done: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

test("offline, a send of a file on the device queues with its kept copy and shows it", async () => {
  online = false;
  const k = keeper();
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl, files: k.files });
  const chat = client.conversation("c_1");
  const pending: LocalMessage[] = [];
  chat.on("message.pending", (l) => pending.push(l));
  chat.send({ attachments: [photo] }).catch(() => undefined);
  await until(() => pending.length > 0);
  const [w] = await chat.writes();
  assert.equal(w?.kind, "send");
  assert.deepEqual(w?.kind === "send" ? w.kept : null, [`${picked}#kept1`]);
  assert.deepEqual(pending[0]?.attachments, [{ ...photo, file: { uri: `${picked}#kept1` } }]);
  assert.deepEqual(
    seen.filter((r) => r.url.startsWith("/v1/files")),
    [],
    "nothing uploads offline",
  );
  await client.disconnect();
});

test("the send uploads its file when it goes out, attaches it by id, then releases the copy", async () => {
  const k = keeper();
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl, files: k.files });
  await client.connect();
  const sent = await client.conversation("c_1").send({ attachments: [photo] });
  assert.equal(sent.id, "m_1");
  assert.deepEqual(
    seen.filter((r) => !r.url.startsWith("/v1/conversations")).map((r) => `${r.method} ${r.url}`),
    ["POST /v1/files", "PUT /store/upload", "POST /v1/files/file_1/complete"],
  );
  const send = frames.find((f) => f.op === "send");
  assert.deepEqual(send?.d.attachments, [{ file_id: "file_1" }]);
  await until(() => k.released.length === 1);
  assert.deepEqual(k.released, [`${picked}#kept1`]);
  await client.disconnect();
});

test("a file sent with no type uploads with the type the keeper told", async () => {
  // An Android content:// file has no extension, so its copy has no type of its own.
  const k = keeper("image/heic");
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl, files: k.files });
  try {
    await client.connect();
    await client
      .conversation("c_1")
      .send({ attachments: [{ file: { uri: picked }, name: "IMG_2.heic" }] });
    const created = seen.find((r) => r.method === "POST" && r.url === "/v1/files");
    assert.equal(JSON.parse(created?.body ?? "{}").content_type, "image/heic");
  } finally {
    await client.disconnect();
  }
});

test("a refused upload fails the send, which keeps its file for a retry", async () => {
  createStatus = 413;
  const k = keeper();
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl, files: k.files });
  await client.connect();
  const chat = client.conversation("c_1");
  await assert.rejects(chat.send({ attachments: [photo] }), { code: "file_too_large" });
  const [w] = await chat.writes();
  assert.equal(w?.state, "failed");
  assert.equal(frames.filter((f) => f.op === "send").length, 0);
  assert.deepEqual(k.released, []);
  await client.disconnect();
});

test("a file on the device never reaches the wire as it is", () => {
  assert.throws(() => toWireAttachments([photo]), { code: "invalid_request" });
});

test("an upload the API answers with a 5xx keeps the send queued, not failed", async (t) => {
  const creates = () => seen.filter((r) => r.url === "/v1/files").length;
  // createFile's retries wait no backoff; the queue's after them waits its whole step.
  t.mock.method(Math, "random", () => (creates() >= 4 ? 1 : 0));
  createStatus = 503;
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl });
  await client.connect();
  const chat = client.conversation("c_1");
  const failed: unknown[] = [];
  chat.on("write.failed", (f) => failed.push(f));
  // createFile is tried four times (its retries), then the queue defers the send. Closed
  // during the last try, the client sends nothing more: the queue once could try
  // the upload again first, and that upload's retries landed in the next test.
  chat.send({ attachments: [photo] }).catch(() => undefined);
  await until(() => creates() >= 4);
  await client.disconnect();
  // Deferred, the send is queued again, not failed.
  while ((await chat.writes())[0]?.state !== "queued") await new Promise((r) => setTimeout(r, 2));
  assert.deepEqual(failed, []);
  assert.equal(creates(), 4);
});

test("the same file twice in one send uploads a file for each", async () => {
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl });
  await client.connect();
  await client.conversation("c_1").send({ attachments: [photo, photo] });
  assert.equal(seen.filter((r) => r.method === "POST" && r.url === "/v1/files").length, 2);
  await client.disconnect();
});

test("a kept copy is named after the file picked when the send names none", async () => {
  const k = keeper();
  const client = new ChatClient({ token: "t", apiUrl: api.baseUrl, files: k.files });
  online = false;
  const chat = client.conversation("c_1");
  const pending: LocalMessage[] = [];
  chat.on("message.pending", (l) => pending.push(l));
  chat
    .send({
      attachments: [{ file: { uri: "file:///cache/IMG_1.jpg" }, contentType: "image/jpeg" }],
    })
    .catch(() => undefined);
  await until(() => pending.length > 0);
  assert.equal((pending[0]?.attachments[0] as { name?: string } | undefined)?.name, "IMG_1.jpg");
  await client.disconnect();
});

test("a send saved on an earlier run finds its copy where the keeper locates it now", async () => {
  online = false;
  const store = new MemoryStore();
  const k = keeper();
  const before = new ChatClient({ token: "t", apiUrl: api.baseUrl, store, files: k.files });
  before
    .conversation("c_1")
    .send({ attachments: [photo] })
    .catch(() => undefined);
  while ((await store.writes()).length === 0) await new Promise((r) => setTimeout(r, 2));
  await before.disconnect();
  const moved = `${picked}#kept1`;
  const after = new ChatClient({
    token: "t",
    apiUrl: api.baseUrl,
    store,
    files: { ...k.files, locate: (uri) => (uri === moved ? `${picked}#moved` : uri) },
  });
  try {
    const [w] = await after.conversation("c_1").writes();
    assert.deepEqual(w?.kind === "send" ? w.kept : null, [`${picked}#moved`]);
    assert.deepEqual(w?.kind === "send" ? w.attachments : null, [
      { ...photo, file: { uri: `${picked}#moved` } },
    ]);
  } finally {
    await after.disconnect();
  }
});
