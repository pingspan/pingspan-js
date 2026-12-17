// What a message list draws besides the messages themselves: runs of messages
// from one sender, the start of each day, the "new messages" line and where each member's
// "seen" mark sits. Framework-free, from a conversation's snapshot, so every UI binding
// and every set of parts work it out the same way.

import type { MessageItem } from "./conversation-state.js";
import type { Member } from "./types.js";

/** Messages from one sender this close together share a group. */
const DEFAULT_GROUP_GAP_MS = 5 * 60_000;

/** A run of messages from one sender, in one day, with no long pause between them. */
export interface MessageGroup {
  /** The first row's key: stable while the group's first message stays. */
  key: string;
  /** Who sent the group; null for messages your server sent with no sender. */
  senderId: string | null;
  /** The signed-in user sent it, including sends still queued. */
  mine: boolean;
  /** The day the group falls on, `YYYY-MM-DD` in `timeZone`. */
  day: string;
  /** The first group of its day in the list: draw a day marker above it. */
  startsDay: boolean;
  items: readonly MessageItem[];
}

export interface GroupOptions {
  /** The signed-in user, so their sends, queued ones included, group as `mine`. */
  userId: string | null;
  /** The longest pause inside a group. Default 5 minutes. */
  gapMs?: number;
  /** The IANA zone days are counted in. Default the device's. */
  timeZone?: string;
  /** The time a queued send counts as, in ms since the epoch. Default now. */
  now?: number;
}

/**
 * Groups `items` (a snapshot's `messages`, in order) into runs from one sender. A new
 * group starts at another sender, a new day or a pause longer than `gapMs`. A queued send
 * counts as sent now, by the signed-in user. A failed send, which shows where it was sent
 * (after the message its `afterSeq` names), counts as sent at the row before it, so it
 * keeps its place in that row's day; shown first, at the stored row after it.
 */
export function groupMessages(
  items: readonly MessageItem[],
  options: GroupOptions,
): MessageGroup[] {
  const gap = options.gapMs ?? DEFAULT_GROUP_GAP_MS;
  const now = options.now ?? Date.now();
  const dayOf = dayFormat(options.timeZone);
  const groups: MessageGroup[] = [];
  let current: { group: MessageGroup; rows: MessageItem[]; last: number } | null = null;
  let previous: number | null = null;
  for (const [index, item] of items.entries()) {
    const senderId = item.kind === "stored" ? item.message.senderId : options.userId;
    const at: number =
      item.kind === "stored"
        ? Date.parse(item.message.createdAt)
        : item.status === "failed"
          ? (previous ?? firstStoredAfter(items, index) ?? now)
          : now;
    previous = at;
    const day = dayOf(at);
    const joins =
      current !== null &&
      current.group.senderId === senderId &&
      current.group.day === day &&
      at - current.last <= gap;
    if (current !== null && joins) {
      current.rows.push(item);
      current.last = Math.max(current.last, at);
      continue;
    }
    const rows = [item];
    const group: MessageGroup = {
      key: item.key,
      senderId,
      mine: senderId !== null && senderId === options.userId,
      day,
      startsDay: groups.length === 0 || groups[groups.length - 1]?.day !== day,
      items: rows,
    };
    groups.push(group);
    current = { group, rows, last: at };
  }
  return groups;
}

/**
 * The time of the first stored row after `index`, or null: a failed send shown above every
 * stored row (sent after a message older than the list) takes that row's day, not today.
 */
function firstStoredAfter(items: readonly MessageItem[], index: number): number | null {
  for (const item of items.slice(index + 1))
    if (item.kind === "stored") return Date.parse(item.message.createdAt);
  return null;
}

/** A row's place in its group, as parts show it (`data-grouped`). */
export type GroupPosition = "single" | "first" | "middle" | "last";

/** Where the row at `index` of a group sits in it. */
export function groupPosition(group: MessageGroup, index: number): GroupPosition {
  const n = group.items.length;
  if (n === 1) return "single";
  if (index === 0) return "first";
  return index === n - 1 ? "last" : "middle";
}

/**
 * The key of the first message the "new messages" line goes above: the first stored
 * message after `readSeq` from someone else, or null. Take `readSeq` when the user opens
 * the conversation and keep it while they stay, so the line does not move as they read.
 */
export function newMessagesFrom(
  items: readonly MessageItem[],
  readSeq: number,
  userId: string | null,
): string | null {
  for (const item of items) {
    if (item.kind !== "stored") continue;
    const m = item.message;
    if (m.seq > readSeq && m.senderId !== userId && m.deletedAt === null) return item.key;
  }
  return null;
}

/**
 * Where each other member's "seen" mark goes: per row key, the members whose newest read
 * message in `items` is that row, in the order of `members`. A member who has not
 * accepted (their readSeq shows as 0), the signed-in user and a member who read nothing
 * shown are left out. Pass `atLatest` false while the list shows an older window (the
 * snapshot's `atLatest`): a member who read past it is left out too, as their newest read
 * message is not shown. Marks only ever sit on stored messages.
 */
export function readMarkers(
  items: readonly MessageItem[],
  members: readonly Member[],
  userId: string | null,
  atLatest = true,
): Map<string, string[]> {
  const stored: { key: string; seq: number }[] = [];
  for (const item of items)
    if (item.kind === "stored") stored.push({ key: item.key, seq: item.message.seq });
  const lastSeq = stored[stored.length - 1]?.seq ?? 0;
  const marks = new Map<string, string[]>();
  for (const member of members) {
    if (member.userId === userId || member.status !== "accepted" || member.readSeq <= 0) continue;
    if (!atLatest && member.readSeq > lastSeq) continue;
    const at = lastAtOrBelow(stored, member.readSeq);
    if (at === null) continue;
    const list = marks.get(at) ?? [];
    list.push(member.userId);
    marks.set(at, list);
  }
  return marks;
}

/** The key of the last row whose seq is at most `seq` (rows ascend by seq), or null. */
function lastAtOrBelow(rows: readonly { key: string; seq: number }[], seq: number): string | null {
  let low = 0;
  let high = rows.length - 1;
  let found: string | null = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const row = rows[mid];
    if (row === undefined) break;
    if (row.seq <= seq) {
      found = row.key;
      low = mid + 1;
    } else high = mid - 1;
  }
  return found;
}

// Built from the parts, not a locale's own pattern: en-CA's short date is not
// `YYYY-MM-DD` in every engine and ICU version.
function dayFormat(timeZone: string | undefined): (at: number) => string {
  const format = new Intl.DateTimeFormat("en-US-u-nu-latn", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (at) => {
    let year = "";
    let month = "";
    let day = "";
    for (const part of format.formatToParts(at)) {
      if (part.type === "year") year = part.value;
      else if (part.type === "month") month = part.value;
      else if (part.type === "day") day = part.value;
    }
    return `${year}-${month}-${day}`;
  };
}
