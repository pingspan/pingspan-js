// The signed-in user's unread totals, kept current for a badge: unread
// messages, unread conversations and unread mentions over the conversations the inbox
// shows and the user has not muted, as the server counts them (getMyUnreadCounts). They
// are read on start, after every reconnect, and once after a burst of inbox changes, so
// an app badges without loading every conversation. A store that outlives the app keeps
// the last totals the server counted, so a badge shows offline, with your own reads and
// unread marks counted over them until the server counts again.

import type { ChatClient } from "./client.js";
import type { components } from "./gen/openapi.js";
import { retryWhileConnected } from "./http.js";
import { type LoadStatus, type ReadableState, RepeatedRead, State } from "./state.js";

type S = components["schemas"];

/**
 * How long after an inbox change the totals are read again: a burst of changes, such as
 * a catch-up, makes one read.
 */
const REFRESH_DELAY_MS = 300;

/** A user's unread totals (UnreadCounts). */
export interface UnreadCounts {
  /** Unread messages, the sum of each conversation's own unreadCount. */
  messages: number;
  /** Conversations with unread messages or marked unread (`unreadFromSeq` set). */
  conversations: number;
  /** Unread mentions, the sum of each conversation's own mentionCount. */
  mentions: number;
}

/** The totals as a UI shows them (`inbox.unread.state`). */
export interface UnreadSnapshot {
  /** `idle` before start(), `loading` until the first read, then `ready`; `error` if it failed. */
  status: LoadStatus;
  /** Why the latest read failed, or null. */
  error: unknown;
  /** The totals, or null before the first read. */
  counts: UnreadCounts | null;
}

/** The totals alone, from a server answer or another copy that may hold more. */
export const toUnreadCounts = (c: UnreadCounts): UnreadCounts => ({
  messages: c.messages,
  conversations: c.conversations,
  mentions: c.mentions,
});

const NO_DELTA: UnreadCounts = { messages: 0, conversations: 0, mentions: 0 };

type UnreadClient = Pick<ChatClient, "rest" | "state" | "connection" | "waitOnConnection"> &
  Partial<Pick<ChatClient, "store" | "storeOwned" | "reportStoreError" | "signedOut">>;

/**
 * What your reads and unread marks still queued, or applied after the last read began,
 * change in its totals (inbox-marks.ts); given the number of reads begun before it.
 */
type MarksDelta = (through: number) => UnreadCounts;

export class UnreadTotals {
  readonly #client: UnreadClient;
  readonly #marksDelta: MarksDelta;
  #started = false;
  /** The totals of the last read, as the server counted them. */
  #read: UnreadCounts | null = null;
  /**
   * The number of reads begun before the one that gave #read; -1 for totals a store kept,
   * which count none of the marks applied since the app started.
   */
  #readAfter = 0;
  /** The totals the store held, read once before the first read. */
  #seeding: Promise<void> | null = null;
  #seeded = false;
  /** The store's latest save of the totals; each starts after the one before. */
  #saving: Promise<void> = Promise.resolve();
  #readsBegun = 0;
  /** The totals shown: the last read with your queued marks; the same object while equal. */
  #counts: UnreadCounts | null = null;
  #snapshot: UnreadSnapshot | null = null;
  /** The read, shared by concurrent calls, and its status. */
  readonly #load = new RepeatedRead(
    () => this.#readPass(),
    () => this.#state.changed(),
  );
  #timer: ReturnType<typeof setTimeout> | null = null;
  readonly #state = new State<UnreadSnapshot>(() => this.#snap());

  /** @internal Created by Inbox.unread. */
  constructor(client: UnreadClient, marksDelta: MarksDelta = () => NO_DELTA) {
    this.#client = client;
    this.#marksDelta = marksDelta;
  }

  /** @internal The number of reads begun, so a mark applied now counts from the next one. */
  get readsBegun(): number {
    return this.#readsBegun;
  }

  /** @internal The number of reads begun before the one that gave the totals held now. */
  get countedThrough(): number {
    return this.#readAfter;
  }

  /**
   * @internal A mark was applied: a read on its way may count it already, and the delta
   * would count it again, so one more read follows it.
   */
  markApplied() {
    if (this.#started && this.#load.running !== null) void this.refresh().catch(() => undefined);
  }

  /**
   * @internal The server answered a write with the totals after it, as a read of every
   * conversation does: they count as a read begun now, and a read begun before it, which
   * cannot hold the write, no longer replaces them.
   */
  answered(counts: UnreadCounts) {
    this.#read = toUnreadCounts(counts);
    this.#readAfter = this.#readsBegun++;
    this.#load.show();
    this.#save(this.#read);
    this.#state.changed();
    // A read on its way is dropped when it ends, yet the server may have counted a change
    // after the write in it, such as a new message: one more read follows it.
    if (this.#started && this.#load.running !== null) void this.refresh().catch(() => undefined);
  }

  /** @internal Your queued reads or unread marks changed: the totals show them. */
  marksChanged() {
    this.#state.changed();
  }

  /** The totals kept current for a UI. Call `start()` once to begin. */
  get state(): ReadableState<UnreadSnapshot> {
    return this.#state;
  }

  /**
   * The totals, or null before the first read. Your reads and unread marks of the
   * conversations the inbox holds count at once, before the server confirms them.
   */
  get counts(): UnreadCounts | null {
    if (this.#read === null) return null;
    const d = this.#marksDelta(this.#readAfter);
    const next = {
      messages: Math.max(this.#read.messages + d.messages, 0),
      conversations: Math.max(this.#read.conversations + d.conversations, 0),
      mentions: Math.max(this.#read.mentions + d.mentions, 0),
    };
    const held = this.#counts;
    // The same object while nothing changed, so a UI that compares snapshots by identity
    // does not render again.
    if (
      held === null ||
      held.messages !== next.messages ||
      held.conversations !== next.conversations ||
      held.mentions !== next.mentions
    )
      this.#counts = next;
    return this.#counts;
  }

  /**
   * Reads the totals and keeps them current from then on: read again after every
   * reconnect and shortly after the inbox changes. A later call shares the read running.
   * Never rejects: a failure is in `state`.
   */
  start(): Promise<void> {
    this.#started = true;
    if (!this.#seeded) {
      this.#seeded = true;
      this.#seeding = this.#seed();
    }
    // Shares the read running: refresh() would queue a second one after it.
    const running = this.#load.running;
    if (running !== null) return running.catch(() => undefined);
    // Ready with only the totals the store held (#readAfter -1): a failed read is retried.
    if (this.#load.status === "ready" && this.#readAfter !== -1) return Promise.resolve();
    return this.refresh().catch(() => undefined);
  }

  /**
   * Reads the totals now. A call while a read runs makes one more read after it, which
   * this call waits for. Rejects when the read fails.
   */
  refresh(): Promise<void> {
    return this.#load.run();
  }

  /** @internal Called after every welcome: changes made while away are counted again. */
  catchUp() {
    if (this.#started) void this.#retried();
  }

  /** @internal Called for every inbox.updated frame. */
  changed() {
    if (!this.#started || this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      // Offline, the read waits for the next welcome, which counts them again (catchUp).
      if (this.#client.state === "connected") void this.#retried();
    }, REFRESH_DELAY_MS);
  }

  /** @internal Stops a pending read, at sign-out. */
  stop() {
    this.#started = false;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /**
   * Shows the totals the store held, if no read gave any yet: the first read is then
   * ready at once and, offline, a badge still shows.
   */
  async #seed() {
    const store = this.#client.store;
    if (store?.unreadTotals === undefined || this.#client.storeOwned === undefined) return;
    try {
      // After signOut() the store is cleared, or about to be: nothing of it shows.
      if (!(await this.#client.storeOwned()) || this.#client.signedOut) return;
      const held = await store.unreadTotals();
      // A deferred store whose store has no unreadTotals() answers undefined.
      if (!held || this.#read !== null) return;
      this.#read = held;
      this.#readAfter = -1;
      this.#load.show();
      this.#state.changed();
    } catch (e) {
      this.#client.reportStoreError?.(e);
    }
  }

  /** One read of the totals. */
  async #readPass() {
    if (this.#seeding !== null) {
      await this.#seeding;
      this.#seeding = null;
    }
    const after = this.#readsBegun++;
    const counts = await this.#client.rest<S["UnreadCounts"]>("GET", "/me/unread");
    // Totals a write answered after this read began are newer than what it read.
    if (after < this.#readAfter) return;
    this.#read = toUnreadCounts(counts);
    this.#readAfter = after;
    this.#save(this.#read);
  }

  /** Saves the totals the server counted, in the order they were read. */
  #save(counts: UnreadCounts) {
    const store = this.#client.store;
    if (store?.saveUnreadTotals === undefined) return;
    this.#saving = this.#saving.then(async () => {
      try {
        // After signOut() the store is cleared, or about to be, for the next user.
        if (!(await this.#client.storeOwned?.()) || this.#client.signedOut) return;
        await store.saveUnreadTotals?.(counts);
      } catch (e) {
        this.#client.reportStoreError?.(e);
      }
    });
  }

  /** A read the totals start themselves, retried with backoff while the connection stays up. */
  #retried(): Promise<void> {
    return retryWhileConnected(
      this.#client,
      () => this.refresh(),
      () => this.#started,
    );
  }

  #snap(): UnreadSnapshot {
    const prev = this.#snapshot;
    const counts = this.counts;
    if (
      prev &&
      prev.status === this.#load.status &&
      prev.error === this.#load.error &&
      prev.counts === counts
    )
      return prev;
    this.#snapshot = { status: this.#load.status, error: this.#load.error, counts };
    return this.#snapshot;
  }
}
