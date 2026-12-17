// Your reads, unread marks, membership changes (mute, hide, notify mode) and accepts or
// declines of a message request, shown in the inbox before the server confirms them.
// Each is a queued write; while it waits, and until the
// inbox holds an entry that shows it, the inbox shows your own member as the server will
// make it, and the unread totals count it. A mark the server refused leaves the queue and
// the inbox shows the entry as the server holds it again.

import type { InboxEntry } from "./inbox.js";
import type { Member } from "./types.js";
import type { UnreadCounts } from "./unread.js";
import type { MembershipUpdate } from "./write-queue.js";

/** What one change of your member asks. */
export type MarkAsk = { conversationId: string } & (
  | {
      kind: "read";
      /** A read's seq, as asked. */
      seq: number;
    }
  | {
      kind: "unread";
      /** An unread's seq, or null for the latest message. */
      seq: number | null;
    }
  | { kind: "membership"; update: MembershipUpdate }
  | { kind: "accept" }
  | { kind: "decline" }
  | {
      /** One conversation of a read of every conversation. */
      kind: "readAll";
      /** The seq of the latest message the server's read reaches, as the user asked. */
      seq: number;
    }
);

/**
 * One change of your member in the queue, as the inbox shows it: `queued` until the server
 * applied it, then `applied` until the inbox holds an entry that shows it.
 */
export type Mark = MarkAsk &
  (
    | { state: "queued" }
    | {
        state: "applied";
        /**
         * For a read, the read receipt the server answered with; for an unread, the seq it
         * marked from; for a read of every conversation, the seq asked; 0 for the others.
         */
        applied: number;
        /** Your member as the server answered. */
        member: Member;
        /** The inbox_seq of the entry held when the server applied it: a newer entry is its answer, or later. */
        heldSeq: number;
        /** The number of totals reads begun when the server applied it. */
        countedAfter: number;
        /** The number of inbox syncs begun when the server applied it. */
        syncedAfter: number;
      }
  );

/**
 * Your own member of the entry: the one that carries an unread count. A user token sees
 * the private fields, such as the unread count, on its own member only (openapi `Member`).
 */
export function ownMember(e: InboxEntry): Member | undefined {
  return ownOf(e.conversation.members);
}

/** Your own member among `members`, as ownMember finds it. */
export function ownOf(members: readonly Member[]): Member | undefined {
  return members.find((m) => m.unreadCount !== null);
}

/**
 * Your member after a read of `seq`, as Core's mark_read makes it: the receipt only moves
 * forward, a read that reaches the mark clears it, and a read of everything up to `last`
 * leaves nothing to count. The same member when the read changes nothing.
 */
export function readTo(m: Member, seq: number, last: number): Member {
  const clears = m.unreadFromSeq !== null && m.unreadFromSeq <= seq;
  const readSeq = Math.max(m.readSeq, seq);
  if (readSeq === m.readSeq && !clears) return m;
  const all = readSeq >= last && (clears || m.unreadFromSeq === null);
  return {
    ...m,
    readSeq,
    deliveredSeq: Math.max(m.deliveredSeq, readSeq),
    unreadFromSeq: clears ? null : m.unreadFromSeq,
    unreadCount: all ? 0 : m.unreadCount,
    mentionCount: all ? 0 : m.mentionCount,
  };
}

/** The entry with your member as `marks`, in queue order, leave it. */
export function withMarks(e: InboxEntry, marks: readonly Mark[]): InboxEntry {
  const own = ownMember(e);
  if (own === undefined || marks.length === 0) return e;
  const latest = e.conversation.lastMessage;
  const last = Math.max(e.conversation.lastSeq, latest?.seq ?? 0);
  let m: Member = own;
  for (const mark of marks) {
    if (mark.kind === "membership") m = withMembership(m, mark, last);
    else if (mark.kind === "accept" || mark.kind === "decline")
      m = {
        ...m,
        status:
          mark.state === "applied"
            ? mark.member.status
            : mark.kind === "accept"
              ? "accepted"
              : "declined",
      };
    else if (mark.kind === "read") {
      // A local read never moves past the latest message the entry holds.
      m = readTo(m, Math.min(mark.seq ?? 0, last), last);
    } else if (mark.kind === "readAll") m = readAll(readTo(m, Math.min(mark.seq, last), last));
    else {
      // As Core's mark_unread: the conversation shows again, marked from the seq or the
      // latest message. The count is the server's to make; a latest message from someone
      // else counts at least itself.
      const from = mark.state === "applied" ? mark.applied : (mark.seq ?? last);
      const counted =
        latest !== null &&
        latest.seq >= from &&
        latest.senderId !== own.userId &&
        latest.moderation !== "shadowed";
      m = {
        ...m,
        hidden: m.hidden === null ? null : false,
        unreadFromSeq: from,
        unreadCount: Math.max(m.unreadCount ?? 0, counted ? 1 : 0),
      };
    }
  }
  if (m === own) return e;
  return {
    ...e,
    conversation: {
      ...e.conversation,
      members: e.conversation.members.map((x) => (x === own ? m : x)),
    },
  };
}

/**
 * Your member as Core's mark_all_read leaves it after the read: no unread mark and nothing
 * counted, whatever the counts said before. The same member when it already was.
 */
function readAll(m: Member): Member {
  if (m.unreadFromSeq === null && m.unreadCount === 0 && m.mentionCount === 0) return m;
  return { ...m, unreadFromSeq: null, unreadCount: 0, mentionCount: 0 };
}

/**
 * Your member after a membership change, as Core's update_membership makes it: fields left
 * out keep their value, and a hide that does not cover the latest message (`last`) leaves
 * the conversation shown. An applied change shows the server's answer.
 */
function withMembership(
  m: Member,
  mark: Extract<Mark, { kind: "membership" }>,
  last: number,
): Member {
  if (mark.state === "applied")
    return {
      ...m,
      mutedUntil: mark.member.mutedUntil,
      hidden: mark.member.hidden,
      notify: mark.member.notify,
    };
  const u = mark.update;
  // A hide sent without seen_seq hides whatever came before, as Core's later_visible?.
  const covers = u.seenSeq == null || u.seenSeq >= last;
  return {
    ...m,
    mutedUntil: u.mutedUntil !== undefined ? u.mutedUntil : m.mutedUntil,
    notify: u.notify !== undefined ? u.notify : m.notify,
    hidden: u.hidden === undefined || m.hidden === null ? m.hidden : u.hidden && covers,
  };
}

/**
 * Whether the entry, as the server sent it, shows the applied `mark`, or a later change:
 * a receipt only moves forward, but a mark another device cleared or moved since never
 * shows its seq again, so an entry newer than the one held when it was applied answers it.
 * A read that reached an unread mark shows only once the mark is gone too: a read that
 * clears a mark without moving the receipt finds the receipt there already.
 */
export function shows(e: InboxEntry, mark: Mark): boolean {
  if (mark.state !== "applied") return false;
  const own = ownMember(e);
  if (own === undefined) return true;
  // A newer entry than the one held when the server applied it is its answer, or later.
  if (mark.kind === "membership")
    return (
      e.inboxSeq > mark.heldSeq ||
      (own.mutedUntil === mark.member.mutedUntil &&
        own.hidden === mark.member.hidden &&
        own.notify === mark.member.notify)
    );
  if (mark.kind === "accept" || mark.kind === "decline")
    return e.inboxSeq > mark.heldSeq || own.status === mark.member.status;
  if (mark.kind === "unread")
    return own.unreadFromSeq === mark.applied || e.inboxSeq > mark.heldSeq;
  // A read of every conversation leaves no mark and nothing counted, so an entry that still
  // counts something shows it only when it is newer than the one held at the answer: a
  // later message or mark. The entry held then may count something the read cleared.
  if (mark.kind === "readAll")
    return (
      own.readSeq >= mark.applied &&
      ((own.unreadFromSeq === null && own.unreadCount === 0 && own.mentionCount === 0) ||
        e.inboxSeq > mark.heldSeq)
    );
  const cleared =
    own.unreadFromSeq === null || own.unreadFromSeq > (mark.seq ?? 0) || e.inboxSeq > mark.heldSeq;
  return own.readSeq >= mark.applied && cleared;
}

/**
 * What the entry adds to the unread totals, as Core's `@unread` counts it: an accepted
 * conversation the inbox shows, not hidden, archived or muted.
 */
export function counted(e: InboxEntry, now: number): UnreadCounts {
  const own = ownMember(e);
  const muted = own?.mutedUntil != null && Date.parse(own.mutedUntil) > now;
  if (
    own === undefined ||
    own.status !== "accepted" ||
    own.hidden === true ||
    muted ||
    (e.conversation.state !== "active" && e.conversation.state !== "frozen")
  )
    return { messages: 0, conversations: 0, mentions: 0 };
  const messages = own.unreadCount ?? 0;
  return {
    messages,
    conversations: messages > 0 || own.unreadFromSeq !== null ? 1 : 0,
    mentions: own.mentionCount ?? 0,
  };
}
