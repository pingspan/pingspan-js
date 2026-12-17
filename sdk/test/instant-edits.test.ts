// An edit of a stored message is shown from the write queue before the server answers it,
// and taken off again when the server refuses it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient, type PendingEdit } from "../dist/esm/client.js";
import type { ConversationState } from "../dist/esm/conversation-state.js";
import { flush, holding, type Msg, msg, open, replyToFirst } from "./stand-in-handle.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";

useUnreachableSocket();

/** A stand-in handle holding `held`, whose queue gives `queued` as the edits pending. */
const handle = (held: Msg[], queued: () => Promise<unknown[]> = async () => []) =>
  holding(held, { pendingEdits: queued });

/** Message `seq` as an edit sees it, with `extra` over it. */
const stored = (seq: number, extra: object = {}) =>
  ({ ...msg(seq), metadata: {}, editedAt: null, linkPreview: null, ...extra }) as Msg;

/** One of your edits still queued, as `edit.pending` gives it. */
const pendingEdit = (
  writeId: string,
  message: unknown,
  edit: object,
  at = "2026-12-14T00:00:00.000Z",
) => ({
  writeId,
  conversationId: "c",
  message,
  edit,
  status: "queued",
  createdAt: at,
});

type Shown = Msg & {
  metadata: unknown;
  editedAt: string | null;
  linkPreview: unknown;
  parent?: { text: string; editedAt: string | null } | null;
};
const shownAt = (state: ConversationState, key: string) => {
  const row = state.get().messages.find((r) => r.key === key);
  return (row?.kind === "stored" ? row.message : row?.local) as Shown | undefined;
};

test("queued edits show at once in queue order, until the server's copy", async () => {
  const held = stored(1, { metadata: { a: 1 } });
  const h = handle([held]);
  const state = open(h);
  await state.start();
  h.emit("edit.pending", pendingEdit("e1", "m1", { text: "first" }));
  h.emit(
    "edit.pending",
    pendingEdit("e2", "m1", { metadata: { b: 2 } }, "2026-12-14T00:00:01.000Z"),
  );
  await flush();
  const shown = shownAt(state, "m1");
  assert.equal(shown?.text, "first");
  assert.deepEqual(shown?.metadata, { b: 2 });
  assert.equal(shown?.editedAt, "2026-12-14T00:00:01.000Z");
  // A rebuild with nothing new keeps the same object.
  h.emit("typing", { userId: "bob", state: "start" });
  await flush();
  assert.equal(shownAt(state, "m1"), shown);

  const server = {
    ...held,
    version: 3,
    text: "first",
    metadata: { b: 2 },
    editedAt: "2026-12-14T00:00:02Z",
  };
  h.emit("edit.sent", { writeId: "e1", message: server });
  h.emit("edit.sent", { writeId: "e2", message: server });
  await flush();
  assert.equal(shownAt(state, "m1"), server);
});

test("a refused edit shows the message as it was, and a queued delete wins over an edit", async () => {
  const held = stored(1);
  const h = handle([held]);
  const state = open(h);
  await state.start();
  h.emit("edit.pending", pendingEdit("e1", "m1", { text: "oops" }));
  await flush();
  h.emit("edit.unsent", pendingEdit("e1", "m1", { text: "oops" }));
  await flush();
  assert.equal(shownAt(state, "m1"), held);

  h.emit("edit.pending", pendingEdit("e2", "m1", { text: "again" }));
  h.emit("delete.pending", {
    writeId: "d1",
    conversationId: "c",
    message: "m1",
    status: "queued",
    createdAt: "2026-12-14T00:00:03.000Z",
  });
  await flush();
  assert.equal(shownAt(state, "m1")?.text, null);
});

test("an edit keeps the link preview only while its link stays in the text", async () => {
  const preview = {
    url: "https://a.example",
    title: "A",
    description: null,
    siteName: null,
    image: null,
  };
  const held = stored(1, { text: "see https://a.example", linkPreview: preview });
  const h = handle([held]);
  const state = open(h);
  await state.start();
  h.emit("edit.pending", pendingEdit("e1", "m1", { text: "see https://a.example now" }));
  await flush();
  assert.equal(shownAt(state, "m1")?.linkPreview, preview);
  h.emit("edit.pending", pendingEdit("e2", "m1", { text: "no link" }));
  await flush();
  assert.equal(shownAt(state, "m1")?.linkPreview, null);
  // As the server: only the text's first link keeps it.
  h.emit("edit.pending", pendingEdit("e3", "m1", { text: "see https://a.example." }));
  await flush();
  assert.equal(shownAt(state, "m1")?.linkPreview, preview);
  h.emit(
    "edit.pending",
    pendingEdit("e4", "m1", { text: "https://b.example and https://a.example" }),
  );
  await flush();
  assert.equal(shownAt(state, "m1")?.linkPreview, null);
  h.emit("edit.pending", pendingEdit("e5", "m1", { text: "see https://a.example.com" }));
  await flush();
  assert.equal(shownAt(state, "m1")?.linkPreview, null);
});

test("an edit of a send on its way shows on the send, then on its message", async () => {
  const h = handle([]);
  const state = open(h);
  await state.start();
  h.emit("message.pending", {
    clientMessageId: "x",
    status: "sending",
    text: "typo",
    metadata: {},
  });
  h.emit("edit.pending", pendingEdit("e1", { clientMessageId: "x" }, { text: "fixed" }));
  await flush();
  assert.equal(shownAt(state, "x")?.text, "fixed");
  const message = stored(1, { clientMessageId: "x", senderId: "me", text: "typo" });
  h.emit("message.sent", { clientMessageId: "x", message });
  await flush();
  assert.equal(shownAt(state, "x")?.text, "fixed");
});

test("a reply quotes the edits of its parent while they wait, and drops a refused one", async () => {
  const h = handle([stored(1), replyToFirst(2)]);
  const state = open(h);
  await state.start();
  const quote = () => shownAt(state, "m2")?.parent;
  h.emit("edit.pending", pendingEdit("e1", "m1", { text: "edited" }));
  h.emit(
    "edit.pending",
    pendingEdit("e2", "m1", { metadata: { b: 2 } }, "2026-12-14T00:00:01.000Z"),
  );
  await flush();
  assert.equal(quote()?.text, "edited");
  assert.equal(quote()?.editedAt, "2026-12-14T00:00:01.000Z");
  // The earlier text edit refused: the quote shows the parent's text again.
  h.emit("edit.unsent", pendingEdit("e1", "m1", { text: "edited" }));
  await flush();
  assert.equal(quote()?.text, "hello 1");
});

test("edits still queued at a restart show from the first read", async () => {
  const h = handle([msg(1)], async () => [pendingEdit("e1", "m1", { text: "kept" })]);
  const state = open(h);
  await state.start();
  assert.equal(shownAt(state, "m1")?.text, "kept");
});

test("an edit made offline is pending at once, and stops when discarded", async () => {
  const client = new ChatClient({ token: "t", userId: "ana" });
  const handle = client.conversation("cnv_1");
  const pending: PendingEdit[] = [];
  const unsent: PendingEdit[] = [];
  const shown = new Promise<void>((resolve) =>
    handle.on("edit.pending", (e) => {
      pending.push(e);
      resolve();
    }),
  );
  handle.on("edit.unsent", (e) => unsent.push(e));
  const edited = handle.edit("m1", { text: "hi" });
  edited.catch(() => undefined);
  await shown;
  assert.deepEqual(
    { ...pending[0], writeId: undefined, createdAt: undefined },
    {
      writeId: undefined,
      conversationId: "cnv_1",
      message: "m1",
      edit: { text: "hi" },
      status: "queued",
      createdAt: undefined,
    },
  );
  assert.deepEqual(await handle.pendingEdits(), pending);
  assert.equal(await handle.discard(pending[0]?.writeId ?? ""), true);
  await assert.rejects(edited, { code: "write_discarded" });
  assert.equal(unsent[0]?.writeId, pending[0]?.writeId);
  assert.deepEqual(await handle.pendingEdits(), []);
  await client.disconnect();
});

/**
 * Edit e1 (text A) refused, e2 (text B) queued after it, then e1 retried: retry() puts e1
 * back ahead of e2, so the server ends on B. `seenRefused` is false for a state opened
 * after the refusal, as after a restart.
 */
async function retriedInPlace(seenRefused: boolean) {
  const e1 = pendingEdit("e1", "m1", { text: "A" });
  const e2 = pendingEdit("e2", "m1", { text: "B" }, "2026-12-14T00:00:01.000Z");
  let queue: unknown[] = seenRefused ? [] : [e2];
  const h = handle([stored(1)], async () => queue);
  const state = open(h);
  await state.start();
  if (seenRefused) {
    h.emit("edit.pending", e1);
    await flush();
    h.emit("edit.unsent", e1);
    h.emit("edit.pending", e2);
    await flush();
  }
  assert.equal(shownAt(state, "m1")?.text, "B");
  queue = [e1, e2];
  h.emit("edit.pending", e1);
  await flush();
  assert.equal(shownAt(state, "m1")?.text, "B");
}

test("a refused edit retried shows in its place in the queue, before edits queued since", () =>
  retriedInPlace(true));

test("an edit refused before a restart and retried shows in its place too", () =>
  retriedInPlace(false));
