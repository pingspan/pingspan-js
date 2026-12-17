// Your own sends, edits and deletes shown in the inbox before the server stores them.
// While a send waits, the entry shows it as `pending`, the preview in place of
// the latest message, and lists by when it was sent; a failed send shows there until a
// newer message arrives. A queued edit or delete of the latest message shows on it as the
// server will make it. The server's copy replaces each once the inbox holds it.

import { activityMicros } from "./activity.js";
import type { LocalMessage } from "./client.js";
import type { InboxEntry } from "./inbox.js";
import { ownMember } from "./inbox-marks.js";
import { editedTo, foldEdits, tombstoneOf } from "./message-overlay.js";
import type { Message } from "./types.js";
import { uuidv7Time } from "./uuid.js";
import type { QueuedSend, QueuedWrite, WriteTarget } from "./write-queue.js";

/** A queued write the inbox shows: a send, an edit or a delete. */
export type OwnWrite = Extract<QueuedWrite, { kind: "send" | "edit" | "delete" }>;

/** Whether `w` is a write the inbox shows. */
export const isOwnWrite = (w: QueuedWrite): w is OwnWrite =>
  w.kind === "send" || w.kind === "edit" || w.kind === "delete";

/** A queued send as `handle.pending()` and the inbox show it. */
export const toLocal = (w: QueuedSend): LocalMessage => ({
  clientMessageId: w.id,
  conversationId: w.conversationId,
  customType: w.customType ?? null,
  text: w.text,
  attachments: w.attachments,
  parentMessageId: w.parentMessageId,
  parent: w.parent ?? null,
  mentionedUserIds: w.mentionedUserIds ?? [],
  mentionAll: w.mentionAll ?? false,
  metadata: w.metadata,
  status: w.state,
  error: w.error,
  afterSeq: w.afterSeq ?? null,
});

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * When a write was made, on this device's clock: from its id when the SDK made it (a
 * UUIDv7), or else `seen`, when this run first saw it.
 */
export const madeAt = (id: string, seen: string): string =>
  UUID_V7.test(id) ? uuidv7Time(id) : seen;

const targets = (t: WriteTarget, m: { id?: string; clientMessageId: string }): boolean =>
  "messageId" in t ? t.messageId === m.id : t.clientMessageId === m.clientMessageId;

/**
 * Whether stored message `m` is your send `id`: client_message_ids are unique per sender
 * only, so another member's message can carry the same one. `own` is your user id, when the
 * entry lists your member.
 */
const isOwnSend = (m: Message, id: string, own: string | undefined): boolean =>
  m.clientMessageId === id && (own === undefined || m.senderId === own);

/** Whether your write `t` is about stored message `m`. */
const about = (t: WriteTarget, m: Message, own: string | undefined): boolean =>
  "messageId" in t ? t.messageId === m.id : isOwnSend(m, t.clientMessageId, own);

/**
 * The entry with your writes, in queue order, shown on it. `at` gives when each write was
 * made. The same entry when they change nothing it shows.
 */
export function withWrites(
  e: InboxEntry,
  writes: readonly OwnWrite[],
  at: (w: OwnWrite) => string,
): InboxEntry {
  if (writes.length === 0) return e;
  const latest = e.conversation.lastMessage;
  const own = ownMember(e)?.userId;
  const deletes = writes.filter((w) => w.kind === "delete");
  // A refused edit stays in the queue, failed, but shows no more.
  const edits = writes.filter(
    (w): w is Extract<OwnWrite, { kind: "edit" }> => w.kind === "edit" && w.state !== "failed",
  );
  // The newest send not stored yet that you did not delete: the one sent last (a retried
  // send keeps its place in the queue but shows as sent when retried), of two sent at once
  // the later in the queue. A failed send shows only until a message newer than the ones
  // it followed arrives, as `handle.state` places it; one with no place (afterSeq null)
  // stays, as `handle.state` shows it last.
  let pending: QueuedSend | undefined;
  for (const w of writes) {
    if (w.kind !== "send") continue;
    if (latest !== null && isOwnSend(latest, w.id, own)) continue;
    if (deletes.some((d) => targets(d.target, { clientMessageId: w.id }))) continue;
    if (
      w.state === "failed" &&
      latest !== null &&
      typeof w.afterSeq === "number" &&
      w.afterSeq < latest.seq
    )
      continue;
    if (pending === undefined || activityMicros(at(w)) >= activityMicros(at(pending))) pending = w;
  }
  if (pending !== undefined) {
    const id = pending.id;
    const local = toLocal(pending);
    const mine = edits.filter((w) => targets(w.target, { clientMessageId: id }));
    const sent = at(pending);
    // A send shows a conversation you hid again, as the server's does; a refused one not.
    const shown = pending.state === "failed" ? e : unhidden(e);
    return {
      ...shown,
      lastActivityAt:
        activityMicros(sent) > activityMicros(e.lastActivityAt) ? sent : e.lastActivityAt,
      pending: mine.length === 0 ? local : { ...local, ...foldEdits(local, mine) },
    };
  }
  if (latest === null || latest.deletedAt !== null) return e;
  const shown = onLatest(latest, own, deletes, edits, at);
  return shown === latest ? e : { ...e, conversation: { ...e.conversation, lastMessage: shown } };
}

/**
 * The entry with your member no longer hidden, as Core makes it on your send (its hidden
 * flag clears); the same entry when it was not hidden.
 */
export function unhidden(e: InboxEntry): InboxEntry {
  const own = ownMember(e);
  if (own?.hidden !== true) return e;
  return {
    ...e,
    conversation: {
      ...e.conversation,
      members: e.conversation.members.map((m) => (m === own ? { ...m, hidden: false } : m)),
    },
  };
}

/** The latest message with your queued delete or edits of it; a delete wins. */
function onLatest(
  m: Message,
  own: string | undefined,
  deletes: readonly Extract<OwnWrite, { kind: "delete" }>[],
  edits: readonly Extract<OwnWrite, { kind: "edit" }>[],
  at: (w: OwnWrite) => string,
): Message {
  const deleted = deletes.find((d) => about(d.target, m, own));
  if (deleted !== undefined) return tombstoneOf(m, at(deleted));
  const mine = edits.filter((w) => about(w.target, m, own));
  if (mine.length === 0) return m;
  const { text, metadata } = foldEdits(m, mine);
  const last = mine[mine.length - 1];
  return editedTo(m, text, metadata, last === undefined ? null : at(last));
}
