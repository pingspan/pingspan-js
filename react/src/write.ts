// The hooks that write: each returns a function that stays the same across renders. A
// write goes through the SDK's write queue, so it works offline and survives a restart;
// its progress shows on the message itself (`status`), not on the hook.

import {
  ChatError,
  type ConversationHandle,
  type Message,
  type MessageRef,
  type OpenedAttachment,
} from "@pingspan/sdk";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useClientOrNull, usePingSpanContext } from "./context.js";

const noUser = async (): Promise<never> => {
  throw new ChatError("No user is signed in: the provider has userId={null}.", "signed_out", 0);
};

/**
 * What the write hooks call while the provider has no user: every write rejects with
 * `signed_out`, as after a sign-out, and typing signals do nothing.
 */
type WriteHandle = Pick<
  ConversationHandle,
  | "send"
  | "edit"
  | "delete"
  | "react"
  | "unreact"
  | "removeLinkPreview"
  | "openAttachment"
  | "closeAttachment"
  | "markRead"
  | "markUnread"
  | "retry"
  | "discard"
  | "accept"
  | "decline"
  | "typing"
  | "stopTyping"
>;

const NO_USER_HANDLE: WriteHandle = {
  send: noUser,
  edit: noUser,
  delete: noUser,
  react: noUser,
  unreact: noUser,
  removeLinkPreview: noUser,
  openAttachment: noUser,
  closeAttachment: noUser,
  markRead: noUser,
  markUnread: noUser,
  retry: noUser,
  discard: noUser,
  accept: noUser,
  decline: noUser,
  typing: () => {},
  stopTyping: () => {},
};

/**
 * The conversation's handle, looked up at call time so the function never goes stale; one
 * that rejects every write while the provider has no user.
 */
function useHandle(conversationId: string): () => WriteHandle {
  const client = useClientOrNull();
  // Only writes a ref: the provider's client changes with its user, and a write function
  // keeps its identity, so it reads the client it calls at call time. One kept
  // from before a user switch then writes as the current user, never the replaced client.
  const latest = useRef(client);
  useLayoutEffect(() => {
    latest.current = client;
  }, [client]);
  return useCallback(() => {
    const current = latest.current;
    return current === null ? NO_USER_HANDLE : current.conversation(conversationId);
  }, [conversationId]);
}

type Send = ConversationHandle["send"];

/**
 * Sends a message: `send({ text })`. It shows at once in `useMessages` as a queued row,
 * which keeps its key once stored. Resolves with the stored message.
 */
export function useSendMessage(conversationId: string): Send {
  const handle = useHandle(conversationId);
  return useCallback<Send>((m) => handle().send(m), [handle]);
}

type Edit = ConversationHandle["edit"];

/** Edits a message by its id, or a queued send by `{ clientMessageId }`. */
export function useEditMessage(conversationId: string): Edit {
  const handle = useHandle(conversationId);
  return useCallback<Edit>((message, edit) => handle().edit(message, edit), [handle]);
}

/** Deletes a message for everyone, or drops a queued send by `{ clientMessageId }`. */
export function useDeleteMessage(
  conversationId: string,
): (message: MessageRef) => Promise<Message | null> {
  const handle = useHandle(conversationId);
  return useCallback(
    (message: MessageRef) =>
      typeof message === "string" ? handle().delete(message) : handle().delete(message),
    [handle],
  );
}

type Reaction = ConversationHandle["react"];

/** Adds the user's reaction, a short name your app defines, to a message. */
export function useAddReaction(conversationId: string): Reaction {
  const handle = useHandle(conversationId);
  return useCallback<Reaction>((message, kind) => handle().react(message, kind), [handle]);
}

/** Removes the user's reaction from a message. */
export function useRemoveReaction(conversationId: string): Reaction {
  const handle = useHandle(conversationId);
  return useCallback<Reaction>((message, kind) => handle().unreact(message, kind), [handle]);
}

/**
 * Removes the link preview of one of the user's own messages, for every member.
 * Unlike the other writes it is not queued: it needs a connection, and rejects without one.
 */
export function useRemoveLinkPreview(
  conversationId: string,
): (messageId: string) => Promise<Message> {
  const handle = useHandle(conversationId);
  return useCallback((messageId: string) => handle().removeLinkPreview(messageId), [handle]);
}

/**
 * Opens a file whose `view` withholds its links: `open(messageId, attachmentId)`
 * resolves with its links for one window, until `windowEndsAt`; show the file until then
 * and hide it after. A call while the links are valid opens nothing and resolves with the
 * same links, so retrying costs no open; one after them opens the next window while
 * `opensLeft` allows, and rejects with `view_closed` once none is left or the file closed.
 * Not queued: it needs a connection, and rejects without one.
 */
export function useOpenAttachment(
  conversationId: string,
): (messageId: string, attachmentId: string) => Promise<OpenedAttachment> {
  const handle = useHandle(conversationId);
  return useCallback(
    (messageId: string, attachmentId: string) => handle().openAttachment(messageId, attachmentId),
    [handle],
  );
}

type CloseAttachment = ConversationHandle["closeAttachment"];

/**
 * Ends the user's window on a file with a view policy before its time, such as
 * when the video they opened finished: `close(messageId, attachmentId)` resolves with the
 * message after it. From then on an open gives that window's links no more; it opens the
 * next window while opens are left, and rejects with `view_closed` after. Links already
 * given keep working until they expire, so stop showing the file too. Not queued: it
 * needs a connection, and rejects without one. Pass `{ idempotencyKey }` to retry a close
 * whose answer was lost (`outcome_unknown` names the key) without closing a newer window.
 */
export function useCloseAttachment(conversationId: string): CloseAttachment {
  const handle = useHandle(conversationId);
  return useCallback<CloseAttachment>(
    (messageId, attachmentId, opts) => handle().closeAttachment(messageId, attachmentId, opts),
    [handle],
  );
}

type MarkRead = ConversationHandle["markRead"];

/**
 * Moves the user's read receipt, to the latest message shown unless a seq is given. Queued
 * while offline, and shown at once by `useInbox`, `useUnreadCount` and `useUnreadCounts`.
 */
export function useMarkRead(conversationId: string): MarkRead {
  const handle = useHandle(conversationId);
  return useCallback<MarkRead>((seq) => handle().markRead(seq), [handle]);
}

type MarkUnread = ConversationHandle["markUnread"];

/**
 * Marks the conversation unread for the user alone, from a seq or the latest message; the
 * next read that reaches the mark clears it. Queued in order with reads, and shown at once
 * like them.
 */
export function useMarkUnread(conversationId: string): MarkUnread {
  const handle = useHandle(conversationId);
  return useCallback<MarkUnread>((seq) => handle().markUnread(seq), [handle]);
}

/** `start` on each keystroke, `stop` on send or when the field is cleared. */
export interface TypingSignal {
  start(): void;
  stop(): void;
}

/**
 * Tells the other members the user is typing: call `start` on each keystroke and `stop` on
 * send or when the field is cleared. The client paces what it sends.
 */
export function useTypingSignal(conversationId: string): TypingSignal {
  const handle = useHandle(conversationId);
  return useMemo(
    () => ({ start: () => handle().typing(), stop: () => handle().stopTyping() }),
    [handle],
  );
}

/** Queues a failed write again by its id (a send's `clientMessageId`). */
export function useRetryWrite(conversationId: string): (writeId: string) => Promise<boolean> {
  const handle = useHandle(conversationId);
  return useCallback((writeId: string) => handle().retry(writeId), [handle]);
}

/** Drops a queued or failed write by its id; a dropped send leaves the list. */
export function useDiscardWrite(conversationId: string): (writeId: string) => Promise<boolean> {
  const handle = useHandle(conversationId);
  return useCallback((writeId: string) => handle().discard(writeId), [handle]);
}

type Answer = ConversationHandle["accept"];

/**
 * Accepts the message request waiting for the user (`useInbox().requests`): it moves to
 * the inbox. Queued like a send and shown in the inbox at once, offline too; a refusal
 * shows the request again and rejects.
 */
export function useAcceptRequest(conversationId: string): Answer {
  const handle = useHandle(conversationId);
  return useCallback(() => handle().accept(), [handle]);
}

/**
 * Declines the message request waiting for the user, without telling the sender: it
 * leaves `useInbox().requests`. Queued and shown at once, as `useAcceptRequest`.
 */
export function useDeclineRequest(conversationId: string): Answer {
  const handle = useHandle(conversationId);
  return useCallback(() => handle().decline(), [handle]);
}

/**
 * Signs the user out: signs out and stops the provider's plugins (the push device is
 * removed first), then deletes what the client held, even when a plugin's sign-out failed.
 * The provider then has no user, its hooks idle and the children mounted, until `userId`
 * changes; set it to null, so the same user signing in again gets a new client. When a
 * plugin's sign-out failed, offline for the push device's removal, it rejects with that
 * error, and calling it again (also after the provider lost its user) signs those plugins
 * out again. Otherwise it does nothing while the provider has no user.
 */
export function useSignOut(): () => Promise<void> {
  return usePingSpanContext().signOut;
}
