// The store port: where a ChatClient keeps the messages it delivered,
// where delivery continues and the writes the server has not answered yet. A device shows
// what it holds at once and, with a store that outlives the app, catches up after a
// restart from where it stopped and sends what the user wrote while offline. MemoryStore
// is the in-memory adapter; @pingspan/react-native adds one on SQLite.

import { newestFirst } from "./activity.js";
import type { Draft } from "./composer.js";
import type { InboxEntry } from "./inbox.js";
import { isNewerCopy, type Message } from "./types.js";
import type { UnreadCounts } from "./unread.js";
import type { QueuedWrite } from "./write-queue.js";

/** Where a conversation's delivery continues. */
export interface SyncPosition {
  /**
   * The highest seq delivered, or where delivery started when none was: the conversation's
   * last seq when it was opened, or 0 when it had no messages.
   */
  lastSeq: number;
  /** The change-feed version every change is held up to. */
  feedVersion: number;
}

/** The inbox a store holds, to show before the network answers. */
export interface StoredInbox {
  /** The entries held, as the server sent them, newest activity first. */
  entries: InboxEntry[];
  /** Every change up to this inbox_seq is in `entries`; null when none was saved. */
  inboxSeq: number | null;
  /** The history `inboxSeq` belongs to. */
  epoch: string | null;
  /**
   * Whether `entries` is the whole inbox as of `inboxSeq`: false once the store's bound
   * left an entry out, so the inbox reads the whole of it again rather than what changed.
   */
  complete: boolean;
}

/** What changed in the inbox since the store last saved it. */
export interface InboxChange {
  /** The whole inbox was read again: every entry not in `put` goes. */
  reset: boolean;
  /** Entries to add, or to replace the held entry of the same conversation. */
  put: InboxEntry[];
  /** Conversations whose entries go. */
  remove: string[];
  /** Every change up to this inbox_seq is in the inbox the change leaves, or null. */
  inboxSeq: number | null;
  epoch: string | null;
}

/**
 * Keeps one user's messages a client delivered, each conversation's position and the
 * write queue. The client writes in order per conversation and waits for each write before
 * the next; reads (`messages`, `position`, `writes`, `owner`) and `clear` may run while a
 * write is in flight. It never changes an object it saved or was given.
 */
export interface ChatStore {
  /** The latest `limit` messages held of a conversation, ascending by seq. */
  messages(conversationId: string, limit: number): Promise<Message[]>;
  /**
   * One message held of a conversation, or null when the store holds none with that id.
   * Read from the store only. A store without it makes `conversation.message()` go to the
   * network for any message the list does not show.
   */
  message?(conversationId: string, messageId: string): Promise<Message | null>;
  /**
   * Adds messages, or replaces those held with a newer copy: a newer
   * version, or the same version read later that quotes a newer version of its parent,
   * or quotes the same one and has signed links (`Attachment.expiresAt`) that
   * last longer. Never an older one.
   */
  saveMessages(messages: readonly Message[]): Promise<void>;
  /**
   * Replaces the messages held with these newer copies of them, as saveMessages compares
   * them, and adds none: a change of a message the store does not hold is not kept.
   */
  saveChanges(messages: readonly Message[]): Promise<void>;
  /** The conversation's position, or null when none was saved. */
  position(conversationId: string): Promise<SyncPosition | null>;
  savePosition(conversationId: string, position: SyncPosition): Promise<void>;
  /**
   * Deletes a conversation's messages and position, as when the server's history no longer
   * has what the store holds of it.
   */
  deleteConversation(conversationId: string): Promise<void>;
  /** The user whose messages the store holds, or null before one was saved. */
  owner(): Promise<string | null>;
  saveOwner(userId: string): Promise<void>;
  /** Every queued write, in the order each was first saved. */
  writes(): Promise<QueuedWrite[]>;
  /** Adds a write at the end of the queue, or replaces the one with its id in place. */
  saveWrite(write: QueuedWrite): Promise<void>;
  deleteWrite(id: string): Promise<void>;
  /** Deletes everything, queued writes and the owner included, as at sign-out. */
  clear(): Promise<void>;
  /**
   * The inbox held, or null when none was saved. A store without it makes the inbox wait
   * for the network.
   */
  inbox?(): Promise<StoredInbox | null>;
  /**
   * Applies a change to the inbox held. The store keeps the entries with the newest
   * activity up to its bound, and the inbox it leaves `complete` only while it left none
   * out since the last `reset`.
   */
  saveInbox?(change: InboxChange): Promise<void>;
  /** The unread totals the server counted last, or null when none were saved. */
  unreadTotals?(): Promise<UnreadCounts | null>;
  saveUnreadTotals?(counts: UnreadCounts): Promise<void>;
  /**
   * The composer's unsent draft of a conversation, or null when none was saved. A store
   * without it keeps no drafts: they last as long as the client. `clear` deletes them, so
   * the next user never sees one; `deleteConversation` keeps them.
   */
  draft?(conversationId: string): Promise<Draft | null>;
  /** Saves a conversation's draft, or deletes it for null. */
  saveDraft?(conversationId: string, draft: Draft | null): Promise<void>;
  /**
   * The install's id, kept across sign-outs, for a store that outlives the app. A client
   * given no `deviceId` names this one to the socket and to `registerDevice`.
   */
  deviceId?(): Promise<string>;
}

/** One deferred store per promise, so clients given the same promise share one store. */
const deferred = new WeakMap<Promise<ChatStore>, ChatStore>();
/** The deferred store of each store a promise opened, for a client given that store itself. */
const deferredOf = new WeakMap<ChatStore, ChatStore>();
/** The promise each deferred store waits for. */
const openingOf = new WeakMap<ChatStore, Promise<ChatStore>>();

/**
 * @internal The store `store` stands for: itself, or for a deferred store the one its
 * promise opens (itself again when the promise rejects). One store has one holder, however
 * each client was given it.
 */
export function underlyingStore(store: ChatStore): ChatStore | Promise<ChatStore> {
  const opening = openingOf.get(store);
  return opening === undefined ? store : opening.catch(() => store);
}

/**
 * @internal The store a client uses for `store`: the deferred one of a promise, and for a
 * store a promise already opened, that promise's deferred store, so a client given the
 * promise and one given what it opened take the store over from each other.
 */
export function storeFor(store: ChatStore | Promise<ChatStore>): ChatStore {
  if ("then" in store) return deferredStore(store);
  return deferredOf.get(store) ?? store;
}

/**
 * A store that waits for `opening` before each call, so a client can be created
 * before its store opens, as during a first render. A rejected `opening` rejects every
 * call, which the client reports as `store.error`.
 */
function deferredStore(opening: Promise<ChatStore>): ChatStore {
  const known = deferred.get(opening);
  if (known !== undefined) return known;
  // The calls report a failure; the promise itself must not be an unhandled rejection.
  opening.then(
    (opened) => {
      if (!deferredOf.has(opened)) deferredOf.set(opened, wrapper);
    },
    () => undefined,
  );
  const call =
    <K extends keyof ChatStore>(k: K) =>
    async (...args: unknown[]) => {
      const store = await opening;
      const fn = store[k] as ((...a: unknown[]) => Promise<unknown>) | undefined;
      if (fn === undefined) return undefined;
      return fn.apply(store, args);
    };
  const wrapper = {
    messages: call("messages"),
    message: call("message"),
    saveMessages: call("saveMessages"),
    saveChanges: call("saveChanges"),
    position: call("position"),
    savePosition: call("savePosition"),
    deleteConversation: call("deleteConversation"),
    owner: call("owner"),
    saveOwner: call("saveOwner"),
    writes: call("writes"),
    saveWrite: call("saveWrite"),
    deleteWrite: call("deleteWrite"),
    clear: call("clear"),
    deviceId: call("deviceId"),
    inbox: call("inbox"),
    saveInbox: call("saveInbox"),
    unreadTotals: call("unreadTotals"),
    saveUnreadTotals: call("saveUnreadTotals"),
    draft: call("draft"),
    saveDraft: call("saveDraft"),
  } as ChatStore;
  deferred.set(opening, wrapper);
  openingOf.set(wrapper, opening);
  return wrapper;
}

/** How many messages MemoryStore keeps per conversation unless told otherwise. */
const MEMORY_LIMIT = 500;
/** How many conversations MemoryStore keeps unless told otherwise. */
const MEMORY_CONVERSATIONS = 100;
/** How many inbox entries a store keeps unless told otherwise. */
const INBOX_ENTRIES = 1000;

/**
 * The in-memory store: what a client holds lasts as long as the client. It keeps the
 * latest `messagesPerConversation` messages (500 by default) of the `conversations` used
 * most recently (100 by default); the others go, messages and position. It keeps the
 * `inboxEntries` inbox entries with the newest activity (1,000 by default), apart from
 * that bound, and the unread totals: a client given the same store, as after the app's
 * UI started again, shows them before the network answers.
 */
export class MemoryStore implements ChatStore {
  readonly #limit: number;
  readonly #conversations: number;
  readonly #messages = new Map<string, Map<string, Message>>();
  readonly #positions = new Map<string, SyncPosition>();
  /** Conversation ids, least recently used first: a Map keeps insertion order. */
  readonly #used = new Map<string, true>();
  #owner: string | null = null;
  /** A Map keeps insertion order, and set() on a key it has keeps its place. */
  readonly #writes = new Map<string, QueuedWrite>();
  readonly #inboxBound: number;
  readonly #inbox = new Map<string, InboxEntry>();
  #inboxPlace: Omit<StoredInbox, "entries"> | null = null;
  #unread: UnreadCounts | null = null;
  readonly #drafts = new Map<string, Draft>();

  constructor(
    opts: { messagesPerConversation?: number; conversations?: number; inboxEntries?: number } = {},
  ) {
    this.#limit = opts.messagesPerConversation ?? MEMORY_LIMIT;
    this.#conversations = opts.conversations ?? MEMORY_CONVERSATIONS;
    this.#inboxBound = opts.inboxEntries ?? INBOX_ENTRIES;
  }

  async messages(conversationId: string, limit: number): Promise<Message[]> {
    if (this.#used.has(conversationId)) this.#use(conversationId);
    const held = [...(this.#messages.get(conversationId)?.values() ?? [])];
    // slice(-0) would return every message, so a limit of 0 or less returns none.
    return limit > 0 ? held.sort((a, b) => a.seq - b.seq).slice(-limit) : [];
  }

  async message(conversationId: string, messageId: string): Promise<Message | null> {
    return this.#messages.get(conversationId)?.get(messageId) ?? null;
  }

  async saveMessages(messages: readonly Message[]): Promise<void> {
    const touched = new Set<string>();
    for (const m of messages) {
      let held = this.#messages.get(m.conversationId);
      if (!held) {
        held = new Map();
        this.#messages.set(m.conversationId, held);
      }
      const old = held.get(m.id);
      if (!old || isNewerCopy(m, old)) held.set(m.id, m);
      touched.add(m.conversationId);
    }
    for (const id of touched) {
      this.#trim(id);
      this.#use(id);
    }
  }

  async saveChanges(messages: readonly Message[]): Promise<void> {
    for (const m of messages) {
      const held = this.#messages.get(m.conversationId);
      const old = held?.get(m.id);
      if (held && old && isNewerCopy(m, old)) held.set(m.id, m);
    }
  }

  async position(conversationId: string): Promise<SyncPosition | null> {
    const held = this.#positions.get(conversationId);
    return held ? { ...held } : null;
  }

  async savePosition(conversationId: string, position: SyncPosition): Promise<void> {
    this.#positions.set(conversationId, { ...position });
    this.#use(conversationId);
  }

  async deleteConversation(conversationId: string): Promise<void> {
    this.#messages.delete(conversationId);
    this.#positions.delete(conversationId);
    this.#used.delete(conversationId);
  }

  async owner(): Promise<string | null> {
    return this.#owner;
  }

  async saveOwner(userId: string): Promise<void> {
    this.#owner = userId;
  }

  async writes(): Promise<QueuedWrite[]> {
    return [...this.#writes.values()];
  }

  async saveWrite(write: QueuedWrite): Promise<void> {
    this.#writes.set(write.id, write);
  }

  async deleteWrite(id: string): Promise<void> {
    this.#writes.delete(id);
  }

  async clear(): Promise<void> {
    this.#messages.clear();
    this.#positions.clear();
    this.#writes.clear();
    this.#used.clear();
    this.#owner = null;
    this.#inbox.clear();
    this.#inboxPlace = null;
    this.#unread = null;
    this.#drafts.clear();
  }

  async draft(conversationId: string): Promise<Draft | null> {
    return this.#drafts.get(conversationId) ?? null;
  }

  async saveDraft(conversationId: string, draft: Draft | null): Promise<void> {
    if (draft === null) this.#drafts.delete(conversationId);
    else this.#drafts.set(conversationId, draft);
  }

  async inbox(): Promise<StoredInbox | null> {
    if (this.#inboxPlace === null) return null;
    return { ...this.#inboxPlace, entries: newestFirst([...this.#inbox.values()]) };
  }

  async saveInbox(change: InboxChange): Promise<void> {
    const complete = change.reset || (this.#inboxPlace?.complete ?? false);
    if (change.reset) this.#inbox.clear();
    for (const id of change.remove) this.#inbox.delete(id);
    for (const e of change.put) this.#inbox.set(e.conversation.id, e);
    const dropped = newestFirst([...this.#inbox.values()]).slice(this.#inboxBound);
    for (const e of dropped) this.#inbox.delete(e.conversation.id);
    this.#inboxPlace = {
      inboxSeq: change.inboxSeq,
      epoch: change.epoch,
      complete: complete && dropped.length === 0,
    };
  }

  async unreadTotals(): Promise<UnreadCounts | null> {
    return this.#unread && { ...this.#unread };
  }

  async saveUnreadTotals(counts: UnreadCounts): Promise<void> {
    this.#unread = { ...counts };
  }

  /**
   * Marks a conversation used now, and lets the least recently used past the bound go,
   * except one with queued writes (a refusal must still undo what the app showed of it)
   * and this one, which the caller just saved.
   */
  #use(conversationId: string) {
    this.#used.delete(conversationId);
    this.#used.set(conversationId, true);
    const queued = new Set([...this.#writes.values()].map((w) => w.conversationId));
    for (const id of this.#used.keys()) {
      if (this.#used.size <= this.#conversations) return;
      if (queued.has(id) || id === conversationId) continue;
      this.#messages.delete(id);
      this.#positions.delete(id);
      this.#used.delete(id);
    }
  }

  /** Drops the oldest messages of a conversation past the limit. */
  #trim(conversationId: string) {
    const held = this.#messages.get(conversationId);
    if (!held || held.size <= this.#limit) return;
    const oldest = [...held.values()].sort((a, b) => a.seq - b.seq);
    for (const m of oldest.slice(0, held.size - this.#limit)) held.delete(m.id);
  }
}
