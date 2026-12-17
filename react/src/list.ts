// What a message list draws around the messages: sender groups and day
// markers, the "new messages" line and each member's "seen" mark. The SDK works them out
// (message-list.ts); these hooks feed it the snapshot and the signed-in user.

import {
  type ConversationSnapshot,
  type GroupOptions,
  groupMessages,
  type MessageGroup,
  type MessageItem,
  newMessagesFrom,
  readMarkers,
} from "@pingspan/sdk";
import { useCallback, useMemo, useState } from "react";
import { useClientOrNull } from "./context.js";
import { useConversation } from "./read.js";

/** How to group: the longest pause inside a group and the zone days are counted in. */
export type MessageGroupOptions = Pick<GroupOptions, "gapMs" | "timeZone">;

/**
 * `messages` (from `useMessages`) in runs from one sender, each with its day and whether
 * it starts one, for day markers and grouped bubbles. The signed-in user's messages,
 * queued sends included, have `mine` set.
 */
export function useMessageGroups(
  messages: readonly MessageItem[],
  options: MessageGroupOptions = {},
): MessageGroup[] {
  const userId = useClientOrNull()?.userId ?? null;
  const { gapMs, timeZone } = options;
  return useMemo(
    () => groupMessages(messages, { userId, gapMs, timeZone }),
    [messages, userId, gapMs, timeZone],
  );
}

/** Where the "new messages" line goes, and a way to take it away. */
export interface NewMessagesLine {
  /** The key of the row the line goes above, or null for no line. */
  key: string | null;
  /** Takes the line away, such as when the user sends or scrolls to the newest message. */
  clear(): void;
}

/**
 * The "new messages" line of a conversation: above the first message from someone else
 * that the user had not read when the conversation first showed here. It stays put while
 * the user reads, until clear() or another conversation.
 */
export function useNewMessagesLine(conversationId: string): NewMessagesLine {
  const client = useClientOrNull();
  const userId = client?.userId ?? null;
  const snapshot = useConversation(conversationId);
  // The user's readSeq when the conversation was first known here, per conversation and
  // user: another user signed in to the same provider starts from their own. `taken` is
  // false while the conversation has not loaded, so a conversation opened again later
  // takes its readSeq afresh.
  const [held, setHeld] = useState<{
    id: string;
    userId: string | null;
    readSeq: number | null;
    taken: boolean;
  } | null>(null);
  const own = snapshot.conversation?.members.find((m) => m.userId === userId);
  const current = held?.id === conversationId && held.userId === userId ? held : null;
  let readSeq: number | null = current?.readSeq ?? null;
  // Keep it from this render on: React allows a state update during render for this.
  if (current?.taken !== true) {
    if (own !== undefined) {
      // A conversation the user marked unread (markUnread) is new from that mark on.
      readSeq =
        own.unreadFromSeq === null ? own.readSeq : Math.min(own.readSeq, own.unreadFromSeq - 1);
      setHeld({ id: conversationId, userId, readSeq, taken: true });
    } else if (current === null)
      setHeld({ id: conversationId, userId, readSeq: null, taken: false });
  }
  const key = useMemo(
    () => (readSeq === null ? null : newMessagesFrom(snapshot.messages, readSeq, userId)),
    [snapshot.messages, readSeq, userId],
  );
  const clear = useCallback(
    () => setHeld({ id: conversationId, userId, readSeq: null, taken: true }),
    [conversationId, userId],
  );
  return useMemo(() => ({ key, clear }), [key, clear]);
}

const pick = (s: ConversationSnapshot) => ({
  messages: s.messages,
  conversation: s.conversation,
  atLatest: s.atLatest,
});

/**
 * Where each other member's "seen" mark goes: per row key, the members whose newest read
 * message is that row. Draw their avatars under it.
 */
export function useReadMarkers(conversationId: string): ReadonlyMap<string, string[]> {
  const userId = useClientOrNull()?.userId ?? null;
  const { messages, conversation, atLatest } = useConversation(conversationId, { select: pick });
  return useMemo(
    () => readMarkers(messages, conversation?.members ?? [], userId, atLatest),
    [messages, conversation, userId, atLatest],
  );
}
