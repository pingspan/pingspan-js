// The hooks that read: each subscribes to state the SDK keeps and adds none of
// its own, so every component on one conversation shares one copy.

import {
  type AgentStatus,
  type ChatClient,
  type ConversationHandle,
  type ConversationSnapshot,
  firstLink,
  type InboxSnapshot,
  type JumpTarget,
  type LinkPreviewLookup,
  type MessageItem,
  type OlderStatus,
  type ReadableState,
  type UnreadSnapshot,
  type UserPresence,
} from "@pingspan/sdk";
import { use, useCallback, useEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { useChatClient, useClientOrNull } from "./context.js";
import { identity, useSelected } from "./select.js";

/** A state that stays as it is, for the hooks while the provider has no user. */
function idle<S>(snapshot: S): ReadableState<S> {
  return { get: () => snapshot, subscribe: () => () => {} };
}

const NO_USER_INBOX = idle<InboxSnapshot>({
  status: "idle",
  error: null,
  entries: [],
  requests: [],
});
const NO_USER_UNREAD = idle<UnreadSnapshot>({ status: "idle", error: null, counts: null });
const NO_USER_CONVERSATION = idle<ConversationSnapshot>({
  status: "idle",
  error: null,
  conversation: null,
  deleted: false,
  messages: [],
  hasOlder: false,
  older: "idle",
  olderError: null,
  atLatest: true,
  hasNewer: false,
  newer: "idle",
  newerError: null,
  target: null,
  typing: [],
  agents: [],
});

/** Picks the part of a snapshot a component renders, so other changes skip it. */
export interface SelectOptions<S, T> {
  select?: (snapshot: S) => T;
}

/**
 * Where the client's connection stands: `connecting`, `connected` or `offline`; `offline`
 * while the provider has no user.
 */
export function useConnection(): ChatClient["state"] {
  const client = useClientOrNull();
  const subscribe = useCallback(
    (onChange: () => void) => client?.on("connection.changed", onChange) ?? (() => {}),
    [client],
  );
  const read = () => client?.state ?? "offline";
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * The inbox, newest activity first, kept current: `{ status, error, entries }`. The first
 * component that shows it starts the sync. Pass `select` to render only for a part. While
 * the provider has no user it is `idle` and empty.
 */
export function useInbox(): InboxSnapshot;
export function useInbox<T>(opts: SelectOptions<InboxSnapshot, T>): T;
export function useInbox<T>(opts: SelectOptions<InboxSnapshot, T> = {}): T | InboxSnapshot {
  const client = useClientOrNull();
  const inbox = client?.inbox;
  const start = useCallback(() => {
    if (client !== null && !client.signedOut) void client.inbox.start();
  }, [client]);
  return useSelected<InboxSnapshot, T | InboxSnapshot>(
    inbox?.state ?? NO_USER_INBOX,
    opts.select ?? identity,
    start,
  );
}

type FulfilledThenable = Promise<void> & { status?: "fulfilled"; value?: undefined };

const trackedShown = new WeakSet<Promise<void>>();

/**
 * Stamps React's `FulfilledThenable` fields on an SDK `shown()` promise so `use()` unwraps
 * already-settled promises synchronously without suspending, while keeping React internals
 * out of `@pingspan/sdk`.
 */
function trackShown(p: Promise<void>, settled: boolean): Promise<void> {
  const thenable: FulfilledThenable = p;
  if (settled) {
    thenable.status = "fulfilled";
    thenable.value = undefined;
  } else if (!trackedShown.has(p)) {
    trackedShown.add(p);
    void p.then(() => {
      thenable.status = "fulfilled";
      thenable.value = undefined;
    });
  }
  return p;
}

/**
 * The inbox like `useInbox`, but the component suspends until the first sync is done, or
 * the inbox a store held shows, and throws the first sync's error to the nearest error
 * boundary when nothing shows, so `status` is always `ready` (for a `client` the app
 * signed out itself, it starts no sync and shows what is held). To try again, reset the
 * boundary after `client.inbox.start()`: the sync restarts and the component suspends
 * again. Over what a store held, a failed first sync leaves `error` beside `ready`, and
 * `client.inbox.start()` syncs again. While the provider has no user (`userId={null}`, or after
 * `useSignOut()`), the component suspends until one arrives.
 */
export function useSuspenseInbox(): InboxSnapshot;
export function useSuspenseInbox<T>(opts: SelectOptions<InboxSnapshot, T>): T;
export function useSuspenseInbox<T>(opts: SelectOptions<InboxSnapshot, T> = {}): T | InboxSnapshot {
  const client = useChatClient();
  const inbox = client.inbox;
  // After sign-out there is no user to read for, as in useInbox.
  if (!client.signedOut) {
    const shown = inbox.shown();
    const status = inbox.state.get().status;
    use(trackShown(shown, status === "ready" || status === "error"));
  }
  const snapshot = inbox.state.get();
  if (snapshot.status === "error") throw snapshot.error;
  return useSelected<InboxSnapshot, T | InboxSnapshot>(inbox.state, opts.select ?? identity);
}

/**
 * The user's unread totals as the server counts them, for a tab or app badge:
 * `{ status, error, counts }` with `counts` `{ messages, conversations, mentions }` (null
 * before the first read). `conversations` counts a conversation marked unread even with
 * nothing to read, as a push badge set to conversations does. The first component that
 * shows it starts the reads; the inbox need not be synced. Pass `select` to render only
 * for a part, such as `(s) => s.counts?.conversations ?? 0`. `idle` while the provider
 * has no user.
 */
export function useUnreadCounts(): UnreadSnapshot;
export function useUnreadCounts<T>(opts: SelectOptions<UnreadSnapshot, T>): T;
export function useUnreadCounts<T>(
  opts: SelectOptions<UnreadSnapshot, T> = {},
): T | UnreadSnapshot {
  const client = useClientOrNull();
  const start = useCallback(() => {
    if (client !== null && !client.signedOut) void client.inbox.unread.start();
  }, [client]);
  return useSelected<UnreadSnapshot, T | UnreadSnapshot>(
    client?.inbox.unread.state ?? NO_USER_UNREAD,
    opts.select ?? identity,
    start,
  );
}

/**
 * The unread count of one conversation, or of the whole inbox without an id, from the
 * inbox. For a badge of the whole inbox, `useUnreadCounts` counts every conversation,
 * not only the ones the inbox loaded. Message requests waiting for the user stay out of the total, as they stay out of
 * the badge; `useInbox({ select: (s) => s.requests })` lists them. Renders only when the
 * number changes.
 */
export function useUnreadCount(conversationId?: string): number {
  const select = useCallback(
    (s: InboxSnapshot) => {
      let total = 0;
      for (const e of conversationId === undefined ? s.entries : [...s.entries, ...s.requests]) {
        if (conversationId !== undefined && e.conversation.id !== conversationId) continue;
        for (const m of e.conversation.members) total += m.unreadCount ?? 0;
      }
      return total;
    },
    [conversationId],
  );
  return useInbox({ select });
}

/**
 * Holds a use of the handle while the component is mounted, so the client frees it once
 * no component shows the conversation (`ConversationHandle.retain()`). It holds the very
 * handle the render read: one freed meanwhile comes back, as when Strict Mode mounts the
 * component a second time.
 */
function useHeld(handle: ConversationHandle | null) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const end = handle?.retain();
    // Freed before this commit, and the client gave out a newer handle meanwhile: this one
    // stays freed and hears nothing, so the component renders again with the newer one.
    if (handle && handle.client.conversation(handle.id) !== handle) rerender();
    return end;
  }, [handle]);
}

/**
 * A conversation as one snapshot: `{ status, error, conversation, deleted, messages,
 * hasOlder, older, olderError, typing }`, kept current. The first component that shows it
 * reads it. Pass `select` to render only for a part. `idle` and empty while the provider
 * has no user.
 */
export function useConversation(conversationId: string): ConversationSnapshot;
export function useConversation<T>(
  conversationId: string,
  opts: SelectOptions<ConversationSnapshot, T>,
): T;
export function useConversation<T>(
  conversationId: string,
  opts: SelectOptions<ConversationSnapshot, T> = {},
): T | ConversationSnapshot {
  const client = useClientOrNull();
  const handle = client?.conversation(conversationId) ?? null;
  useHeld(handle);
  const state = handle?.state ?? NO_USER_CONVERSATION;
  const start = useCallback(() => {
    if (client !== null && !client.signedOut)
      void client.conversation(conversationId).state.start();
  }, [client, conversationId]);
  return useSelected<ConversationSnapshot, T | ConversationSnapshot>(
    state,
    opts.select ?? identity,
    start,
  );
}

/**
 * A conversation like `useConversation`, but the component suspends until its first read
 * shows something and throws a failed first read to the nearest error boundary; for a
 * `client` the app signed out itself, it starts no read and shows what is held. To try
 * again, reset the boundary after calling `client.conversation(id).state.start()` via
 * `useChatClient()`: the read restarts and the component suspends again. While the
 * provider has no user (`userId={null}`, or after `useSignOut()`), the component suspends
 * until one arrives.
 */
export function useSuspenseConversation(conversationId: string): ConversationSnapshot;
export function useSuspenseConversation<T>(
  conversationId: string,
  opts: SelectOptions<ConversationSnapshot, T>,
): T;
export function useSuspenseConversation<T>(
  conversationId: string,
  opts: SelectOptions<ConversationSnapshot, T> = {},
): T | ConversationSnapshot {
  const client = useChatClient();
  const handle = client.conversation(conversationId);
  useHeld(handle);
  const state = handle.state;
  // After sign-out there is no user to read for, as in useConversation: a handle opened
  // since then would otherwise fetch the signed-out user's messages again.
  if (!client.signedOut) {
    const shown = state.shown();
    const status = state.get().status;
    use(trackShown(shown, status === "ready" || status === "error"));
  }
  const snapshot = state.get();
  if (snapshot.status === "error") throw snapshot.error;
  return useSelected<ConversationSnapshot, T | ConversationSnapshot>(
    state,
    opts.select ?? identity,
  );
}

/** The message list of a conversation, with what scrolling and jumping need. */
export interface MessagesResult {
  status: ConversationSnapshot["status"];
  error: unknown;
  /**
   * Stored messages ascending by seq, then the sends still queued (at the newest messages
   * only). Key rows by `key`.
   */
  messages: readonly MessageItem[];
  hasOlder: boolean;
  older: OlderStatus;
  olderError: unknown;
  /**
   * The list shows the newest messages. False after jumpTo() moved it to an older window,
   * until loadNewer() reaches the newest messages or jumpToLatest() goes back.
   */
  atLatest: boolean;
  hasNewer: boolean;
  newer: OlderStatus;
  newerError: unknown;
  /**
   * The message jumpTo() went to: scroll to the row with this `key` and highlight it,
   * then call clearTarget().
   */
  target: JumpTarget | null;
  /** Loads the page before the oldest message; does nothing while one loads. */
  loadOlder(): Promise<void>;
  /**
   * Loads the page after the newest message shown, while the list is away from the newest
   * messages; does nothing while one loads or at the newest messages.
   */
  loadNewer(): Promise<void>;
  /**
   * Moves the list to a message, by its id or its seq, and sets `target` to it: no request
   * when the list holds it, else one that reads the window around it. Rejects when that
   * read fails, such as `not_found` for a message you cannot see, and the list stays.
   */
  jumpTo(message: string | number): Promise<void>;
  /** Moves the list back to the newest messages. A send while away does it too. */
  jumpToLatest(): void;
  /** Clears `target` once the UI scrolled to it. */
  clearTarget(): void;
  /**
   * Reads the conversation again after a failed read (`error` set), as TanStack Query's
   * `refetch`. For the suspense hooks, call `client.conversation(id).state.start()` via
   * `useChatClient()` from an error boundary's reset instead.
   */
  retry(): Promise<void>;
}

const messagesOf = (s: ConversationSnapshot) => ({
  status: s.status,
  error: s.error,
  messages: s.messages,
  hasOlder: s.hasOlder,
  older: s.older,
  olderError: s.olderError,
  atLatest: s.atLatest,
  hasNewer: s.hasNewer,
  newer: s.newer,
  newerError: s.newerError,
  target: s.target,
});

/** A conversation's messages: renders when they change, not for typing or the conversation. */
export function useMessages(conversationId: string): MessagesResult {
  const parts = useConversation(conversationId, { select: messagesOf });
  const reads = useReads(conversationId);
  return useMemo(() => ({ ...parts, ...reads }), [parts, reads]);
}

/** `useMessages`, suspending until the first read shows something. */
export function useSuspenseMessages(conversationId: string): MessagesResult {
  const parts = useSuspenseConversation(conversationId, { select: messagesOf });
  const reads = useReads(conversationId);
  return useMemo(() => ({ ...parts, ...reads }), [parts, reads]);
}

type Reads = Pick<
  MessagesResult,
  "loadOlder" | "loadNewer" | "jumpTo" | "jumpToLatest" | "clearTarget" | "retry"
>;

const NO_USER_READS: Reads = {
  loadOlder: async () => {},
  loadNewer: async () => {},
  jumpTo: async () => {},
  jumpToLatest: () => {},
  clearTarget: () => {},
  retry: async () => {},
};

function useReads(conversationId: string): Reads {
  const client = useClientOrNull();
  return useMemo(() => {
    if (client === null) return NO_USER_READS;
    const state = () => client.conversation(conversationId).state;
    return {
      loadOlder: () => state().loadOlder(),
      loadNewer: () => state().loadNewer(),
      jumpTo: (message) => state().jumpTo(message),
      jumpToLatest: () => state().jumpToLatest(),
      clearTarget: () => state().clearTarget(),
      retry: () => state().start(),
    };
  }, [client, conversationId]);
}

const typingOf = (s: ConversationSnapshot) => s.typing;

/** The other members typing in a conversation now; renders only when that changes. */
export function useTyping(conversationId: string): readonly string[] {
  return useConversation(conversationId, { select: typingOf });
}

const newestAgentOf = (s: ConversationSnapshot) => s.agents.at(-1) ?? null;

/**
 * What the agent of the newest AI reply streaming in a conversation is doing:
 * thinking, using a tool (with its label, such as "Searching flights"), writing, or hit an
 * error; null when no reply streams or its agent said nothing yet. Renders only when that
 * changes. The reply's text so far shows in its message, from `useMessages`.
 */
export function useAgentStatus(conversationId: string): AgentStatus | null {
  return useConversation(conversationId, { select: newestAgentOf });
}

/**
 * A user's presence while the component is mounted, or undefined before the server
 * answered, for a user who shares no active conversation with you, and when presence is
 * off, and while the provider has no user.
 */
export function usePresence(userId: string): UserPresence | undefined {
  const presence = useClientOrNull()?.presence;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (presence === undefined) return () => {};
      const offChanged = presence.on("changed", (p) => {
        if (p.userId === userId) onChange();
      });
      const offCleared = presence.on("cleared", (id) => {
        if (id === userId) onChange();
      });
      // Presence switched off clears every user's presence and says so only with `switched`.
      const offSwitched = presence.on("switched", onChange);
      const unfollow = presence.follow([userId]);
      return () => {
        unfollow();
        offChanged();
        offCleared();
        offSwitched();
      };
    },
    [presence, userId],
  );
  const read = () => presence?.get(userId);
  return useSyncExternalStore(subscribe, read, read);
}

/** The link a composer previews, and where its lookup stands. */
export interface LinkPreviewResult {
  /** The first https link of the text, the one the send previews; null when it has none. */
  url: string | null;
  /**
   * Undefined while there is no link or no user; `waiting` until the user paused.
   */
  lookup: LinkPreviewLookup | undefined;
}

/** A link's lookup before its follow starts, one object so a render reads it unchanged. */
const NOT_FOLLOWED_YET: LinkPreviewLookup = { status: "waiting" };

/**
 * The preview of the first https link of a composer's `text`, looked up once the user
 * paused on it. Show `lookup.preview` when `ready`; when the user dismisses it, send with
 * `skipLinkPreview` so the message gets none either.
 */
export function useLinkPreview(text: string | null | undefined): LinkPreviewResult {
  const previews = useClientOrNull()?.linkPreviews;
  const url = firstLink(text);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (previews === undefined) return () => {};
      const off = previews.state.subscribe(onChange);
      const unfollow = url === null ? undefined : previews.follow(url);
      return () => {
        unfollow?.();
        off();
      };
    },
    [previews, url],
  );
  // The first render of a new link comes before its follow: it is waiting all the same.
  const read = () =>
    url === null || previews === undefined
      ? undefined
      : (previews.state.get().get(url) ?? NOT_FOLLOWED_YET);
  const lookup = useSyncExternalStore(subscribe, read, read);
  return { url, lookup };
}
