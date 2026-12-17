// The message box: what submit() sends or edits, the reply and edit modes, and
// the draft kept in the store across a restart.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatClient } from "../dist/esm/client.js";
import { Composer, type ComposerHost, type Draft } from "../dist/esm/composer.js";
import { MemoryStore } from "../dist/esm/store.js";
import type { Message, QuotedMessage } from "../dist/esm/types.js";

const message = (id: string, text: string): Message =>
  ({
    id,
    seq: 1,
    version: 1,
    senderId: "me",
    type: "text",
    text,
    attachments: [],
    createdAt: "2026-12-16T10:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    moderation: "allowed",
  }) as Message;

function host(saved: Draft | null = null) {
  const calls: { sends: unknown[]; edits: unknown[]; drafts: (Draft | null)[] } = {
    sends: [],
    edits: [],
    drafts: [],
  };
  const h: ComposerHost = {
    id: "c1",
    send: async (m) => {
      calls.sends.push(m);
      return message("m9", "x");
    },
    edit: async (id, e) => {
      calls.edits.push([id, e]);
      return message(id, "x");
    },
    queued: async () => true,
    draft: async () => saved,
    saveDraft: async (d) => {
      calls.drafts.push(d);
    },
  };
  return { h, calls };
}

test("a change is told at once and submit sends trimmed text with the reply, then empties the box", async () => {
  const { h, calls } = host();
  const c = new Composer(h);
  let told = 0;
  c.subscribe(() => told++);
  assert.equal(c.get().canSubmit, false);
  c.setText("  hi  ");
  assert.equal(told, 1);
  assert.equal(c.get().canSubmit, true);
  c.reply(message("m1", "parent"));
  await c.submit();
  assert.deepEqual(
    calls.sends.map((m) => ({ ...(m as object), clientMessageId: undefined })),
    [{ text: "hi", parentMessageId: "m1", clientMessageId: undefined }],
  );
  assert.deepEqual([c.get().text, c.get().replyTo, c.get().canSubmit], ["", null, false]);
});

test("files alone can be sent, and removed by id", async () => {
  const { h, calls } = host();
  const c = new Composer(h);
  const [a, b] = c.addAttachments([
    { file: { uri: "file:///a.jpg" } },
    { file: { uri: "file:///b.jpg" } },
  ]);
  assert.ok(a && b);
  c.removeAttachment(a);
  assert.equal(c.get().canSubmit, true);
  await c.submit();
  assert.deepEqual(
    calls.sends.map((m) => ({ ...(m as object), clientMessageId: undefined })),
    [{ attachments: [{ file: { uri: "file:///b.jpg" } }], clientMessageId: undefined }],
  );
});

test("whitespace alone cannot be sent", async () => {
  const { h, calls } = host();
  const c = new Composer(h);
  c.setText("   ");
  assert.equal(c.get().canSubmit, false);
  await c.submit();
  assert.equal(calls.sends.length, 0);
});

test("an edit puts the box aside, saves only a changed text, and gives the box back", async () => {
  const { h, calls } = host();
  const c = new Composer(h);
  c.setText("half written");
  c.edit(message("m3", "old"));
  assert.deepEqual(
    [c.get().text, c.get().editing?.messageId, c.get().canSubmit],
    ["old", "m3", false],
  );
  assert.deepEqual(c.addAttachments([{ file: { uri: "file:///a.jpg" } }]), []);
  c.setText("new");
  await c.submit();
  assert.deepEqual(calls.edits, [["m3", { text: "new" }]]);
  assert.deepEqual([c.get().text, c.get().editing], ["half written", null]);
  c.edit(message("m3", "new"));
  c.cancelEdit();
  assert.equal(c.get().text, "half written");
});

test("a send refused before it queued gives the box back what was sent", async () => {
  const { h } = host();
  h.send = async () => {
    throw new Error("signed_out");
  };
  h.queued = async () => false;
  const c = new Composer(h);
  c.setText("long message");
  await c.submit();
  assert.equal(c.get().text, "long message");
});

test("a send refused in the queue does not reject submit or come back to the box", async () => {
  const { h } = host();
  h.send = async () => {
    throw new Error("refused");
  };
  const c = new Composer(h);
  c.setText("hi");
  await c.submit();
  assert.equal(c.get().text, "");
});

test("start() restores the saved draft, unless the user typed first", async () => {
  const quote = { id: "m1", unavailable: true } as QuotedMessage;
  const saved = { text: "draft", replyTo: quote, savedAt: "x" };
  const restored = new Composer(host(saved).h);
  await restored.start();
  assert.deepEqual(
    [restored.get().text, restored.get().replyTo, restored.get().restored],
    ["draft", quote, true],
  );
  const typed = new Composer(host(saved).h);
  const starting = typed.start();
  typed.setText("mine");
  await starting;
  assert.deepEqual([typed.get().text, typed.get().restored], ["mine", true]);
});

test("flush() saves the draft at once, null when the box is empty", async () => {
  const { h, calls } = host();
  const c = new Composer(h);
  c.setText("keep me");
  await c.flush();
  assert.equal(calls.drafts.length, 1);
  assert.equal(calls.drafts[0]?.text, "keep me");
  c.setText(" ");
  await c.flush();
  assert.equal(calls.drafts[1], null);
});

test("a draft lives in the client's store, survives a new client and goes at sign-out", async () => {
  const store = new MemoryStore();
  const first = new ChatClient({
    token: "t",
    userId: "me",
    store,
    apiUrl: "http://127.0.0.1:9/v1",
  });
  const box = first.conversation("c1").composer;
  box.setText("see you at 8");
  await box.flush();
  const second = new ChatClient({
    token: "t",
    userId: "me",
    store,
    apiUrl: "http://127.0.0.1:9/v1",
  });
  const again = second.conversation("c1").composer;
  await again.start();
  assert.equal(again.get().text, "see you at 8");
  await store.clear();
  assert.equal(await store.draft("c1"), null);
});

test("a reply or an edit before the draft is read keeps the draft's text", async () => {
  const saved = { text: "draft", replyTo: null, savedAt: "x" };
  const replied = new Composer(host(saved).h);
  replied.reply(message("m1", "parent"));
  await replied.start();
  assert.deepEqual([replied.get().text, replied.get().replyTo?.id], ["draft", "m1"]);
  const { h, calls } = host(saved);
  const editing = new Composer(h);
  editing.edit(message("m3", "old"));
  await editing.flush();
  editing.cancelEdit();
  assert.equal(editing.get().text, "draft");
  assert.notEqual(calls.drafts[0], null);
});
