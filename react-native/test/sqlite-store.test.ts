// Tests of the SQLite store's queries and bounds, through op-sqlite's Node build,
// which its docs offer for testing queries on better-sqlite3. That build runs transactions
// without the native lock; the store runs its own calls one at a time, which one test
// checks, and the others await each call before the next.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { open } from "@op-engineering/op-sqlite";
import {
  ChatClient,
  type ChatStore,
  type InboxEntry,
  type Message,
  type QueuedWrite,
  type QuotedMessage,
  quoteOf,
  type SyncPosition,
} from "@pingspan/sdk";
import { migrations } from "../src/schema.ts";
import {
  deleteSQLiteStore,
  openSQLiteStore,
  SQLiteStoreError,
  type SQLiteStoreOptions,
} from "../src/sqlite-store.ts";

function message(conversationId: string, seq: number, version = seq, text = `m${seq}`): Message {
  return {
    id: `${conversationId}-m${seq}`,
    conversationId,
    seq,
    version,
    clientMessageId: `${conversationId}-c${seq}`,
    senderId: "u1",
    type: "text",
    customType: null,
    text,
    attachments: [],
    metadata: {},
    mentionedUserIds: [],
    mentionAll: false,
    silent: false,
    moderation: "allowed",
    moderationSkipped: false,
    createdAt: "2026-12-05T00:00:00Z",
    editedAt: null,
    deletedAt: null,
    reactions: [],
    linkPreview: null,
    stream: null,
    // Not a reply; the quote tests below build replies from this with a parent.
    parentMessageId: null,
    parent: null,
  };
}

function send(id: string, conversationId: string, text = "hi"): QueuedWrite {
  return {
    kind: "send",
    id,
    conversationId,
    state: "queued",
    error: null,
    text,
    attachments: [],
    parentMessageId: null,
    metadata: {},
  };
}

/** A directory of its own per test, removed after it. */
function location(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pingspan-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function storeIn(dir: string, opts: Partial<SQLiteStoreOptions> = {}) {
  return openSQLiteStore({ location: dir, encryption: "none", ...opts });
}

test("messages come back ascending by seq, the latest `limit` of them", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveMessages([message("c1", 3), message("c1", 1), message("c1", 2)]);
  await store.saveMessages([message("c2", 1)]);

  assert.deepEqual(
    (await store.messages("c1", 2)).map((m) => m.seq),
    [2, 3],
  );
  assert.deepEqual(await store.messages("c1", 0), []);
  assert.deepEqual(await store.messages("c3", 10), []);
});

test("message finds one message of a conversation by id, or null", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  const m = message("c1", 7);
  await store.saveMessages([m]);
  assert.equal((await store.message("c1", m.id))?.seq, 7);
  assert.equal(await store.message("c2", m.id), null);
  assert.equal(await store.message("c1", "msg_missing"), null);
});

test("a newer version replaces a message and an older one does not", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1, 5, "five")]);
  await store.saveMessages([message("c1", 1, 4, "four")]);
  assert.equal((await store.messages("c1", 1))[0]?.text, "five");
  await store.saveMessages([message("c1", 1, 6, "six")]);
  assert.equal((await store.messages("c1", 1))[0]?.text, "six");
});

/** `m` with one managed image whose links expire at `expiresAt`. */
function withLinks(m: Message, expiresAt: string): Message {
  return {
    ...m,
    attachments: [
      {
        id: `${m.id}-a1`,
        storage: "managed",
        fileId: "file_1",
        name: "beach.jpg",
        key: null,
        contentType: "image/jpeg",
        sizeBytes: 10,
        url: `https://store.test/${expiresAt}`,
        thumbnailUrl: null,
        expiresAt,
        width: null,
        height: null,
        durationMs: null,
        labels: [],
      },
    ],
  };
}

test("the same version read later replaces a message, so its links last longer", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  const day1 = withLinks(message("c1", 1), "2026-12-10T10:00:00Z");
  const day2 = withLinks(message("c1", 1), "2026-12-11T10:00:00Z");
  await store.saveMessages([day1]);
  await store.saveMessages([day2]);
  assert.deepEqual(await store.messages("c1", 1), [day2]);
  // An older read never brings back links that expire sooner.
  await store.saveMessages([day1]);
  await store.saveChanges([day1]);
  assert.deepEqual(await store.messages("c1", 1), [day2]);
  const day3 = withLinks(message("c1", 1), "2026-12-12T10:00:00Z");
  await store.saveChanges([day3]);
  assert.deepEqual(await store.messages("c1", 1), [day3]);
});

test("saveChanges replaces only messages held, with newer versions", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1)]);
  await store.saveChanges([message("c1", 1, 2, "edited"), message("c1", 2, 3)]);
  await store.saveChanges([message("c1", 1, 1, "older")]);

  const held = await store.messages("c1", 10);
  assert.deepEqual(
    held.map((m) => [m.seq, m.text]),
    [[1, "edited"]],
  );
});

test("a position is null until saved, and deleteConversation removes it with the messages", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1)]);
  assert.equal(await store.position("c1"), null);

  await store.savePosition("c1", { lastSeq: 1, feedVersion: 7 });
  assert.deepEqual(await store.position("c1"), { lastSeq: 1, feedVersion: 7 });

  await store.deleteConversation("c1");
  assert.equal(await store.position("c1"), null);
  assert.deepEqual(await store.messages("c1", 10), []);
});

test("the write queue keeps first-saved order when a write is replaced", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveWrite(send("w1", "c1"));
  await store.saveWrite(send("w2", "c1"));
  await store.saveWrite({ ...send("w1", "c1", "edited"), state: "sending", dispatched: true });

  const writes = await store.writes();
  assert.deepEqual(
    writes.map((w) => w.id),
    ["w1", "w2"],
  );
  assert.deepEqual(writes[0], {
    ...send("w1", "c1", "edited"),
    state: "sending",
    dispatched: true,
  });

  await store.deleteWrite("w1");
  await store.saveWrite(send("w3", "c1"));
  assert.deepEqual(
    (await store.writes()).map((w) => w.id),
    ["w2", "w3"],
  );
});

test("clear deletes everything, the owner and queued writes included", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveOwner("u1");
  await store.saveMessages([message("c1", 1)]);
  await store.savePosition("c1", { lastSeq: 1, feedVersion: 1 });
  await store.saveWrite(send("w1", "c1"));

  await store.clear();
  assert.equal(await store.owner(), null);
  assert.deepEqual(await store.messages("c1", 10), []);
  assert.equal(await store.position("c1"), null);
  assert.deepEqual(await store.writes(), []);
});

const secret = "only-the-signed-out-user-wrote-this";

/** A store in `dir` owned by u1, holding 50 messages that carry `secret`. */
async function storeWithSecret(dir: string) {
  const store = await storeIn(dir);
  await store.saveOwner("u1");
  await store.saveMessages(
    Array.from({ length: 50 }, (_, i) => message("c1", i + 1, i + 1, `${secret} ${i}`)),
  );
  return store;
}

/**
 * clear()'s delete through a connection of its own, without the VACUUM that follows it, as
 * when the app is killed between; then `after`, in the same transaction.
 */
async function cutClearShort(dir: string, after: string[] = []) {
  const db = open({ name: "pingspan.sqlite", location: dir });
  await db.transaction(async (tx) => {
    for (const table of ["messages", "conversations", "writes", "inbox"])
      await tx.execute(`DELETE FROM ${table}`);
    await tx.execute("DELETE FROM meta WHERE key <> 'device_id'");
    for (const sql of after) await tx.execute(sql);
  });
  db.close();
}

/** The secret is in the file until the store opens it again, and gone after. */
async function assertFinishedAtOpen(dir: string) {
  assert.equal(readFileSync(join(dir, "pingspan.sqlite")).includes(secret), true);
  await (await storeIn(dir)).close();
  assert.equal(readFileSync(join(dir, "pingspan.sqlite")).includes(secret), false);
}

test("clear leaves no trace of what the store held in its file", async (t) => {
  const dir = location(t);
  const store = await storeWithSecret(dir);
  await store.saveWrite(send("w1", "c1", secret));
  await store.clear();
  await store.close();

  const file = readFileSync(join(dir, "pingspan.sqlite"));
  assert.equal(file.includes(secret), false);
  assert.equal(file.includes("u1"), false);
});

test("a clear cut short before its VACUUM is finished at the next open", async (t) => {
  const dir = location(t);
  const store = await storeWithSecret(dir);
  await store.close();
  await cutClearShort(dir);
  await assertFinishedAtOpen(dir);
});

test("calls made while clear runs wait for it, and those made before it go first", async (t) => {
  const dir = location(t);
  const store = await storeIn(dir);
  t.after(() => store.close());
  const secret = "only-the-signed-out-user-wrote-this";
  const before = store.saveMessages([message("c1", 1, 1, secret)]);
  const cleared = store.clear();
  const after = store.saveMessages([message("c2", 1)]);
  await Promise.all([before, cleared, after]);

  assert.deepEqual(await store.messages("c1", 10), []);
  assert.deepEqual(
    (await store.messages("c2", 10)).map((m) => m.seq),
    [1],
  );
  assert.equal(readFileSync(join(dir, "pingspan.sqlite")).includes(secret), false);
});

test("what the store holds outlives the app: a reopened file has it all", async (t) => {
  const dir = location(t);
  const first = await storeIn(dir);
  await first.saveOwner("u1");
  await first.saveMessages([message("c1", 1), message("c1", 2)]);
  await first.savePosition("c1", { lastSeq: 2, feedVersion: 3 });
  await first.saveWrite(send("w1", "c1"));
  await first.close();

  const second = await storeIn(dir);
  t.after(() => second.close());
  assert.equal(await second.owner(), "u1");
  assert.deepEqual(
    (await second.messages("c1", 10)).map((m) => m.seq),
    [1, 2],
  );
  assert.deepEqual(await second.position("c1"), { lastSeq: 2, feedVersion: 3 });
  assert.deepEqual(await second.writes(), [send("w1", "c1")]);
});

test("each conversation keeps its latest messagesPerConversation messages", async (t) => {
  const store = await storeIn(location(t), { messagesPerConversation: 2 });
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1), message("c1", 2), message("c1", 3)]);
  await store.saveMessages([message("c1", 4)]);
  assert.deepEqual(
    (await store.messages("c1", 10)).map((m) => m.seq),
    [3, 4],
  );
});

test("the conversations used least recently go past the bound, except those with queued writes", async (t) => {
  const store = await storeIn(location(t), { conversations: 2 });
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1)]);
  await store.saveWrite(send("w1", "c1"));
  await store.saveMessages([message("c2", 1)]);
  await store.savePosition("c3", { lastSeq: 0, feedVersion: 0 });

  // c1 is the least recently used, but has a queued write; c2 goes instead.
  assert.deepEqual(
    (await store.messages("c1", 10)).map((m) => m.id),
    ["c1-m1"],
  );
  assert.deepEqual(await store.messages("c2", 10), []);
  assert.deepEqual(await store.position("c3"), { lastSeq: 0, feedVersion: 0 });

  // Reading c1 marks it used, so c3 is now the least recently used.
  await store.deleteWrite("w1");
  await store.messages("c1", 10);
  await store.saveMessages([message("c4", 1)]);
  assert.equal(await store.position("c3"), null);
  assert.equal((await store.messages("c1", 10)).length, 1);
  assert.equal((await store.messages("c4", 10)).length, 1);
});

test("past the conversation bound the one used last stays, though the others hold queued writes", async (t) => {
  const store = await storeIn(location(t), { conversations: 2 });
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1)]);
  await store.saveWrite(send("w1", "c1"));
  await store.saveMessages([message("c2", 1)]);
  await store.saveWrite(send("w2", "c2"));
  await store.saveMessages([message("c3", 1)]);

  assert.deepEqual(
    (await store.messages("c3", 10)).map((m) => m.id),
    ["c3-m1"],
  );
});

test("past maxBytes the conversations used least recently go, and the one used last stays", async (t) => {
  const store = await storeIn(location(t), { maxBytes: 128 * 1024 });
  t.after(() => store.close());
  const big = (c: string, seq: number) => message(c, seq, seq, "x".repeat(4000));
  for (const c of ["c1", "c2", "c3", "c4"])
    await store.saveMessages(Array.from({ length: 5 }, (_, i) => big(c, i + 1)));

  const held = [];
  for (const c of ["c1", "c2", "c3", "c4"]) held.push((await store.messages(c, 10)).length);
  assert.equal(held[3], 5, "the conversation saved last stays");
  assert.equal(held[0], 0, "the conversation used least recently goes");
  assert.ok(
    held.reduce((a, b) => a + b, 0) * 4000 <= 128 * 1024,
    `the rows fit the bound: ${held.join(", ")}`,
  );
});

test("the app must choose the encryption: a missing option is refused", async (t) => {
  const missing = JSON.parse("{}");
  await assert.rejects(
    storeIn(location(t), { encryption: missing }),
    /Choose the store's encryption/,
  );
});

test("an encryption key without SQLCipher is refused, not ignored", async (t) => {
  // op-sqlite's Node build has no SQLCipher, as an app built without it.
  await assert.rejects(storeIn(location(t), { encryption: { key: async () => "key" } }), {
    name: "SQLiteStoreError",
    code: "sqlcipher_missing",
    message: /built without SQLCipher/,
  });
});

test("an empty encryption key is refused, not taken as no key", async (t) => {
  await assert.rejects(storeIn(location(t), { encryption: { key: async () => "" } }), {
    code: "key_unavailable",
    message: /encryption key is empty/,
  });
});

test("a getter that finds no encryption key is refused, not taken as no key", async (t) => {
  // As a Keychain read that found nothing, from code the types do not reach.
  const none = async (): Promise<string> => JSON.parse("null");
  await assert.rejects(storeIn(location(t), { encryption: { key: none } }), {
    code: "key_unavailable",
    message: /encryption key is empty/,
  });
});

test("a file with a newer schema than the package knows is refused", async (t) => {
  const dir = location(t);
  const db = open({ name: "pingspan.sqlite", location: dir });
  await db.transaction(async (tx) => {
    await tx.execute("PRAGMA user_version = 99");
  });
  db.close();
  await assert.rejects(storeIn(dir), { code: "schema_too_new", message: /schema is version 99/ });
});

test("a key getter that throws leaves the file as it was", async (t) => {
  const dir = location(t);
  const store = await storeIn(dir);
  await store.saveWrite(send("w1", "c1"));
  await store.close();
  const locked = new Error("The Keychain is locked.");
  const err = await storeIn(dir, {
    encryption: {
      key: async () => {
        throw locked;
      },
    },
  }).catch((e: unknown) => e);
  assert.ok(err instanceof SQLiteStoreError);
  assert.equal(err.code, "key_unavailable");
  assert.equal(err.cause, locked);
  const again = await storeIn(dir);
  assert.deepEqual(
    (await again.writes()).map((w) => w.id),
    ["w1"],
  );
  await again.close();
});

/**
 * A file no key opens, as an encrypted file read without its key: SQLCipher writes random
 * bytes from the first, so SQLite finds no header. op-sqlite's Node build has no SQLCipher.
 */
function unreadableFile(dir: string) {
  writeFileSync(join(dir, "pingspan.sqlite"), Buffer.alloc(8192, 0x5a));
}

test("a file this key cannot read is refused as store_unreadable and left as it was", async (t) => {
  const dir = location(t);
  unreadableFile(dir);
  const before = readFileSync(join(dir, "pingspan.sqlite"));
  const err = await storeIn(dir).catch((e: unknown) => e);
  assert.ok(err instanceof SQLiteStoreError, String(err));
  assert.equal(err.code, "store_unreadable");
  assert.ok(err.cause instanceof Error);
  assert.deepEqual(readFileSync(join(dir, "pingspan.sqlite")), before);
});

test("a file corrupt past its first page is refused as store_unreadable, not as SQLite's error", async (t) => {
  const dir = location(t);
  const store = await storeIn(dir);
  await store.saveWrite(send("w1", "c1"));
  await store.close();
  // The header and the schema on page 1 stay whole; every table's own pages are garbage.
  const file = join(dir, "pingspan.sqlite");
  const bytes = readFileSync(file);
  const pageSize = bytes.readUInt16BE(16);
  bytes.fill(0x5a, pageSize);
  writeFileSync(file, bytes);
  const err = await storeIn(dir).catch((e: unknown) => e);
  assert.ok(err instanceof SQLiteStoreError, String(err));
  assert.equal(err.code, "store_unreadable");
});

test("deleteSQLiteStore removes an unreadable file, and the store opens empty after it", async (t) => {
  const dir = location(t);
  unreadableFile(dir);
  await assert.rejects(storeIn(dir), { code: "store_unreadable" });
  await deleteSQLiteStore({ location: dir });
  assert.equal(existsSync(join(dir, "pingspan.sqlite")), false);
  const store = await storeIn(dir);
  assert.deepEqual(await store.writes(), []);
  await store.close();
});

test("deleteSQLiteStore removes everything a readable store held, and a missing file is no error", async (t) => {
  const dir = location(t);
  const store = await storeIn(dir, { name: "chat.sqlite" });
  await store.saveWrite(send("w1", "c1"));
  await store.close();
  await deleteSQLiteStore({ name: "chat.sqlite", location: dir });
  assert.equal(existsSync(join(dir, "chat.sqlite")), false);
  await deleteSQLiteStore({ name: "chat.sqlite", location: dir });
  const again = await storeIn(dir, { name: "chat.sqlite" });
  assert.deepEqual(await again.writes(), []);
  await again.close();
});

/** A store file at schema `version` that holds `old`, a message body as that version saved it. */
async function storedAtVersion(
  dir: string,
  version: number,
  old: { conversationId: string; id: string; seq: number; version: number },
) {
  const db = open({ name: "pingspan.sqlite", location: dir });
  await db.transaction(async (tx) => {
    for (const sql of migrations.slice(0, version).flat()) await tx.execute(sql);
    await tx.execute(`PRAGMA user_version = ${version}`);
  });
  await db.transaction(async (tx) => {
    await tx.execute("INSERT INTO conversations (id, used) VALUES (?, 1)", [old.conversationId]);
  });
  await db.transaction(async (tx) => {
    await tx.execute(
      "INSERT INTO messages (conversation_id, id, seq, version, body) VALUES (?, ?, ?, ?, ?)",
      [old.conversationId, old.id, old.seq, old.version, JSON.stringify(old)],
    );
  });
  db.close();
}

test("a message saved before mentions reads back mentioning no one", async (t) => {
  const dir = location(t);
  const { mentionedUserIds: _ids, mentionAll: _all, ...old } = message("c1", 1);
  await storedAtVersion(dir, 1, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  assert.deepEqual(await store.messages("c1", 10), [message("c1", 1)]);
});

test("a message saved before silent sends reads back not silent", async (t) => {
  const dir = location(t);
  const { silent: _silent, ...old } = message("c1", 1);
  await storedAtVersion(dir, 3, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  assert.deepEqual(await store.messages("c1", 10), [message("c1", 1)]);
});

test("a message saved before link previews reads back with none", async (t) => {
  const dir = location(t);
  const { linkPreview: _preview, ...old } = message("c1", 1);
  await storedAtVersion(dir, 4, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  assert.deepEqual(await store.messages("c1", 10), [message("c1", 1)]);
});

test("an attachment saved before reads back as an external one, with no file", async (t) => {
  const dir = location(t);
  const external = {
    id: "a1",
    storage: "external",
    key: null,
    contentType: "image/png",
    sizeBytes: 3,
    url: "https://cdn.test/a.png",
    thumbnailUrl: null,
    width: 1,
    height: 1,
    durationMs: null,
    labels: [],
  };
  const old = { ...message("c1", 1), attachments: [external, { ...external, id: "a2" }] };
  await storedAtVersion(dir, 2, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  const none = { fileId: null, name: null, expiresAt: null };
  assert.deepEqual(await store.messages("c1", 10), [
    {
      ...message("c1", 1),
      attachments: [
        { ...external, ...none },
        { ...external, id: "a2", ...none },
      ],
    },
  ]);
});

test("a managed attachment saved before reads back expired, so the next read of its version replaces it", async (t) => {
  const dir = location(t);
  const managed = {
    id: "c1-m1-a1",
    storage: "managed",
    key: null,
    contentType: "image/jpeg",
    sizeBytes: 10,
    url: "https://store.test/old",
    thumbnailUrl: null,
    width: null,
    height: null,
    durationMs: null,
    labels: [],
  };
  const old = { ...message("c1", 1), attachments: [managed] };
  await storedAtVersion(dir, 2, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  const [held] = await store.messages("c1", 10);
  assert.equal(held?.attachments[0]?.expiresAt, "1970-01-01T00:00:00Z");
  const fresh = withLinks(message("c1", 1), "2026-12-11T10:00:00Z");
  await store.saveChanges([fresh]);
  assert.deepEqual(await store.messages("c1", 10), [fresh]);
});

/** `m` as a reply quoting version `parentVersion` of c1's first message, or unavailable. */
function quoting(m: Message, parentVersion: number | "unavailable"): Message {
  const id = "c1-m1";
  return {
    ...m,
    parentMessageId: id,
    parent:
      parentVersion === "unavailable"
        ? { id, unavailable: true }
        : { ...quoteOf(message("c1", 1, parentVersion, `v${parentVersion}`)) },
  };
}

test("a message saved before quotes reads back quoting nothing, and the next read of its version replaces it", async (t) => {
  const dir = location(t);
  const { parent: _parent, ...old } = message("c1", 2);
  await storedAtVersion(dir, 5, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  assert.deepEqual(await store.messages("c1", 10), [message("c1", 2)]);
  const reply = quoting(message("c1", 2), 1);
  await store.saveChanges([reply]);
  assert.deepEqual(await store.messages("c1", 10), [reply]);
});

test("a message and its quote saved before custom types read back with none", async (t) => {
  const dir = location(t);
  const reply = quoting(message("c1", 2), 1);
  const { customType: _type, parent, ...rest } = reply;
  const { customType: _quoted, ...oldParent } = parent as QuotedMessage;
  const old = { ...rest, parent: oldParent };
  await storedAtVersion(dir, 7, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  assert.deepEqual(await store.messages("c1", 10), [reply]);
});

test("a message saved before AI replies reads back as no reply", async (t) => {
  const dir = location(t);
  const { stream: _stream, ...old } = message("c1", 2);
  await storedAtVersion(dir, 8, old);

  const store = await storeIn(dir);
  t.after(() => store.close());
  assert.deepEqual(await store.messages("c1", 10), [message("c1", 2)]);
});

test("a copy of the same version replaces the one held when it quotes a newer parent, never an older, and an unavailable one stays", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  const first = quoting(message("c1", 2), 1);
  await store.saveMessages([first]);

  const edited = quoting(message("c1", 2), 3);
  await store.saveMessages([edited]);
  assert.deepEqual(await store.messages("c1", 10), [edited]);

  // An older quote never replaces a newer one, through either save.
  const older = quoting(message("c1", 2), 2);
  await store.saveMessages([older]);
  await store.saveChanges([older]);
  assert.deepEqual(await store.messages("c1", 10), [edited]);

  const deleted = withLinks(quoting(message("c1", 2), 4), "2026-12-10T10:00:00Z");
  await store.saveChanges([deleted]);
  assert.deepEqual(await store.messages("c1", 10), [deleted]);

  // With the same quote, the links decide, as before quotes.
  const renewed = withLinks(deleted, "2026-12-11T10:00:00Z");
  await store.saveMessages([renewed]);
  assert.deepEqual(await store.messages("c1", 10), [renewed]);

  // A parent the reader may no longer see stays unavailable: no summary replaces it.
  const gone = withLinks(quoting(message("c1", 2), "unavailable"), "2026-12-11T10:00:00Z");
  await store.saveChanges([gone]);
  assert.deepEqual(await store.messages("c1", 10), [gone]);
  await store.saveMessages([quoting(message("c1", 2), 9)]);
  await store.saveChanges([quoting(message("c1", 2), 9)]);
  assert.deepEqual(await store.messages("c1", 10), [gone]);
});

test("the same version whose quoted image has fresher links replaces the one held", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  const quotedImage = (expiresAt: string): Message => {
    const reply = quoting(message("c1", 2), 1);
    const photo = withLinks(message("c1", 1), expiresAt).attachments;
    return reply.parent && !reply.parent.unavailable
      ? { ...reply, parent: { ...reply.parent, attachments: photo } }
      : reply;
  };
  await store.saveMessages([quotedImage("2026-12-10T10:00:00Z")]);
  const renewed = quotedImage("2026-12-11T10:00:00Z");
  await store.saveMessages([renewed]);
  assert.deepEqual(await store.messages("c1", 10), [renewed]);
  const again = quotedImage("2026-12-12T10:00:00Z");
  await store.saveChanges([again]);
  assert.deepEqual(await store.messages("c1", 10), [again]);
});

test("a limit or bound of Infinity keeps everything, and a fraction rounds down, as MemoryStore", async (t) => {
  const store = await storeIn(location(t), {
    conversations: Number.POSITIVE_INFINITY,
    messagesPerConversation: Number.POSITIVE_INFINITY,
  });
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1), message("c1", 2), message("c1", 3)]);
  assert.deepEqual(
    (await store.messages("c1", Number.POSITIVE_INFINITY)).map((m) => m.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    (await store.messages("c1", 2.5)).map((m) => m.seq),
    [2, 3],
  );
  assert.deepEqual(await store.messages("c1", 0.5), []);
});

test("a negative or NaN bound is refused at open", async (t) => {
  await assert.rejects(storeIn(location(t), { conversations: -1 }), /conversations must be 0/);
  await assert.rejects(
    storeIn(location(t), { maxBytes: Number.NaN }),
    /maxBytes must be 0 or more/,
  );
});

test("close can be called twice", async (t) => {
  const store = await storeIn(location(t));
  await store.saveOwner("u1");
  await Promise.all([store.close(), store.close()]);
  await store.close();
});

test("a clear cut short in a small store, with no page freed, is finished at the next open", async (t) => {
  const dir = location(t);
  const store = await storeIn(dir);
  // The device id outlives the clear, so the file is not empty, yet holds nothing of u1.
  await store.deviceId();
  await store.saveOwner("u1");
  await store.saveMessages([message("c1", 1, 1, secret)]);
  await store.close();
  await cutClearShort(dir);
  await assertFinishedAtOpen(dir);
});

test("a clear whose VACUUM did not run is finished at the next open, after the next user's rows", async (t) => {
  const dir = location(t);
  const store = await storeWithSecret(dir);
  await store.close();
  // clear()'s delete and marker, then the next user's rows, as when the VACUUM failed.
  await cutClearShort(dir, [
    "INSERT INTO meta (key, value) VALUES ('clear_pending', '1')",
    "INSERT INTO meta (key, value) VALUES ('owner', 'u2')",
  ]);

  const reopened = await storeIn(dir);
  t.after(() => reopened.close());
  assert.equal(await reopened.owner(), "u2");
  assert.equal(readFileSync(join(dir, "pingspan.sqlite")).includes(secret), false);
});

test("a call made after close is refused", async (t) => {
  const store = await storeIn(location(t));
  await store.close();
  await assert.rejects(store.owner(), /store is closed/);
});

test("a bound that is not a number is refused at open", async (t) => {
  const text = JSON.parse('"100"');
  await assert.rejects(storeIn(location(t), { maxBytes: text }), /maxBytes must be 0 or more/);
});

test("the device id is made once, outlives clear and a reopen", async (t) => {
  const dir = location(t);
  const store = await storeIn(dir);
  const id = await store.deviceId();
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(await store.deviceId(), id);
  await store.saveOwner("u1");
  await store.clear();
  assert.equal(await store.owner(), null);
  assert.equal(await store.deviceId(), id, "sign-out keeps the install's id");
  await store.close();
  const reopened = await storeIn(dir);
  assert.equal(await reopened.deviceId(), id);
  await reopened.close();
});

/** An inbox entry of conversation `id` whose last activity is `second` seconds past noon. */
function entry(id: string, second: number, inboxSeq = second): InboxEntry {
  return {
    conversation: {
      id,
      type: "direct",
      name: null,
      history: null,
      send: null,
      state: "active",
      frozenReason: null,
      expiresAt: null,
      key: null,
      members: [],
      requestMessageLimit: null,
      lastSeq: 1,
      version: 1,
      lastMessage: message(id, 1),
      metadata: {},
      createdAt: "2026-12-14T12:00:00Z",
      updatedAt: "2026-12-14T12:00:00Z",
    },
    inboxSeq,
    // Microseconds the store must not cut to milliseconds.
    lastActivityAt: `2026-12-14T12:00:${String(second).padStart(2, "0")}.000123Z`,
  };
}

const ids = (held: { entries: InboxEntry[] } | null) => held?.entries.map((e) => e.conversation.id);

test("the inbox and the unread totals outlive the app, newest activity first", async (t) => {
  const dir = location(t);
  const first = await storeIn(dir);
  assert.equal(await first.inbox(), null);
  assert.equal(await first.unreadTotals(), null);
  await first.saveInbox({
    reset: true,
    put: [entry("c1", 1), entry("c2", 2)],
    remove: [],
    inboxSeq: 2,
    epoch: "e1",
  });
  await first.saveInbox({
    reset: false,
    put: [entry("c1", 3)],
    remove: [],
    inboxSeq: 3,
    epoch: "e1",
  });
  await first.saveUnreadTotals({ messages: 3, conversations: 2, mentions: 0 });
  await first.close();

  const second = await storeIn(dir);
  t.after(() => second.close());
  const held = await second.inbox();
  assert.deepEqual(ids(held), ["c1", "c2"]);
  assert.deepEqual(held?.entries[0], entry("c1", 3));
  assert.deepEqual(
    { ...held, entries: [] },
    { entries: [], inboxSeq: 3, epoch: "e1", complete: true },
  );
  assert.deepEqual(await second.unreadTotals(), { messages: 3, conversations: 2, mentions: 0 });
});

test("past inboxEntries the oldest entries go and the inbox is no longer whole, until a reset", async (t) => {
  const store = await storeIn(location(t), { inboxEntries: 2 });
  t.after(() => store.close());
  await store.saveInbox({
    reset: true,
    put: [entry("c1", 1), entry("c2", 2), entry("c3", 3)],
    remove: [],
    inboxSeq: 3,
    epoch: "e1",
  });
  let held = await store.inbox();
  assert.deepEqual(ids(held), ["c3", "c2"]);
  assert.equal(held?.complete, false);
  // A removal makes room, but what was left out stays unknown.
  await store.saveInbox({ reset: false, put: [], remove: ["c3"], inboxSeq: 4, epoch: "e1" });
  assert.equal((await store.inbox())?.complete, false);

  await store.saveInbox({
    reset: true,
    put: [entry("c1", 1)],
    remove: [],
    inboxSeq: 5,
    epoch: "e1",
  });
  held = await store.inbox();
  assert.deepEqual(ids(held), ["c1"]);
  assert.equal(held?.complete, true);
});

test("clear deletes the inbox and the unread totals", async (t) => {
  const store = await storeIn(location(t));
  t.after(() => store.close());
  await store.saveInbox({
    reset: true,
    put: [entry("c1", 1)],
    remove: [],
    inboxSeq: 1,
    epoch: "e1",
  });
  await store.saveUnreadTotals({ messages: 1, conversations: 1, mentions: 0 });
  await store.clear();
  assert.equal(await store.inbox(), null);
  assert.equal(await store.unreadTotals(), null);
});

test("a draft is kept per conversation, outlives deleteConversation and goes with clear", async (t) => {
  const dir = location(t);
  const first = await storeIn(dir);
  assert.equal(await first.draft("c1"), null);
  const draft = { text: "see you", replyTo: null, savedAt: "2026-12-16T10:00:00.000Z" };
  await first.saveDraft("c1", draft);
  await first.deleteConversation("c1");
  await first.close();
  const second = await storeIn(dir);
  t.after(() => second.close());
  assert.deepEqual(await second.draft("c1"), draft);
  assert.equal(await second.draft("c2"), null);
  await second.saveDraft("c2", { ...draft, text: "other" });
  await second.saveDraft("c1", null);
  assert.equal(await second.draft("c1"), null);
  await second.clear();
  assert.equal(await second.draft("c2"), null);
});

test("an inbox save evicts no conversation, even past maxBytes", async (t) => {
  const store = await storeIn(location(t), { maxBytes: 64 * 1024 });
  t.after(() => store.close());
  await store.saveMessages([message("c1", 1), message("c2", 1)]);
  const wide = (id: string, second: number) => {
    const e = entry(id, second);
    return { ...e, conversation: { ...e.conversation, metadata: { pad: "x".repeat(2000) } } };
  };
  await store.saveInbox({
    reset: true,
    put: Array.from({ length: 100 }, (_, i) => wide(`i${i}`, i % 60)),
    remove: [],
    inboxSeq: 100,
    epoch: "e1",
  });
  assert.equal((await store.messages("c1", 10)).length, 1);
  assert.equal((await store.inbox())?.entries.length, 100);
});

test("a 200-message ConversationHandle catch-up page runs 2 SQLiteStore write transactions instead of 400", async (t) => {
  const realStore = await storeIn(location(t));
  t.after(() => realStore.close());

  let writeTransactions = 0;
  let saveMessagesCalls = 0;
  let savePositionCalls = 0;
  const countingStore: ChatStore = {
    messages: (id, limit) => realStore.messages(id, limit),
    message: (id, mid) => realStore.message(id, mid),
    saveMessages: async (msgs) => {
      if (msgs.length > 0) writeTransactions++;
      saveMessagesCalls++;
      return realStore.saveMessages(msgs);
    },
    saveChanges: async (msgs) => {
      if (msgs.length > 0) writeTransactions++;
      return realStore.saveChanges(msgs);
    },
    position: (id) => realStore.position(id),
    savePosition: async (id, pos: SyncPosition) => {
      writeTransactions++;
      savePositionCalls++;
      return realStore.savePosition(id, pos);
    },
    deleteConversation: (id) => realStore.deleteConversation(id),
    owner: () => realStore.owner(),
    saveOwner: (userId) => realStore.saveOwner(userId),
    writes: () => realStore.writes(),
    saveWrite: (w) => realStore.saveWrite(w),
    deleteWrite: (id) => realStore.deleteWrite(id),
    clear: () => realStore.clear(),
  };

  const makeWire = (seq: number) => ({
    id: `c_1-m${seq}`,
    conversation_id: "c_1",
    seq,
    version: 1,
    client_message_id: `c_1-c${seq}`,
    sender_id: "u2",
    type: "text",
    text: `m${seq}`,
    attachments: [],
    metadata: {},
    mentioned_user_ids: [],
    mention_all: false,
    silent: false,
    moderation: "allowed",
    moderation_skipped: false,
    created_at: "2026-12-05T00:00:00Z",
    edited_at: null,
    deleted_at: null,
    reactions: [],
    link_preview: null,
    parent_message_id: null,
    parent: null,
  });

  const serverMessages = [makeWire(1)];

  const realFetch = globalThis.fetch;
  const realWs = globalThis.WebSocket;
  t.after(() => {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = realWs;
  });

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/v1/conversations/c_1") {
      return json({
        id: "c_1",
        type: "group",
        title: "t",
        metadata: {},
        members: [],
        last_seq: serverMessages.length,
        version: 1,
        created_at: "2026-12-05T00:00:00Z",
        updated_at: "2026-12-05T00:00:00Z",
      });
    }
    if (url.pathname === "/v1/conversations/c_1/messages") {
      const after = url.searchParams.get("after_seq");
      if (after !== null) {
        const data = serverMessages.filter((m) => m.seq > Number(after));
        return json({ data, has_more: false });
      }
      return json({ data: serverMessages.slice(-50), has_more: false });
    }
    if (url.pathname === "/v1/conversations/c_1/events") {
      return json({ data: [], has_more: false, version: 1 });
    }
    return json({ error: { code: "not_found", message: "nf" } });
  }) as typeof fetch;

  const sockets: FakeSocket[] = [];
  class FakeSocket {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    readyState = 0;
    constructor() {
      sockets.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 0);
    }
    send(data: string) {
      const f = JSON.parse(data) as { op: string; ref?: string };
      if (f.op === "hello") {
        setTimeout(() => {
          this.onmessage?.({ data: JSON.stringify({ op: "welcome", ref: f.ref, d: {} }) });
        }, 0);
      }
    }
    drop() {
      this.readyState = 3;
      setTimeout(() => this.onclose?.({ code: 1006, reason: "" }), 0);
    }
    close(code = 1000) {
      this.readyState = 3;
      setTimeout(() => this.onclose?.({ code, reason: "" }), 0);
    }
  }
  Object.assign(globalThis, { WebSocket: FakeSocket });

  const client = new ChatClient({
    token: "t",
    apiUrl: "http://api.test/v1",
    wsUrl: "ws://ws.test/v1",
    store: countingStore,
  });
  t.after(() => client.disconnect());

  await client.connect();
  const handle = client.conversation("c_1");
  await handle.load();
  await new Promise((r) => setTimeout(r, 20));

  // Reset counters before the 200-message reconnect catch-up page.
  writeTransactions = 0;
  saveMessagesCalls = 0;
  savePositionCalls = 0;
  for (let seq = 2; seq <= 201; seq++) serverMessages.push(makeWire(seq));

  let emitted = 0;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  handle.on("message.new", () => {
    emitted++;
    if (emitted === 200) resolveDone();
  });

  sockets.at(-1)?.drop();
  client.reconnectNow();
  await done;
  await handle.close();

  assert.equal(emitted, 200);
  assert.equal(saveMessagesCalls, 1, "one saveMessages #tx for the 200-message page");
  assert.equal(savePositionCalls, 1, "one savePosition #tx for the 200-message page");
  assert.equal(writeTransactions, 2, "2 #tx transactions instead of 400");
  assert.equal((await realStore.messages("c_1", 250)).length, 201);
  assert.deepEqual(await realStore.position("c_1"), { lastSeq: 201, feedVersion: 1 });
});
