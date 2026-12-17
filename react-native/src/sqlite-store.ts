// The SQLite store: the ChatStore adapter that outlives the app, so a
// device shows what it held at once after a restart and still sends what the user wrote
// offline. It keeps one op-sqlite connection to its own file, as op-sqlite's docs ask.
//
// Every statement runs inside `db.transaction`, reads too: op-sqlite queues transactions
// behind one lock per connection, but runs a plain `execute` at once, which could land
// inside another call's open transaction. The store also runs its calls one at a time, as
// op-sqlite's lock does, so the one statement that cannot run in a transaction, the VACUUM
// at sign-out, runs while no other is open. One statement per `execute`: op-sqlite's native
// build binds the same parameters to each statement of a string, and its Node build refuses
// a string of several. Pragmas are read through their table-valued functions
// (`pragma_page_count`), which return rows wherever a SELECT does.
//
// The store reads back only rows it wrote, under a schema the migrations keep current, so
// a row's JSON is the Message or QueuedWrite it saved.

import { type DB, open, type Scalar, type Transaction } from "@op-engineering/op-sqlite";
import {
  activityMicros,
  type ChatStore,
  type Draft,
  type InboxChange,
  type Message,
  type QueuedWrite,
  type StoredInbox,
  type SyncPosition,
  type UnreadCounts,
} from "@pingspan/sdk";
import { migrations } from "./schema.ts";

export interface SQLiteStoreOptions {
  /** The database file's name; `pingspan.sqlite` unless given. */
  name?: string;
  /** Where op-sqlite puts the file; its default directory unless given. */
  location?: string;
  /**
   * Whether the store is encrypted, which the app must choose. Encrypting is
   * recommended: `{ key }` encrypts with SQLCipher, `key` returning the key as read from
   * the Keychain or Keystore, and the app's op-sqlite must be built with
   * `"sqlcipher": true`; the store refuses to open otherwise, since SQLite would ignore the
   * key and write plain text. `"none"` keeps the file in plain text, protected only by the
   * phone's own file encryption.
   */
  encryption: { key: () => Promise<string> } | "none";
  /** How many conversations the store keeps; 100 unless given. */
  conversations?: number;
  /** How many messages it keeps of each conversation; 500 unless given. */
  messagesPerConversation?: number;
  /**
   * How many bytes of the file its rows may fill; 250 MB unless given. The inbox's rows
   * count too, about 1 MB at the default `inboxEntries`, so keep it well above that.
   */
  maxBytes?: number;
  /**
   * How many inbox entries it keeps, those with the newest activity; 1,000 unless given.
   * This bound is apart from `conversations`: an entry is about a kilobyte.
   */
  inboxEntries?: number;
}

const DEFAULT_NAME = "pingspan.sqlite";
const DEFAULT_CONVERSATIONS = 100;
const DEFAULT_MESSAGES = 500;
const DEFAULT_MAX_BYTES = 250 * 1024 * 1024;
const DEFAULT_INBOX_ENTRIES = 1000;
/**
 * How long a statement waits for another connection's lock before it fails, in ms. The
 * store keeps one connection, but a second open of the file, as while the first migrates,
 * would otherwise fail at once with "database is locked".
 */
const BUSY_TIMEOUT_MS = 5000;

/** Why openSQLiteStore refused to open the store, for the app to branch on. */
export type SQLiteStoreErrorCode =
  /**
   * The file is there but this key, or no key, cannot read it: the key was lost or changed,
   * encryption was turned on or off over a file of the other kind, or the file is corrupt.
   * The file is left as it was. Delete it with deleteSQLiteStore and open again: the store
   * fills again from the server, but writes still queued in it are lost.
   */
  | "store_unreadable"
  /**
   * The key getter threw or found no key, as when the Keychain is locked. The file is left
   * as it was; open again once the key can be read.
   */
  | "key_unavailable"
  /** A key was given, but the app's op-sqlite was built without SQLCipher. */
  | "sqlcipher_missing"
  /** The file's schema is newer than this version of the package knows. */
  | "schema_too_new";

/** The error openSQLiteStore rejects with; `cause` holds the error underneath, if any. */
export class SQLiteStoreError extends Error {
  readonly code: SQLiteStoreErrorCode;

  constructor(code: SQLiteStoreErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "SQLiteStoreError";
    this.code = code;
    // Set directly: Hermes does not reliably take Error's options argument.
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Opens the store, migrating its file to the current schema. Rejects with a
 * SQLiteStoreError when the key cannot be read, when a key is given and op-sqlite was
 * built without SQLCipher, when the file cannot be read with this key or without one, or
 * when the file's schema is newer than this version of the package knows. It never
 * deletes a file it cannot read: the app chooses to, with deleteSQLiteStore.
 */
export async function openSQLiteStore(opts: SQLiteStoreOptions): Promise<SQLiteStore> {
  // Checked before the file is opened, so a refused bound leaves no connection open.
  const bounds: Bounds = {
    conversations: bound("conversations", opts.conversations ?? DEFAULT_CONVERSATIONS),
    messagesPerConversation: bound(
      "messagesPerConversation",
      opts.messagesPerConversation ?? DEFAULT_MESSAGES,
    ),
    maxBytes: bound("maxBytes", opts.maxBytes ?? DEFAULT_MAX_BYTES),
    inboxEntries: bound("inboxEntries", opts.inboxEntries ?? DEFAULT_INBOX_ENTRIES),
  };
  const getKey = encryptionOption(opts.encryption);
  const key = getKey ? await readKey(getKey) : undefined;
  const db = open({
    name: opts.name ?? DEFAULT_NAME,
    ...(opts.location !== undefined && { location: opts.location }),
    ...(key !== undefined && { encryptionKey: key }),
  });
  try {
    await db.transaction(async (tx) => {
      // A pragma takes no bound parameter; the timeout is a constant.
      await tx.execute(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    });
    if (key !== undefined) await requireCipher(db);
    await requireReadable(db);
    await migrate(db);
    await finishClear(db);
  } catch (err) {
    db.close();
    throw openError(err);
  }
  return new SQLiteStore(db, bounds);
}

/**
 * Deletes the store's file, as after openSQLiteStore rejected with `store_unreadable`.
 * Everything in it goes, writes still queued too. Close any store open on the file first.
 * `name` and `location` are those given to openSQLiteStore. A file that is not there is
 * not an error.
 */
export async function deleteSQLiteStore(
  opts: Pick<SQLiteStoreOptions, "name" | "location"> = {},
): Promise<void> {
  // Opened without a key: opening reads nothing, so a file no key reads opens too. op-sqlite
  // creates a missing file at open, so delete() always finds one.
  const db = open({
    name: opts.name ?? DEFAULT_NAME,
    ...(opts.location !== undefined && { location: opts.location }),
  });
  db.delete();
}

/**
 * A bound as SQLite's LIMIT and OFFSET take it: a whole number, or Infinity for none, as
 * MemoryStore takes them. SQLite refuses a fraction or an infinity there.
 */
function bound(name: string, value: number): number {
  // A JavaScript caller may pass a string, which Math.floor would make NaN: no bound.
  if (typeof value !== "number" || Number.isNaN(value) || value < 0)
    throw new Error(`${name} must be 0 or more.`);
  return Math.floor(value);
}

/**
 * The key getter, or null for `"none"`. Anything else is refused rather than read as no
 * encryption, as a JavaScript caller may pass a misspelled or missing option.
 */
function encryptionOption(encryption: SQLiteStoreOptions["encryption"]) {
  if (encryption === "none") return null;
  if (typeof encryption === "object" && encryption !== null && typeof encryption.key === "function")
    return encryption.key;
  throw new Error('Choose the store\'s encryption: { key: () => Promise<string> } or "none".');
}

/**
 * The key from the app's getter. A getter that throws or finds no key leaves the file as it
 * was: a locked Keychain must not cost a file it can read later. op-sqlite applies no key
 * when it is empty or missing, so the file would be written in plain text; a getter that
 * found no key in the Keychain may answer undefined or null.
 */
async function readKey(getKey: () => Promise<string>): Promise<string> {
  let key: unknown;
  try {
    key = await getKey();
  } catch (err) {
    throw new SQLiteStoreError("key_unavailable", "The encryption key could not be read.", err);
  }
  if (typeof key !== "string" || key === "")
    throw new SQLiteStoreError("key_unavailable", "The encryption key is empty.");
  return key;
}

/**
 * SQLCipher answers `PRAGMA cipher_version` with its version; SQLite has no such pragma
 * and answers with no rows.
 */
async function requireCipher(db: DB) {
  let rows: Row[] = [];
  await db.transaction(async (tx) => {
    ({ rows } = await tx.execute("PRAGMA cipher_version"));
  });
  if (rows.length === 0)
    throw new SQLiteStoreError(
      "sqlcipher_missing",
      'An encryption key was given, but op-sqlite was built without SQLCipher. Set "sqlcipher": true in the op-sqlite config of the app\'s package.json and rebuild.',
    );
}

/** SQLITE_CORRUPT and SQLITE_NOTADB, which SQLCipher also answers for a wrong key. */
const UNREADABLE_CODES = new Set([11, 26]);
/** SQLite's own text for those two codes, for errors that carry no code. */
const UNREADABLE_TEXT = /file is not a database|database disk image is malformed/;

/**
 * Whether SQLite found the file unreadable. op-sqlite's native build sets SQLite's result
 * code on `code`; its Node build keeps only the message, which holds SQLite's own text.
 */
function unreadable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") return UNREADABLE_CODES.has(code);
  return err instanceof Error && UNREADABLE_TEXT.test(err.message);
}

/**
 * Reads the schema, the first read of the file, as SQLCipher's docs advise: a wrong key is
 * not refused when it is set, only when a page is read. A file this key, or no key, cannot
 * read fails with SQLITE_NOTADB, or SQLITE_CORRUPT, which openError maps. Anything else,
 * such as a busy or full disk, is passed on as it is, since the file may read later.
 */
async function requireReadable(db: DB) {
  await db.transaction(async (tx) => {
    await tx.execute("SELECT count(*) FROM sqlite_master");
  });
}

/**
 * An error from opening the store, as the app sees it: SQLITE_NOTADB or SQLITE_CORRUPT
 * becomes `store_unreadable`, whichever read at open met it. The schema read meets a wrong
 * key, and the migrations' and finishClear's reads meet a page corrupt past the first.
 */
function openError(err: unknown): unknown {
  if (err instanceof SQLiteStoreError || !unreadable(err)) return err;
  return new SQLiteStoreError(
    "store_unreadable",
    "The store's file cannot be read with this key, or without one: the key changed or was lost, encryption was turned on or off, or the file is corrupt. Delete it with deleteSQLiteStore and open the store again; writes still queued in it are lost.",
    err,
  );
}

async function migrate(db: DB) {
  let version = 0;
  await db.transaction(async (tx) => {
    version = await userVersion(tx);
  });
  if (version > migrations.length)
    throw new SQLiteStoreError(
      "schema_too_new",
      `The store's schema is version ${version}, newer than this package knows (${migrations.length}).`,
    );
  for (const [i, statements] of migrations.entries()) {
    if (i < version) continue;
    await db.transaction(async (tx) => {
      // Another connection to the file, as a second open while the first migrates, may
      // have applied this migration since the version was read.
      if ((await userVersion(tx)) > i) return;
      for (const sql of statements) await tx.execute(sql);
      // A pragma takes no bound parameter; the version is an integer from the code.
      await tx.execute(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

/** The meta key clear() sets with its delete and removes once its VACUUM is done. */
const CLEAR_PENDING = "clear_pending";

/** The meta key of the install's device id, which clear() keeps. */
const DEVICE_ID = "device_id";

/**
 * Finishes a clear() cut short after its delete, as when the app was killed or the VACUUM
 * failed: the deleted text is still in the file's free pages, or in the free space of a
 * page still in use, which `freelist_count` does not show. The marker clear() leaves says
 * so even after the next user saved rows; an empty file is rebuilt too, as a cut-short
 * clear() of an earlier version left no marker, and rebuilding an empty file is cheap. No
 * call is open yet, so VACUUM runs outside a transaction as in clear().
 */
async function finishClear(db: DB) {
  let leftover = false;
  await db.transaction(async (tx) => {
    const row = first(
      await tx.execute(
        `SELECT EXISTS (SELECT 1 FROM meta WHERE key = ?)
           OR (NOT EXISTS (SELECT 1 FROM meta WHERE key <> ?)
             AND NOT EXISTS (SELECT 1 FROM conversations)
             AND NOT EXISTS (SELECT 1 FROM messages)
             AND NOT EXISTS (SELECT 1 FROM writes)
             AND NOT EXISTS (SELECT 1 FROM inbox)) AS leftover`,
        [CLEAR_PENDING, DEVICE_ID],
      ),
    );
    leftover = int(row, "leftover") === 1;
  });
  if (!leftover) return;
  await db.execute("VACUUM");
  await endClear(db);
}

/** Removes clear()'s marker once its VACUUM is done. */
async function endClear(db: DB) {
  await db.transaction(async (tx) => {
    await tx.execute("DELETE FROM meta WHERE key = ?", [CLEAR_PENDING]);
  });
}

interface Bounds {
  conversations: number;
  messagesPerConversation: number;
  maxBytes: number;
  inboxEntries: number;
}

/**
 * Keeps the latest `messagesPerConversation` messages of the `conversations` used most
 * recently, within `maxBytes`; the conversations used least recently go first, messages
 * and position. A conversation with queued writes stays, so a refusal can still undo what
 * the app showed of it, and so does the one used last. Apart from these, it keeps the
 * `inboxEntries` inbox entries with the newest activity, and the unread totals.
 */
export class SQLiteStore implements ChatStore {
  readonly #db: DB;
  readonly #bounds: Bounds;
  #closing: Promise<void> | null = null;
  /** Settles when the store's latest call is done; each call starts after the one before. */
  #tail: Promise<unknown> = Promise.resolve();

  /** Use openSQLiteStore, which migrates the file first. */
  constructor(db: DB, bounds: Bounds) {
    this.#db = db;
    this.#bounds = bounds;
  }

  async messages(conversationId: string, limit: number): Promise<Message[]> {
    if (!(limit > 0)) return [];
    // SQLite takes LIMIT -1 as no limit, and refuses a fraction or an infinity.
    const n = Number.isFinite(limit) ? Math.floor(limit) : -1;
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      await tx.execute(
        `UPDATE conversations SET used = (SELECT max(used) + 1 FROM conversations) WHERE id = ?`,
        [conversationId],
      );
      ({ rows } = await tx.execute(
        `SELECT body FROM (
           SELECT body, seq FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq`,
        [conversationId, n],
      ));
    });
    return rows.map((r) => parse<Message>(r));
  }

  async message(conversationId: string, messageId: string): Promise<Message | null> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({ rows } = await tx.execute(
        "SELECT body FROM messages WHERE conversation_id = ? AND id = ?",
        [conversationId, messageId],
      ));
    });
    const row = rows[0];
    return row ? parse<Message>(row) : null;
  }

  async saveMessages(messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) return;
    await this.#tx(async (tx) => {
      const touched = new Set<string>();
      for (const m of messages) {
        // A same-version copy replaces the one held when it quotes a newer version of its
        // parent, or the same one and its links last longer, as MemoryStore does. A quote's
        // version is -1 with none, and higher than any summary when unavailable.
        // Each link subquery is when the body's first signed link, its own or its quote's,
        // expires, as a Julian day, NULL when it has none.
        // Written out, not built.
        await tx.execute(
          `INSERT INTO messages (conversation_id, id, seq, version, body) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, id) DO UPDATE
             SET seq = excluded.seq, version = excluded.version, body = excluded.body
             WHERE excluded.version > messages.version
                OR (excluded.version = messages.version
                    AND (CASE WHEN coalesce(json_type(excluded.body, '$.parent'), 'null') = 'null' THEN -1
                              WHEN json_extract(excluded.body, '$.parent.unavailable') THEN 9007199254740991
                              ELSE json_extract(excluded.body, '$.parent.version') END)
                      > (CASE WHEN coalesce(json_type(messages.body, '$.parent'), 'null') = 'null' THEN -1
                              WHEN json_extract(messages.body, '$.parent.unavailable') THEN 9007199254740991
                              ELSE json_extract(messages.body, '$.parent.version') END))
                OR (excluded.version = messages.version
                    AND (CASE WHEN coalesce(json_type(excluded.body, '$.parent'), 'null') = 'null' THEN -1
                              WHEN json_extract(excluded.body, '$.parent.unavailable') THEN 9007199254740991
                              ELSE json_extract(excluded.body, '$.parent.version') END)
                      = (CASE WHEN coalesce(json_type(messages.body, '$.parent'), 'null') = 'null' THEN -1
                              WHEN json_extract(messages.body, '$.parent.unavailable') THEN 9007199254740991
                              ELSE json_extract(messages.body, '$.parent.version') END)
                    AND (SELECT min(julianday(json_extract(value, '$.expiresAt')))
                           FROM (SELECT value FROM json_each(excluded.body, '$.attachments')
                                 UNION ALL SELECT value FROM json_each(excluded.body, '$.parent.attachments')))
                      > (SELECT min(julianday(json_extract(value, '$.expiresAt')))
                           FROM (SELECT value FROM json_each(messages.body, '$.attachments')
                                 UNION ALL SELECT value FROM json_each(messages.body, '$.parent.attachments'))))`,
          [m.conversationId, m.id, m.seq, m.version, JSON.stringify(m)],
        );
        touched.add(m.conversationId);
      }
      const keep = this.#bounds.messagesPerConversation;
      for (const id of touched) {
        if (Number.isFinite(keep))
          await tx.execute(
            `DELETE FROM messages WHERE conversation_id = ? AND id IN (
               SELECT id FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT -1 OFFSET ?
             )`,
            [id, id, keep],
          );
        await use(tx, id);
      }
      await this.#evict(tx);
    });
  }

  async saveChanges(messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) return;
    await this.#tx(async (tx) => {
      for (const m of messages) {
        const body = JSON.stringify(m);
        // Compares quotes and link expiry as saveMessages does; x is the new copy.
        await tx.execute(
          `UPDATE messages SET version = x.v, body = x.b
             FROM (SELECT ? AS b, ? AS v) AS x
           WHERE conversation_id = ? AND id = ?
             AND (messages.version < x.v
                  OR (messages.version = x.v
                      AND (CASE WHEN coalesce(json_type(x.b, '$.parent'), 'null') = 'null' THEN -1
                                WHEN json_extract(x.b, '$.parent.unavailable') THEN 9007199254740991
                                ELSE json_extract(x.b, '$.parent.version') END)
                        > (CASE WHEN coalesce(json_type(messages.body, '$.parent'), 'null') = 'null' THEN -1
                                WHEN json_extract(messages.body, '$.parent.unavailable') THEN 9007199254740991
                                ELSE json_extract(messages.body, '$.parent.version') END))
                  OR (messages.version = x.v
                      AND (CASE WHEN coalesce(json_type(x.b, '$.parent'), 'null') = 'null' THEN -1
                                WHEN json_extract(x.b, '$.parent.unavailable') THEN 9007199254740991
                                ELSE json_extract(x.b, '$.parent.version') END)
                        = (CASE WHEN coalesce(json_type(messages.body, '$.parent'), 'null') = 'null' THEN -1
                                WHEN json_extract(messages.body, '$.parent.unavailable') THEN 9007199254740991
                                ELSE json_extract(messages.body, '$.parent.version') END)
                      AND (SELECT min(julianday(json_extract(value, '$.expiresAt')))
                             FROM (SELECT value FROM json_each(x.b, '$.attachments')
                                 UNION ALL SELECT value FROM json_each(x.b, '$.parent.attachments')))
                        > (SELECT min(julianday(json_extract(value, '$.expiresAt')))
                             FROM (SELECT value FROM json_each(messages.body, '$.attachments')
                                 UNION ALL SELECT value FROM json_each(messages.body, '$.parent.attachments')))))`,
          [body, m.version, m.conversationId, m.id],
        );
      }
      await this.#evict(tx);
    });
  }

  async position(conversationId: string): Promise<SyncPosition | null> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({ rows } = await tx.execute(
        `SELECT last_seq, feed_version FROM conversations
         WHERE id = ? AND last_seq IS NOT NULL`,
        [conversationId],
      ));
    });
    const row = rows[0];
    return row ? { lastSeq: int(row, "last_seq"), feedVersion: int(row, "feed_version") } : null;
  }

  async savePosition(conversationId: string, position: SyncPosition): Promise<void> {
    await this.#tx(async (tx) => {
      await use(tx, conversationId);
      await tx.execute(`UPDATE conversations SET last_seq = ?, feed_version = ? WHERE id = ?`, [
        position.lastSeq,
        position.feedVersion,
        conversationId,
      ]);
      await this.#evict(tx);
    });
  }

  async deleteConversation(conversationId: string): Promise<void> {
    await this.#tx(async (tx) => {
      await drop(tx, conversationId);
      await tx.execute("PRAGMA incremental_vacuum");
    });
  }

  async owner(): Promise<string | null> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({ rows } = await tx.execute(`SELECT value FROM meta WHERE key = 'owner'`));
    });
    const row = rows[0];
    return row ? str(row, "value") : null;
  }

  async saveOwner(userId: string): Promise<void> {
    await this.#tx(async (tx) => {
      await tx.execute(
        `INSERT INTO meta (key, value) VALUES ('owner', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [userId],
      );
    });
  }

  /**
   * The install's device id, made once and kept by clear(), so sign-out keeps it: pass it
   * as the client's `deviceId` and to the push device, so the socket and the push
   * registration name the same install. 32 random hexadecimal digits.
   */
  async deviceId(): Promise<string> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      await tx.execute(
        `INSERT INTO meta (key, value) VALUES (?, lower(hex(randomblob(16))))
         ON CONFLICT (key) DO NOTHING`,
        [DEVICE_ID],
      );
      ({ rows } = await tx.execute("SELECT value FROM meta WHERE key = ?", [DEVICE_ID]));
    });
    const row = rows[0];
    if (!row) throw new Error("The device id was not saved.");
    return str(row, "value");
  }

  async writes(): Promise<QueuedWrite[]> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({ rows } = await tx.execute("SELECT body FROM writes ORDER BY rank"));
    });
    return rows.map((r) => parse<QueuedWrite>(r));
  }

  async saveWrite(write: QueuedWrite): Promise<void> {
    await this.#tx(async (tx) => {
      await tx.execute(
        `INSERT INTO writes (id, conversation_id, body) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE
           SET conversation_id = excluded.conversation_id, body = excluded.body`,
        [write.id, write.conversationId, JSON.stringify(write)],
      );
    });
  }

  async deleteWrite(id: string): Promise<void> {
    await this.#tx(async (tx) => {
      await tx.execute("DELETE FROM writes WHERE id = ?", [id]);
      await tx.execute("PRAGMA incremental_vacuum");
    });
  }

  async inbox(): Promise<StoredInbox | null> {
    let place: Row | undefined;
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({
        rows: [place],
      } = await tx.execute(`SELECT value AS body FROM meta WHERE key = 'inbox'`));
      if (place === undefined) return;
      ({ rows } = await tx.execute(
        "SELECT body FROM inbox ORDER BY activity DESC, conversation_id DESC",
      ));
    });
    if (place === undefined) return null;
    return { ...parse<Omit<StoredInbox, "entries">>(place), entries: rows.map((r) => parse(r)) };
  }

  async saveInbox(change: InboxChange): Promise<void> {
    await this.#tx(async (tx) => {
      const { rows } = await tx.execute(
        `SELECT json_extract(value, '$.complete') AS complete FROM meta WHERE key = 'inbox'`,
      );
      let complete = change.reset || (rows[0] !== undefined && int(rows[0], "complete") === 1);
      if (change.reset) await tx.execute("DELETE FROM inbox");
      for (const id of change.remove)
        await tx.execute("DELETE FROM inbox WHERE conversation_id = ?", [id]);
      for (const e of change.put)
        await tx.execute(
          `INSERT INTO inbox (conversation_id, activity, body) VALUES (?, ?, ?)
           ON CONFLICT (conversation_id) DO UPDATE
             SET activity = excluded.activity, body = excluded.body`,
          [e.conversation.id, activityMicros(e.lastActivityAt), JSON.stringify(e)],
        );
      const bound = this.#bounds.inboxEntries;
      // Counted first: op-sqlite's Node build reports no rows affected.
      const over = Number.isFinite(bound)
        ? int(
            first(await tx.execute("SELECT max(0, count(*) - ?) AS over FROM inbox", [bound])),
            "over",
          )
        : 0;
      if (over > 0) {
        await tx.execute(
          `DELETE FROM inbox WHERE conversation_id IN (
             SELECT conversation_id FROM inbox
             ORDER BY activity DESC, conversation_id DESC LIMIT -1 OFFSET ?)`,
          [bound],
        );
        complete = false;
      }
      const place = { inboxSeq: change.inboxSeq, epoch: change.epoch, complete };
      await tx.execute(
        `INSERT INTO meta (key, value) VALUES ('inbox', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [JSON.stringify(place)],
      );
      // An inbox save evicts no conversation: the inbox has its own bound, and the next
      // message save keeps the file within maxBytes.
      await tx.execute("PRAGMA incremental_vacuum");
    });
  }

  async unreadTotals(): Promise<UnreadCounts | null> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({ rows } = await tx.execute(`SELECT value AS body FROM meta WHERE key = 'unread'`));
    });
    const row = rows[0];
    return row ? parse<UnreadCounts>(row) : null;
  }

  async saveUnreadTotals(counts: UnreadCounts): Promise<void> {
    await this.#tx(async (tx) => {
      await tx.execute(
        `INSERT INTO meta (key, value) VALUES ('unread', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [JSON.stringify(counts)],
      );
    });
  }

  /** A conversation's composer draft, a JSON row of meta under `draft:` and its id. */
  async draft(conversationId: string): Promise<Draft | null> {
    let rows: Row[] = [];
    await this.#tx(async (tx) => {
      ({ rows } = await tx.execute(`SELECT value AS body FROM meta WHERE key = ?`, [
        `draft:${conversationId}`,
      ]));
    });
    const row = rows[0];
    return row ? parse<Draft>(row) : null;
  }

  async saveDraft(conversationId: string, draft: Draft | null): Promise<void> {
    await this.#tx(async (tx) => {
      if (draft === null)
        await tx.execute("DELETE FROM meta WHERE key = ?", [`draft:${conversationId}`]);
      else
        await tx.execute(
          `INSERT INTO meta (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          [`draft:${conversationId}`, JSON.stringify(draft)],
        );
    });
  }

  /**
   * Deletes everything, then rebuilds the file so no trace of it is left: SQLite only marks
   * deleted content free, where it can be recovered, and VACUUM rewrites the file from
   * what remains.
   */
  async clear(): Promise<void> {
    await this.#serial(async () => {
      await this.#db.transaction(async (tx) => {
        await tx.execute("DELETE FROM messages");
        await tx.execute("DELETE FROM conversations");
        await tx.execute("DELETE FROM writes");
        await tx.execute("DELETE FROM inbox");
        // The device id names the install, not the user: the next user's pushes reuse it.
        await tx.execute("DELETE FROM meta WHERE key <> ?", [DEVICE_ID]);
        // Kept until the VACUUM is done, so the next open finishes it if it is not.
        await tx.execute("INSERT INTO meta (key, value) VALUES (?, '1')", [CLEAR_PENDING]);
      });
      // VACUUM cannot run in a transaction; #serial keeps every other call out until done.
      await this.#db.execute("VACUUM");
      await endClear(this.#db);
    });
  }

  /**
   * Closes the connection, as before the app reloads its JavaScript, once the calls made
   * before it are done: op-sqlite closes at once, under a transaction still running.
   */
  close(): Promise<void> {
    // A second close answers as the first, rather than queue behind a closed connection.
    this.#closing ??= this.#serial(async () => this.#db.close());
    return this.#closing;
  }

  /** Runs `work` once every call made before it is done. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    // A call made after close() would run on a closed connection.
    if (this.#closing !== null) return Promise.reject(new Error("The store is closed."));
    const run = this.#tail.then(work);
    this.#tail = run.catch(() => {});
    return run;
  }

  #tx(fn: (tx: Transaction) => Promise<void>): Promise<void> {
    return this.#serial(() => this.#db.transaction(fn));
  }

  /**
   * Evicts the conversations used least recently past the count bound, then while the rows
   * fill more than `maxBytes`, and hands the pages freed back, those of trimmed or replaced
   * messages too.
   */
  async #evict(tx: Transaction) {
    const { rows: over } = Number.isFinite(this.#bounds.conversations)
      ? await tx.execute(
          `SELECT id FROM conversations
           WHERE id NOT IN (SELECT conversation_id FROM writes)
             AND used < (SELECT max(used) FROM conversations)
           ORDER BY used
           LIMIT max(0, (SELECT count(*) FROM conversations) - ?)`,
          [this.#bounds.conversations],
        )
      : { rows: [] };
    for (const row of over) await drop(tx, str(row, "id"));
    while ((await usedBytes(tx)) > this.#bounds.maxBytes) {
      const { rows } = await tx.execute(
        `SELECT id FROM conversations
         WHERE id NOT IN (SELECT conversation_id FROM writes)
           AND used < (SELECT max(used) FROM conversations)
         ORDER BY used
         LIMIT 1`,
      );
      const row = rows[0];
      if (!row) break;
      await drop(tx, str(row, "id"));
    }
    await tx.execute("PRAGMA incremental_vacuum");
  }
}

type Row = Record<string, Scalar>;

/** Marks a conversation used now, adding its row when the store has none. */
async function use(tx: Transaction, conversationId: string) {
  await tx.execute(
    `INSERT INTO conversations (id, used)
     VALUES (?, (SELECT coalesce(max(used), 0) + 1 FROM conversations))
     ON CONFLICT (id) DO UPDATE SET used = excluded.used`,
    [conversationId],
  );
}

/** Deletes a conversation's messages and position. Its queued writes stay. */
async function drop(tx: Transaction, conversationId: string) {
  await tx.execute("DELETE FROM messages WHERE conversation_id = ?", [conversationId]);
  await tx.execute("DELETE FROM conversations WHERE id = ?", [conversationId]);
}

async function userVersion(tx: Transaction): Promise<number> {
  return int(
    first(await tx.execute("SELECT user_version FROM pragma_user_version")),
    "user_version",
  );
}

/** The bytes the file's pages in use take: the file less its free pages. */
async function usedBytes(tx: Transaction): Promise<number> {
  const pages = int(
    first(await tx.execute("SELECT page_count FROM pragma_page_count")),
    "page_count",
  );
  const free = int(
    first(await tx.execute("SELECT freelist_count FROM pragma_freelist_count")),
    "freelist_count",
  );
  const size = int(first(await tx.execute("SELECT page_size FROM pragma_page_size")), "page_size");
  return (pages - free) * size;
}

function first(result: { rows: Row[] }): Row {
  const row = result.rows[0];
  if (!row) throw new Error("The store's query returned no row.");
  return row;
}

function str(row: Row, column: string): string {
  const v = row[column];
  if (typeof v !== "string") throw new Error(`The store's column ${column} is not text.`);
  return v;
}

function int(row: Row, column: string): number {
  const v = row[column];
  if (typeof v !== "number") throw new Error(`The store's column ${column} is not a number.`);
  return v;
}

function parse<T>(row: Row): T {
  return JSON.parse(str(row, "body"));
}
