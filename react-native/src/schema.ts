// The SQLite store's schema, changed only by migrations. Each migration runs in
// one transaction with the `user_version` it brings the file to, so a crash leaves the file
// at the version before it. A migration keeps the write queue: when the shape of a stored
// message or write changes, the migration rewrites the rows to the new shape. The inbox
// rows hold conversations and their latest message: a migration that changes either shape
// rewrites them too, or deletes them with the `inbox` meta row, and the inbox is read again.

/** The statements of each migration, in order: index 0 brings the file to version 1. */
export const migrations: readonly (readonly string[])[] = [
  [
    // Lets the store hand back the pages it frees (`PRAGMA incremental_vacuum`). SQLite
    // takes this only before the first table is created.
    "PRAGMA auto_vacuum = INCREMENTAL",
    // One row per conversation the store holds anything of. `used` orders them by last
    // use, for eviction; the position is null until one is saved.
    `CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      used INTEGER NOT NULL,
      last_seq INTEGER,
      feed_version INTEGER
    ) STRICT`,
    "CREATE INDEX conversations_by_use ON conversations (used)",
    // A message as JSON, with the columns the store queries by.
    `CREATE TABLE messages (
      conversation_id TEXT NOT NULL,
      id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      version INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (conversation_id, id)
    ) STRICT`,
    "CREATE INDEX messages_by_seq ON messages (conversation_id, seq)",
    // The write queue in the order each write was first saved: an upsert keeps the rank.
    `CREATE TABLE writes (
      rank INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      body TEXT NOT NULL
    ) STRICT`,
    "CREATE INDEX writes_by_conversation ON writes (conversation_id)",
    // The store's owner, under the key "owner".
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  ],
  [
    // Messages name the members they mention. A message saved before has
    // neither field, so it mentions no one; json_insert leaves a message that has them.
    `UPDATE messages
        SET body = json_insert(body, '$.mentionedUserIds', json('[]'), '$.mentionAll', json('false'))`,
  ],
  [
    // Attachments carry a managed file's id, name and link expiry. An external
    // one saved before has none of the three, so all are null. A managed one saved before
    // has links of unknown age: its expiry is set long past, so the next read of the same
    // version replaces it and an open conversation renews it at once. json_insert leaves an
    // attachment that has them. The subquery's answer is text, so json() keeps it an array.
    `UPDATE messages
        SET body = json_set(body, '$.attachments', json((
          SELECT json_group_array(
                   json_insert(value, '$.fileId', json('null'), '$.name', json('null'),
                               '$.expiresAt',
                               CASE WHEN json_extract(value, '$.storage') = 'managed'
                                    THEN '1970-01-01T00:00:00Z' END))
            FROM (SELECT value FROM json_each(body, '$.attachments') ORDER BY key))))
      WHERE json_array_length(body, '$.attachments') > 0`,
  ],
  [
    // Messages say whether your server sent them silent. A message saved before
    // was not; json_insert leaves a message that has the field.
    `UPDATE messages SET body = json_insert(body, '$.silent', json('false'))`,
  ],
  [
    // Messages carry the preview of their first https link. A message saved
    // before has none; json_insert leaves a message that has the field.
    `UPDATE messages SET body = json_insert(body, '$.linkPreview', json('null'))`,
  ],
  [
    // Replies quote their parent. A message saved before has no quote; null makes
    // the next read of the same version, which has it, replace it. json_insert leaves a
    // message that has the field.
    `UPDATE messages SET body = json_insert(body, '$.parent', json('null'))`,
  ],
  [
    // The inbox the device shows before the network answers: one entry per
    // conversation as JSON, by the microseconds of its last activity, so the store keeps
    // the newest. Where it stands (inbox_seq, epoch, whether whole) and the unread totals
    // are JSON rows of meta, under "inbox" and "unread".
    `CREATE TABLE inbox (
      conversation_id TEXT PRIMARY KEY,
      activity INTEGER NOT NULL,
      body TEXT NOT NULL
    ) STRICT`,
    "CREATE INDEX inbox_by_activity ON inbox (activity, conversation_id)",
  ],
  [
    // Messages carry their custom type, and a reply's quote its parent's. A
    // message, quote or inbox entry saved before has none, so null; json_insert leaves one
    // that has the field. A queued send's quote gets it too, so the write queue is kept.
    `UPDATE messages SET body = json_insert(body, '$.customType', json('null'))`,
    `UPDATE messages SET body = json_insert(body, '$.parent.customType', json('null'))
      WHERE json_type(body, '$.parent') = 'object'
        AND coalesce(json_extract(body, '$.parent.unavailable'), 0) = 0`,
    `UPDATE writes SET body = json_insert(body, '$.parent.customType', json('null'))
      WHERE json_type(body, '$.parent') = 'object'
        AND coalesce(json_extract(body, '$.parent.unavailable'), 0) = 0`,
    `UPDATE inbox SET body = json_insert(body, '$.conversation.lastMessage.customType', json('null'))
      WHERE json_type(body, '$.conversation.lastMessage') = 'object'`,
    `UPDATE inbox
        SET body = json_insert(body, '$.conversation.lastMessage.parent.customType', json('null'))
      WHERE json_type(body, '$.conversation.lastMessage.parent') = 'object'
        AND coalesce(json_extract(body, '$.conversation.lastMessage.parent.unavailable'), 0) = 0`,
  ],
  [
    // Messages carry an AI reply's stream. A message or inbox entry saved before
    // is no reply, so null; json_insert leaves one that has the field.
    `UPDATE messages SET body = json_insert(body, '$.stream', json('null'))`,
    `UPDATE inbox SET body = json_insert(body, '$.conversation.lastMessage.stream', json('null'))
      WHERE json_type(body, '$.conversation.lastMessage') = 'object'`,
  ],
];
