// A conversation as a UI shows it, kept current: the messages delivered and the
// sends still queued, each with its status, your edits, reactions and deletes still queued
// shown on their messages, who is typing and the conversation itself, as one immutable snapshot. It
// is built from the handle's own reads and events, so it shows exactly what the handle
// delivers: nothing twice, nothing out of order.

import type {
  ConversationHandle,
  LocalMessage,
  MessageStatus,
  PendingDelete,
  PendingEdit,
  PendingReaction,
} from "./client.js";
import { editedTo, foldEdits, tombstoneOf } from "./message-overlay.js";
import {
  type LoadStatus,
  loadTransition,
  type OlderStatus,
  olderTransition,
  State,
} from "./state.js";
import {
  type AgentStatus,
  type Conversation,
  cutQuoteText,
  isNewerCopy,
  isNewerQuote,
  isStreaming,
  linksExpireAt,
  type Message,
  type MessageParent,
  quoteOf,
  renewDueAt,
} from "./types.js";

/** The longest a timer may wait: setTimeout fires at once past 2^31 - 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The shortest pause between renewals whose links still look due on this device's clock. */
const MIN_RENEW_GAP_MS = 10_000;

/**
 * The renewal of signed links: idle (no UI subscribes, or no links to renew), scheduled
 * for `at`, or renewing (a read is on its way; it schedules the next when it ends).
 */
type Renewal =
  | { kind: "idle" }
  | { kind: "scheduled"; at: number; timer: ReturnType<typeof setTimeout> }
  | { kind: "renewing" };

/**
 * Where the list sits: at the newest messages, where it shows every message
 * held; or on a window jumpTo() read, showing the seqs from `low` to `high`, while it
 * keeps where the newest messages' block starts (`latestLow`, null when it held none)
 * and whether older ones exist past it, to go back to. jumpTo() moves it to a window,
 * from either; jumpToLatest(), a send and a window reaching the newest block move it back.
 */
type Place =
  | { kind: "latest" }
  | {
      kind: "window";
      low: number;
      high: number;
      latestLow: number | null;
      latestHasOlder: boolean;
    };

/**
 * One row of a conversation. `key` stays the same from the moment a send is queued to
 * when it is stored, so a list keyed by it keeps the row instead of replacing it.
 */
export type MessageItem =
  | { kind: "stored"; key: string; message: Message; status: MessageStatus }
  | { kind: "local"; key: string; local: LocalMessage; status: LocalMessage["status"] };

/**
 * Where the snapshot's messages stand. `idle`: start() was not called. `loading`: nothing
 * to show yet. `ready`: `messages` shows the conversation; `error` may still hold why the
 * latest read failed while what the device held is shown. `error`: the first read failed
 * with nothing to show; start() tries again.
 */
export type ConversationStatus = LoadStatus;

/**
 * Where loading older (or newer) messages stands; `error` keeps the reason in
 * `olderError` (or `newerError`).
 */
export type { OlderStatus };

/**
 * The message jumpTo() moved the list to, for the UI to scroll to and highlight: its row's
 * `key` in `messages`, and its id. clearTarget() clears it.
 */
export interface JumpTarget {
  key: string;
  messageId: string;
}

export interface ConversationSnapshot {
  status: ConversationStatus;
  /** Why the latest read failed, or null. */
  error: unknown;
  /** The conversation as the user sees it, or null before it was read. */
  conversation: Conversation | null;
  /** The conversation was deleted for every member. */
  deleted: boolean;
  /**
   * Stored messages ascending by seq, then the sends still queued, in the order made. A
   * failed send shows where it was sent instead: after the message its `afterSeq` names,
   * so messages that came later show below it, until a retry queues it at the end again.
   * A stored message, and a send on its way, shows your edits still queued as made. A stored
   * message shows your reactions still queued as already made (or removed), and
   * your deletes still queued as done: a tombstone, as the server makes it. A send on its
   * way that you deleted is left out until it is stored, then shows as a tombstone.
   */
  messages: readonly MessageItem[];
  /**
   * Older messages may exist than the first one in `messages`: loadOlder() brings them.
   * Until the first loadOlder() answers it is whether the first seq is above 1, so a
   * conversation whose oldest messages were deleted (a plan's history limit) gets one
   * empty page, which sets it false.
   */
  hasOlder: boolean;
  older: OlderStatus;
  olderError: unknown;
  /**
   * The list shows the newest messages, live ones and your queued sends included. False
   * after jumpTo() moved it to an older window: messages that arrive meanwhile are kept
   * but not shown until loadNewer() reaches them or jumpToLatest() goes back.
   */
  atLatest: boolean;
  /** Newer messages exist than the last one in `messages`: loadNewer() brings them. */
  hasNewer: boolean;
  newer: OlderStatus;
  newerError: unknown;
  /** The message jumpTo() went to, while it is in `messages`, until clearTarget(). */
  target: JumpTarget | null;
  /** The other members typing now. */
  typing: readonly string[];
  /**
   * What the agent of each AI reply streaming here is doing, oldest reply first:
   * thinking, using a tool, writing. A streaming reply's text so far shows in its message's
   * `text`.
   */
  agents: readonly AgentStatus[];
}

const INITIAL: ConversationSnapshot = {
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
};

/** The handle methods the state reads, so tests can drive a stand-in. */
type StateHandle = Pick<
  ConversationHandle,
  | "on"
  | "stored"
  | "load"
  | "loadBefore"
  | "loadAfter"
  | "loadAround"
  | "get"
  | "pending"
  | "pendingReactions"
  | "pendingDeletes"
  | "pendingEdits"
  | "userId"
  | "status"
  | "renewLinks"
  | "quote"
  | "heldConversation"
  | "streamed"
  | "agentStatuses"
> & {
  onInternal?: ConversationHandle["onInternal"];
  setStateObserved?: ConversationHandle["setStateObserved"];
};

/**
 * A conversation's snapshot for a UI. Read it with get() and subscribe(), from
 * `handle.state`; start() reads the conversation the first time a UI shows it. The store
 * shows first what the device holds, then the server's latest page replaces nothing that
 * was shown, only adds to it. While a UI subscribes, it renews the signed links of the
 * managed files it shows ten minutes before they expire, or a fifth of their lifetime
 * before when links last less than 50 minutes (`renewDueAt`).
 */
export class ConversationState {
  readonly #handle: StateHandle;
  readonly #state: State<ConversationSnapshot>;
  #snapshot: ConversationSnapshot = INITIAL;
  /** The stored messages by id, the newest version of each. */
  readonly #messages = new Map<string, Message>();
  /** The queued sends by clientMessageId. */
  readonly #local = new Map<string, LocalMessage>();
  /** clientMessageIds of sends seen queued here, whose stored message keeps that key. */
  readonly #sentKeys = new Set<string>();
  /**
   * Per stored message id, the clientMessageId of the send seen queued here that became
   * it, told by `message.sent`. A clientMessageId is unique per sender only, so it alone
   * never says a stored message is the user's own send.
   */
  readonly #keyOf = new Map<string, string>();
  /** The clientMessageIds of sends `message.sent` said were stored. */
  readonly #stored = new Set<string>();
  /**
   * Ids of stored messages a snapshot showed under their own id: none is a send still on
   * its way, so none leaves the list or takes a send's key. Kept across a reset history.
   */
  readonly #shownAsItself = new Set<string>();
  /**
   * Per clientMessageId, the tick of the last `message.pending`, `message.unsent` or
   * `message.sent` event: a pending() read that began before it is older than the event,
   * so it does not apply.
   */
  readonly #localSeen = new Map<string, number>();
  #localTick = 0;
  /** Your reactions the server has not answered, by write id, in the order made. */
  readonly #reactions = new Map<string, PendingReaction>();
  /** Per reaction write id, the tick of its last event, as #localSeen for sends. */
  readonly #reactionSeen = new Map<string, number>();
  /**
   * Per stored message id, the copy last shown with pending reactions on it, so a build
   * with the same message and the same pending reactions gives the same object.
   */
  #overlaid = new Map<string, { base: Message; sig: string; shown: Message }>();
  /** Your deletes the server has not answered, by write id, in the order made. */
  readonly #deletes = new Map<string, PendingDelete>();
  /** Per delete write id, the tick of its last event, as #localSeen for sends. */
  readonly #deleteSeen = new Map<string, number>();
  /**
   * Per stored message id, the tombstone last shown for a pending delete of it, so a build
   * with the same message gives the same object.
   */
  #tombstoned = new Map<string, { base: Message; shown: Message }>();
  /** Your edits the server has not answered, by write id, in the order made. */
  readonly #edits = new Map<string, PendingEdit>();
  /** Per edit write id, the tick of its last event, as #localSeen for sends. */
  readonly #editSeen = new Map<string, number>();
  /**
   * Per row (`m:` and a stored message id, `l:` and a send's clientMessageId), the copy last
   * shown with pending edits on it, so a build with the same base and edits gives the same
   * object.
   */
  #edited = new Map<
    string,
    { base: Message | LocalMessage; sig: string; shown: Message | LocalMessage }
  >();
  /**
   * Per reply id or queued send's clientMessageId, the copy last shown with a newer quote
   * of its parent than its own, so a build with the same reply and quote gives the same
   * object.
   */
  #requoted = new Map<
    string,
    { base: Message | LocalMessage; quote: MessageParent; shown: Message | LocalMessage }
  >();
  /**
   * Per streaming reply id, the copy last shown with its text so far, so a build with the
   * same message and text gives the same object.
   */
  #streamed = new Map<string, { base: Message; text: string; shown: Message }>();
  /** The rows of the last snapshot by key, reused while their message and status hold. */
  #rows = new Map<string, MessageItem>();
  #typing: string[] = [];
  #listening = false;
  #starting: Promise<void> | null = null;
  /** Settles shown()'s promise once the status leaves idle and loading. */
  #shown: { promise: Promise<void>; resolve: () => void; settled: boolean } | null = null;
  #olderLoad: Promise<void> | null = null;
  #newerLoad: Promise<void> | null = null;
  /** Where the list sits; see Place. Only jumpTo(), jumpToLatest(), #joinLatest() and a reset move it. */
  #place: Place = { kind: "latest" };
  /** Bumped at each move of the window, so reads for the one before are dropped. */
  #moves = 0;
  /** Bumped by each jumpTo() and jumpToLatest(), so only the latest jump applies. */
  #jumps = 0;
  /** The id of the message jumpTo() went to, until clearTarget(). */
  #targetId: string | null = null;
  /** `hasOlder` was set from a stored message, not left at its initial false. */
  #olderKnown = false;
  /** Bumped by a reset history, so reads from before it are dropped. */
  #epoch = 0;
  /** The snapshot get() last returned, kept while none of its parts changed. */
  #built: ConversationSnapshot | null = null;
  /** How many UIs subscribe: links are renewed only while one does. */
  #subscribers = 0;
  /** Where the renewal of signed links is: one closed set of states. */
  #renewal: Renewal = { kind: "idle" };
  /** Renewals failed in a row, for the backoff. */
  #renewFailures = 0;
  /** Messages a renewal did not bring back, such as ones gone from history: not tried again. */
  readonly #unrenewable = new Set<string>();
  /**
   * When each copy the server just gave was put, so its links renew a share of their
   * lifetime ahead; a copy from the device's store renews ten minutes ahead.
   */
  readonly #readAt = new WeakMap<Message, number>();
  /** No renewal before this time: a pause after one whose links still looked due. */
  #renewAfter = 0;

  constructor(handle: StateHandle) {
    this.#handle = handle;
    this.#state = new State(() => this.#build());
  }

  get(): ConversationSnapshot {
    return this.#state.get();
  }

  /**
   * @internal The handle learned receipts without an event, from a read of the
   * conversation: the status of the messages up to them moves.
   */
  receiptsLearned() {
    this.#state.changed();
  }

  /** @internal The handle learned its user: the reactions still queued can show. */
  userKnown() {
    if (this.#reactions.size > 0) this.#state.changed();
  }

  subscribe(listener: () => void): () => void {
    const unsubscribe = this.#state.subscribe(listener);
    if (this.#subscribers++ === 0) {
      this.#scheduleRenewal();
      this.#handle.setStateObserved?.(true);
    }
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      unsubscribe();
      if (--this.#subscribers === 0) {
        this.#stopRenewal();
        this.#handle.setStateObserved?.(false);
      }
    };
  }

  /**
   * Reads the conversation: what the store holds, the queued sends, then the server's
   * latest page and the conversation. Calls made while a read runs share it; after a
   * failed read, the next call reads again. Never rejects: a failure is in `error`.
   */
  start(): Promise<void> {
    this.#listen();
    if (this.#starting !== null && this.#snapshot.status !== "error") return this.#starting;
    if (this.#snapshot.status === "ready" && this.#snapshot.error === null)
      return Promise.resolve();
    // A reset history starts a new read while this one still runs: only the read that is
    // still current clears the slot, or a later call would start a third.
    const run: Promise<void> = this.#read().finally(() => {
      if (this.#starting === run) this.#starting = null;
    });
    this.#starting = run;
    return run;
  }

  /**
   * Starts the read if idle, and resolves once it shows something or fails with nothing to
   * show: with a stored conversation, as soon as the device store answered, before the
   * server. Keeps returning the same promise until a new read starts (`start()` after a
   * failure or `history.reset`), so Suspense bindings can pass it directly to `use()`.
   * Never rejects.
   */
  shown(): Promise<void> {
    if (this.#snapshot.status === "idle") void this.start();
    if (this.#shown !== null) return this.#shown.promise;
    const { status } = this.#snapshot;
    if (status === "ready" || status === "error") {
      this.#shown = { promise: Promise.resolve(), resolve: () => {}, settled: true };
      return this.#shown.promise;
    }
    let resolve: () => void = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    this.#shown = { promise, resolve, settled: false };
    return this.#shown.promise;
  }

  /**
   * Loads the page before the oldest message shown. Does nothing while one loads, before
   * the first read is shown, or when there is nothing older. Never rejects: a failure is
   * in `older` and `olderError`, and the next call tries again.
   */
  loadOlder(opts: { limit?: number } = {}): Promise<void> {
    if (this.#olderLoad !== null) return this.#olderLoad;
    const first = this.#place.kind === "window" ? this.#place.low : this.#oldest();
    if (this.#snapshot.status !== "ready" || !this.#snapshot.hasOlder || first === undefined)
      return Promise.resolve();
    const epoch = this.#epoch;
    const moves = this.#moves;
    this.#set({ older: olderTransition(this.#snapshot.older, "load"), olderError: null });
    const run: Promise<void> = this.#handle
      .loadBefore(first, opts)
      .then(
        (page) => {
          if (epoch !== this.#epoch || moves !== this.#moves) return;
          const low = page.data[0]?.seq;
          if (this.#place.kind === "window" && low !== undefined) this.#place.low = low;
          for (const m of page.data) this.#put(m);
          this.#set({
            older: olderTransition(this.#snapshot.older, "loaded"),
            hasOlder: page.hasMore,
          });
        },
        (e: unknown) => {
          if (epoch !== this.#epoch || moves !== this.#moves) return;
          this.#set({ older: olderTransition(this.#snapshot.older, "failed"), olderError: e });
        },
      )
      .finally(() => {
        if (this.#olderLoad === run) this.#olderLoad = null;
      });
    this.#olderLoad = run;
    return run;
  }

  /**
   * Loads the page after the newest message shown, while jumpTo() has the list on an older
   * window. Once it reaches the newest messages the list is back at them, the messages
   * that arrived meanwhile and your queued sends included. Does nothing while one loads or
   * at the newest messages. Never rejects: a failure is in `newer` and `newerError`, and
   * the next call tries again.
   */
  loadNewer(opts: { limit?: number } = {}): Promise<void> {
    if (this.#newerLoad !== null) return this.#newerLoad;
    const window = this.#place;
    if (window.kind !== "window" || !this.#snapshot.hasNewer) return Promise.resolve();
    const epoch = this.#epoch;
    const moves = this.#moves;
    this.#set({ newer: olderTransition(this.#snapshot.newer, "load"), newerError: null });
    const run: Promise<void> = this.#handle
      .loadAfter(window.high, opts)
      .then(
        (page) => {
          if (epoch !== this.#epoch || moves !== this.#moves) return;
          for (const m of page.data) this.#put(m);
          const high = page.data.at(-1)?.seq ?? window.high;
          window.high = high;
          this.#set({ newer: olderTransition(this.#snapshot.newer, "loaded") });
          if (!page.hasMore || this.#inLatest(high)) this.#joinLatest();
        },
        (e: unknown) => {
          if (epoch !== this.#epoch || moves !== this.#moves) return;
          this.#set({ newer: olderTransition(this.#snapshot.newer, "failed"), newerError: e });
        },
      )
      .finally(() => {
        if (this.#newerLoad === run) this.#newerLoad = null;
      });
    this.#newerLoad = run;
    return run;
  }

  /**
   * Moves the list to a message, by its id or its seq, and sets `target` to it so the UI
   * scrolls to it and highlights it. A message the list holds needs no request; any other
   * takes one, which reads the window around it (`limit` messages, 50 unless given). From
   * there loadOlder() and loadNewer() scroll both ways, and jumpToLatest() goes back. A
   * seq with no message you can see targets the next one after it. Rejects when the read
   * fails, such as `not_found` for a message you cannot see, and the list stays where it
   * was. A later jumpTo() or jumpToLatest() replaces one still reading.
   */
  async jumpTo(message: string | number, opts: { limit?: number } = {}): Promise<void> {
    const jump = ++this.#jumps;
    await this.start();
    if (jump !== this.#jumps) return;
    // A list whose first read failed has nothing to move from: the jump fails with it.
    if (this.#snapshot.status === "error") throw this.#snapshot.error;
    const held = this.#find(message);
    // A seq is held when the block holding the next message reaches down to it.
    const at = typeof message === "number" ? message : held?.seq;
    if (held !== undefined && at !== undefined && this.#holds(at)) return this.#aim(held);
    if (held !== undefined && at !== undefined && this.#inLatest(at)) {
      this.jumpToLatest();
      return this.#aim(held);
    }
    const epoch = this.#epoch;
    const moves = this.#moves;
    let page: Awaited<ReturnType<StateHandle["loadAround"]>>;
    try {
      page = await this.#handle.loadAround(message, opts);
    } catch (e) {
      // A jump another one replaced ends quietly, as it does when its read succeeds.
      if (jump !== this.#jumps || epoch !== this.#epoch) return;
      throw e;
    }
    if (jump !== this.#jumps || moves !== this.#moves || epoch !== this.#epoch) return;
    const first = page.data[0];
    const last = page.data.at(-1);
    if (first === undefined || last === undefined) return this.jumpToLatest();
    this.#moves++;
    // Leaving the newest messages: keep where their block starts, to go back to. A window
    // left for another is forgotten.
    const from = this.#place;
    const latest =
      from.kind === "window"
        ? { latestLow: from.latestLow, latestHasOlder: from.latestHasOlder }
        : { latestLow: this.#oldest() ?? null, latestHasOlder: this.#snapshot.hasOlder };
    this.#drop(this.#keepFrom(from));
    this.#place = { kind: "window", low: first.seq, high: last.seq, ...latest };
    for (const m of page.data) this.#put(m);
    this.#olderLoad = null;
    this.#newerLoad = null;
    this.#set({
      atLatest: false,
      hasOlder: page.hasOlder,
      hasNewer: true,
      older: olderTransition(this.#snapshot.older, "reset"),
      olderError: null,
      newer: olderTransition(this.#snapshot.newer, "reset"),
      newerError: null,
    });
    if (!page.hasNewer || this.#inLatest(last.seq)) this.#joinLatest();
    // A seq past every message has no target: an earlier jump's target does not stay.
    const target = this.#find(message);
    if (target !== undefined) this.#aim(target);
    else this.clearTarget();
  }

  /**
   * Moves the list back to the newest messages, with the messages that arrived while it
   * was away and your queued sends. Does nothing at the newest messages, except end a
   * jumpTo() still reading. A send while the list is away does this first.
   */
  jumpToLatest(): void {
    this.#jumps++;
    const from = this.#place;
    if (from.kind !== "window") return;
    this.#moves++;
    this.#drop(this.#keepFrom(from));
    this.#place = { kind: "latest" };
    this.#olderLoad = null;
    this.#newerLoad = null;
    this.#set({
      atLatest: true,
      hasOlder: from.latestHasOlder,
      hasNewer: false,
      older: olderTransition(this.#snapshot.older, "reset"),
      olderError: null,
      newer: olderTransition(this.#snapshot.newer, "reset"),
      newerError: null,
    });
  }

  /** Clears `target`, once the UI scrolled to it and highlighted it. */
  clearTarget(): void {
    if (this.#targetId === null) return;
    this.#targetId = null;
    this.#state.changed();
  }

  /** @internal The message the list holds with this id, shown or not. */
  held(messageId: string): Message | undefined {
    return this.#messages.get(messageId);
  }

  #aim(m: Message) {
    this.#targetId = m.id;
    this.#state.changed();
  }

  /** The message held with this id, or the first held at or after this seq. */
  #find(message: string | number): Message | undefined {
    if (typeof message === "string") return this.#messages.get(message);
    let found: Message | undefined;
    for (const m of this.#messages.values())
      if (m.seq >= message && (found === undefined || m.seq < found.seq)) found = m;
    return found;
  }

  /** Whether the list shows the messages from this seq on, with none missing before it. */
  #holds(seq: number): boolean {
    if (this.#place.kind === "window") return this.#shows(seq);
    const low = this.#oldest();
    return low !== undefined && seq >= low;
  }

  /** Whether the list shows the message at this seq. */
  #shows(seq: number): boolean {
    const w = this.#place;
    return w.kind === "latest" || (seq >= w.low && seq <= w.high);
  }

  /**
   * Whether this seq is in the newest messages' block, while the list is away from it, and
   * the window reaches that block: a window past the block's newest message has a hole
   * below it, the messages in between never read.
   */
  #inLatest(seq: number): boolean {
    const w = this.#place;
    return w.kind === "window" && w.latestLow !== null && seq >= w.latestLow && this.#reaches(w);
  }

  /** Whether the window starts within the newest messages' block, or right after it. */
  #reaches(w: Extract<Place, { kind: "window" }>): boolean {
    if (w.latestLow === null) return false;
    if (w.low <= w.latestLow) return true;
    // Below the window, the list holds only the newest messages' block.
    let high: number | undefined;
    for (const m of this.#messages.values())
      if (m.seq < w.low && (high === undefined || m.seq > high)) high = m.seq;
    return high !== undefined && w.low <= high + 1;
  }

  /**
   * The lowest seq kept when the list leaves `place`: from the newest messages, all of
   * them; from a window, the newest messages' block, or while it held none, the messages
   * that arrived after the window.
   */
  #keepFrom(place: Place): number {
    if (place.kind === "latest") return this.#oldest() ?? Number.POSITIVE_INFINITY;
    return place.latestLow ?? place.high + 1;
  }

  /**
   * Whether a change of a message the list does not hold may join it: one in the window
   * or in the newest messages' block, never one of a window the list left.
   */
  #tracks(seq: number): boolean {
    if (this.#place.kind === "latest") {
      const low = this.#oldest();
      return low === undefined || seq >= low;
    }
    return this.#shows(seq) || seq >= this.#keepFrom(this.#place);
  }

  /**
   * The window met the newest messages: the list shows from its start on, the newest
   * messages included, as at the newest. When that block starts below the window, the list
   * starts there, and whether older messages exist is the block's.
   */
  #joinLatest() {
    const from = this.#place;
    if (from.kind !== "window") return;
    let below = from.latestLow !== null && from.latestLow < from.low;
    // A block the window jumped past is not the newest any more: messages after it were
    // never read, so the list starts at the window, and whether older ones exist is its.
    if (below && !this.#reaches(from)) {
      this.#drop(from.low);
      below = false;
    }
    this.#place = { kind: "latest" };
    this.#set(
      below
        ? { atLatest: true, hasNewer: false, hasOlder: from.latestHasOlder }
        : { atLatest: true, hasNewer: false },
    );
  }

  /** Forgets the messages below `low`: a window the list left, never shown again. */
  #drop(low: number) {
    let dropped = false;
    for (const m of this.#messages.values())
      if (m.seq < low) {
        this.#messages.delete(m.id);
        dropped = true;
      }
    if (dropped) this.#state.changed();
  }

  async #read() {
    const epoch = this.#epoch;
    const reading = loadTransition(this.#snapshot.status, "read");
    // A read while rows are shown keeps them, and the last error, until it ends.
    if (reading !== this.#snapshot.status) {
      if (reading === "loading" && this.#shown?.settled) this.#shown = null;
      this.#set({ status: reading, error: null });
    }
    try {
      const tick = this.#localTick;
      const [held, pending, reactions, deletes, edits] = await Promise.all([
        this.#handle.stored(),
        this.#handle.pending(),
        this.#handle.pendingReactions(),
        this.#handle.pendingDeletes(),
        this.#handle.pendingEdits(),
      ]);
      if (epoch !== this.#epoch) return;
      for (const m of held) this.#put(m, false);
      // A send whose event came during the read is as that event left it: the read may
      // still hold it queued after it was discarded, or as queued after it failed.
      for (const l of pending)
        if ((this.#localSeen.get(l.clientMessageId) ?? 0) <= tick) this.#queue(l);
      // A reaction likewise: one answered during the read stays gone, one changed during it
      // is as its event left it. The map keeps the queue's order, the order the server
      // applies them in: the read's, then those queued since.
      // A delete and an edit too.
      if (mergeRead(this.#reactions, this.#reactionSeen, reactions, tick)) this.#state.changed();
      if (mergeRead(this.#deletes, this.#deleteSeen, deletes, tick)) this.#state.changed();
      if (mergeRead(this.#edits, this.#editSeen, edits, tick)) this.#state.changed();
      // The conversation as the inbox holds it, the user's own queued reads applied, until
      // the server's copy comes: offline it is all there is.
      const inboxCopy =
        this.#snapshot.conversation === null ? this.#handle.heldConversation() : null;
      if (inboxCopy !== null)
        // A `conversation.deleted` that came during the read stands: the copy may be older.
        this.#set({
          conversation: inboxCopy,
          deleted: this.#snapshot.deleted || inboxCopy.state === "deleted",
        });
      // What the device holds shows at once; the network adds to it.
      if (this.#messages.size > 0 || this.#local.size > 0) this.#showReady();
      // Both go out at once; the page shows even when the conversation's read fails.
      const reading = this.#handle.get();
      void reading.catch(() => undefined);
      const page = await this.#handle.load();
      if (epoch !== this.#epoch) return;
      for (const m of page) this.#put(m);
      this.#showReady();
      const conversation = await reading;
      if (epoch !== this.#epoch) return;
      this.#set({ conversation, deleted: conversation.state === "deleted", error: null });
    } catch (e) {
      if (epoch !== this.#epoch) return;
      this.#set({ status: loadTransition(this.#snapshot.status, "failed"), error: e });
      this.#settleShown();
    }
  }

  #settleShown() {
    if (this.#shown === null || this.#shown.settled) return;
    this.#shown.settled = true;
    this.#shown.resolve();
  }

  #showReady() {
    const shown = loadTransition(this.#snapshot.status, "shown");
    if (shown !== this.#snapshot.status) this.#set({ status: shown });
    this.#settleShown();
    // Queued sends alone can show the list before any stored message: whether older
    // messages exist is learned from the first stored one, once.
    if (this.#olderKnown) return;
    const first = this.#oldest();
    if (first === undefined) return;
    this.#olderKnown = true;
    this.#set({ hasOlder: first > 1 });
  }

  /**
   * Holds your writes of one kind in `writes` while the server has not answered them, from
   * the handle's `pending`, `unsent` and `sent` events, ticking `seen` for each as
   * #localSeen does for sends. `queued`, when given, runs before a pending write is held
   * and returns what to do after.
   */
  #trackWrites<W extends { writeId: string }>(
    writes: Map<string, W>,
    seen: Map<string, number>,
    on: {
      pending: (fn: (w: W) => void) => void;
      unsent: (fn: (w: W) => void) => void;
      sent: (fn: (s: { writeId: string; message: Message }) => void) => void;
    },
    queued?: (w: W) => () => void,
  ) {
    on.pending((w) => {
      const after = queued?.(w);
      seen.set(w.writeId, ++this.#localTick);
      writes.set(w.writeId, w);
      this.#state.changed();
      after?.();
    });
    on.unsent((w) => {
      seen.set(w.writeId, ++this.#localTick);
      if (writes.delete(w.writeId)) this.#state.changed();
    });
    on.sent(({ writeId, message }) => {
      seen.set(writeId, ++this.#localTick);
      this.#change(message);
      if (writes.delete(writeId)) this.#state.changed();
    });
  }

  #oldest(): number | undefined {
    let low: number | undefined;
    for (const m of this.#messages.values()) if (low === undefined || m.seq < low) low = m.seq;
    return low;
  }

  #listen() {
    if (this.#listening) return;
    this.#listening = true;
    const h = this.#handle;
    const listen: ConversationHandle["on"] = (event, fn) =>
      h.onInternal ? h.onInternal(event, fn) : h.on(event, fn);
    listen("message.new", (m) => this.#put(m));
    listen("message.updated", (m) => this.#change(m));
    listen("message.deleted", (m) => this.#change(m));
    listen("reaction.added", (c) => this.#change(c.message));
    listen("reaction.removed", (c) => this.#change(c.message));
    // A receipt moves the status of the messages up to it, and the reader's readSeq in
    // `conversation`, where their seen mark sits: a read sends no conversation.updated.
    listen("member.read", (r) => {
      const c = this.#snapshot.conversation;
      const behind = c?.members.some((m) => m.userId === r.userId && m.readSeq < r.seq);
      if (c === null || behind !== true) {
        this.#state.changed();
        return;
      }
      const members = c.members.map((m) =>
        m.userId === r.userId && m.readSeq < r.seq
          ? { ...m, readSeq: r.seq, deliveredSeq: Math.max(m.deliveredSeq, r.seq) }
          : m,
      );
      this.#set({ conversation: { ...c, members } });
    });
    listen("member.delivered", () => this.#state.changed());
    // A streaming reply grew, or its agent's status changed: the build reads both.
    listen("message.delta", () => this.#state.changed());
    listen("agent.status", () => this.#state.changed());
    listen("typing", (t) => {
      const others = this.#typing.filter((id) => id !== t.userId);
      this.#typing = t.state === "start" ? [...others, t.userId] : others;
      this.#state.changed();
    });
    // A quoted message changed: its replies show the new quote.
    listen("quote.updated", () => this.#state.changed());
    listen("conversation.updated", (c) => this.#set({ conversation: c }));
    listen("conversation.deleted", () => this.#set({ deleted: true }));
    listen("message.pending", (l) => {
      // A new send shows at the end of the newest messages, so the list goes back to them.
      // A send already queued only changed its status (sending, retried, failed): the list
      // stays, and a jump still reading goes on.
      if (!this.#local.has(l.clientMessageId) && !this.#stored.has(l.clientMessageId))
        this.jumpToLatest();
      this.#localSeen.set(l.clientMessageId, ++this.#localTick);
      this.#queue(l);
    });
    listen("message.unsent", (l) => {
      this.#localSeen.set(l.clientMessageId, ++this.#localTick);
      this.#sentKeys.delete(l.clientMessageId);
      if (this.#local.delete(l.clientMessageId)) this.#state.changed();
    });
    listen("message.sent", ({ clientMessageId, message }) => {
      this.#localSeen.set(clientMessageId, ++this.#localTick);
      this.#stored.add(clientMessageId);
      // Only a send shown queued hands its key on to its stored message, and to one
      // message only, so no two rows share a key. A message already shown as itself (a
      // send again with the clientMessageId of one stored) keeps its own key.
      if (this.#sentKeys.delete(clientMessageId) && !this.#shownAsItself.has(message.id))
        this.#keyOf.set(message.id, clientMessageId);
      this.#local.delete(clientMessageId);
      this.#state.changed();
      // The reply's message, which message.new brings too: the row never goes missing
      // between the send leaving the queue and its message arriving.
      this.#put(message);
    });
    // Your reactions, deletes and edits show from the moment they are queued until the
    // server answers. On `sent`, the reply's message goes first, which the live event
    // (reaction.added, message.deleted, message.updated) brings too: the write never
    // leaves the message between it ending and its event arriving. One of a window the
    // list left does not join it, as for the live event.
    this.#trackWrites(this.#reactions, this.#reactionSeen, {
      pending: (fn) => listen("reaction.pending", fn),
      unsent: (fn) => listen("reaction.unsent", fn),
      sent: (fn) => listen("reaction.sent", fn),
    });
    this.#trackWrites(this.#deletes, this.#deleteSeen, {
      pending: (fn) => listen("delete.pending", fn),
      unsent: (fn) => listen("delete.unsent", fn),
      sent: (fn) => listen("delete.sent", fn),
    });
    this.#trackWrites(
      this.#edits,
      this.#editSeen,
      {
        pending: (fn) => listen("edit.pending", fn),
        unsent: (fn) => listen("edit.unsent", fn),
        sent: (fn) => listen("edit.sent", fn),
      },
      (e) => {
        // An edit new to the map may be a failed one retry() queued again in its place,
        // ahead of edits queued since, also one refused before a restart or before this
        // state started, which it never saw: the map takes the queue's order.
        const again = !this.#edits.has(e.writeId) && this.#edits.size > 0;
        return () => {
          if (again) void this.#reorderEdits();
        };
      },
    );
    listen("history.reset", () => {
      this.#epoch++;
      this.#messages.clear();
      this.#unrenewable.clear();
      this.#olderKnown = false;
      this.#rows = new Map();
      this.#overlaid = new Map();
      this.#tombstoned = new Map();
      this.#edited = new Map();
      this.#requoted = new Map();
      this.#streamed = new Map();
      this.#snapshot = {
        ...INITIAL,
        status: loadTransition(this.#snapshot.status, "reset"),
        older: olderTransition(this.#snapshot.older, "reset"),
        newer: olderTransition(this.#snapshot.newer, "reset"),
        conversation: this.#snapshot.conversation,
        deleted: this.#snapshot.deleted,
      };
      this.#state.changed();
      this.#starting = null;
      this.#olderLoad = null;
      this.#newerLoad = null;
      this.#place = { kind: "latest" };
      this.#targetId = null;
      this.#moves++;
      this.#jumps++;
      void this.start();
    });
  }

  /** Puts your pending edits in the queue's order again, as a read of the queue gives it. */
  async #reorderEdits() {
    const tick = this.#localTick;
    let read: PendingEdit[];
    try {
      read = await this.#handle.pendingEdits();
    } catch {
      // The store could not be read: the edits stay in the order their events came.
      return;
    }
    if (mergeRead(this.#edits, this.#editSeen, read, tick)) this.#state.changed();
  }

  /** Keeps a change of a message, unless it is of a window the list left. */
  #change(m: Message) {
    if (this.#messages.has(m.id) || this.#tracks(m.seq)) this.#put(m);
  }

  /**
   * Keeps a stored message, unless the copy kept is as new: a newer version, or the same
   * one with links that last as long. `fresh` is false for a copy from the device's store,
   * read at a time not known.
   */
  #put(m: Message, fresh = true) {
    const held = this.#messages.get(m.id);
    if (held && !isNewerCopy(m, held)) return;
    this.#messages.set(m.id, m);
    if (fresh) this.#readAt.set(m, Date.now());
    // A newer copy, such as an edit delivered after a renewal left it out, renews again.
    this.#unrenewable.delete(m.id);
    const due = this.#dueAt(m);
    if (
      due !== null &&
      (this.#renewal.kind === "idle" ||
        (this.#renewal.kind === "scheduled" && due < this.#renewal.at))
    )
      this.#scheduleRenewal();
    this.#state.changed();
  }

  /** When `m`'s links are due for renewal, or null when it has none. */
  #dueAt(m: Message): number | null {
    const at = linksExpireAt(m);
    return at === null ? null : renewDueAt(at, this.#readAt.get(m));
  }

  /**
   * Sets the timer for the earliest links to renew, while a UI subscribes and no renewal
   * runs: scheduled, or idle when no message has links to renew.
   */
  #scheduleRenewal() {
    if (this.#subscribers === 0 || this.#renewal.kind === "renewing") return;
    this.#stopRenewal();
    let earliest: number | null = null;
    for (const m of this.#messages.values()) {
      if (this.#unrenewable.has(m.id)) continue;
      const due = this.#dueAt(m);
      if (due !== null && (earliest === null || due < earliest)) earliest = due;
    }
    if (earliest === null) return;
    // After a failure, wait 30 s, doubling up to 30 min, however late the links are.
    const backoff =
      this.#renewFailures === 0
        ? 0
        : Math.min(30 * 60_000, 30_000 * 2 ** (this.#renewFailures - 1));
    const at = Math.max(earliest, Date.now() + backoff, this.#renewAfter);
    const timer = setTimeout(() => void this.#renew(), Math.min(at - Date.now(), MAX_TIMER_MS));
    this.#renewal = { kind: "scheduled", at, timer };
  }

  /** Scheduled to idle. A running renewal finishes, then schedules only if a UI subscribes. */
  #stopRenewal() {
    if (this.#renewal.kind !== "scheduled") return;
    clearTimeout(this.#renewal.timer);
    this.#renewal = { kind: "idle" };
  }

  /** Scheduled to renewing: reads again the messages whose links are due for renewal. */
  async #renew() {
    this.#renewal = { kind: "idle" };
    const now = Date.now();
    const due = [...this.#messages.values()].filter((m) => {
      const at = this.#dueAt(m);
      return at !== null && at <= now && !this.#unrenewable.has(m.id);
    });
    if (due.length === 0) return this.#scheduleRenewal();
    const epoch = this.#epoch;
    this.#renewal = { kind: "renewing" };
    try {
      // The renewed copies come as message.updated, which puts them.
      const renewed = await this.#handle.renewLinks(due);
      // Links that came back still due (this device's clock runs ahead of the server's)
      // back off like a failure, or the renewal would run again at once, without end.
      // So does a copy that came back but was not kept, such as one that quotes its parent
      // as unavailable where the held copy quotes a newer summary (isNewerCopy).
      const back = new Set(renewed.map((m) => m.id));
      const looksDue = renewed.some((m) => {
        const at = linksExpireAt(m);
        return at !== null && renewDueAt(at, Date.now()) <= Date.now();
      });
      const notKept =
        epoch === this.#epoch && due.some((m) => back.has(m.id) && this.#messages.get(m.id) === m);
      // Links that still look due but last longer than the ones they replace, and have not
      // expired on this device's clock, are working links on a device whose clock runs a
      // little ahead, as short links show: renewed again after a short pause
      // rather than ever later. Links that look expired already (a clock a day ahead) back
      // off.
      const before = new Map(due.map((m) => [m.id, linksExpireAt(m)]));
      const longer = renewed.every((m) => {
        const at = linksExpireAt(m);
        const was = before.get(m.id);
        return at === null || ((was === null || was === undefined || at > was) && at > Date.now());
      });
      const stillDue = looksDue || notKept;
      this.#renewFailures =
        stillDue && !(looksDue && !notKept && longer) ? this.#renewFailures + 1 : 0;
      this.#renewAfter = stillDue ? Date.now() + MIN_RENEW_GAP_MS : 0;
      if (epoch === this.#epoch) {
        // One replaced while the renewal ran, such as by an edit, is held as it is now.
        for (const m of due)
          if (!back.has(m.id) && this.#messages.get(m.id) === m) this.#unrenewable.add(m.id);
      }
    } catch {
      this.#renewFailures++;
      this.#renewAfter = 0;
    }
    this.#renewal = { kind: "idle" };
    this.#scheduleRenewal();
  }

  /** Keeps a queued send, unless it was already stored. */
  #queue(l: LocalMessage) {
    if (this.#stored.has(l.clientMessageId)) return;
    this.#sentKeys.add(l.clientMessageId);
    this.#local.set(l.clientMessageId, l);
    this.#state.changed();
  }

  /** Your delete still queued of the stored message `id`, if any. */
  #deleteOf(id: string): PendingDelete | undefined {
    if (this.#deletes.size === 0) return undefined;
    const sent = this.#keyOf.get(id);
    for (const d of this.#deletes.values())
      if (
        typeof d.message === "string"
          ? d.message === id
          : sent !== undefined && d.message.clientMessageId === sent
      )
        return d;
    return undefined;
  }

  /**
   * Your edits still queued of the stored message `id` (or, with `local`, of the send on
   * its way with that clientMessageId), in queue order.
   */
  #editsOf(id: string, local = false): PendingEdit[] {
    if (this.#edits.size === 0) return [];
    const sent = local ? id : this.#keyOf.get(id);
    return [...this.#edits.values()].filter((e) =>
      typeof e.message === "string"
        ? !local && e.message === id
        : sent !== undefined && e.message.clientMessageId === sent,
    );
  }

  /**
   * `m` with your edits still queued applied in queue order: each sets the text, the
   * metadata or both, as the server does. A link preview stays while its link is still the
   * text's first, as the server keeps it; the server's copy replaces the whole. `key` names
   * the row for the cache.
   */
  #withEdits<T extends Message | LocalMessage>(
    m: T,
    key: string,
    mine: PendingEdit[],
    edited: Map<
      string,
      { base: Message | LocalMessage; sig: string; shown: Message | LocalMessage }
    >,
  ): T {
    if (mine.length === 0 || ("deletedAt" in m && m.deletedAt !== null)) return m;
    const sig = mine.map((e) => e.writeId).join(",");
    const before = this.#edited.get(key);
    if (before !== undefined && before.base === m && before.sig === sig) {
      edited.set(key, before);
      return before.shown as T;
    }
    const { text, metadata } = foldEdits(m, mine);
    const at = mine[mine.length - 1]?.createdAt ?? null;
    const shown: T = "seq" in m ? (editedTo(m, text, metadata, at) as T) : { ...m, text, metadata };
    edited.set(key, { base: m, sig, shown });
    return shown;
  }

  /** Whether you deleted the send still on its way `clientMessageId`: it shows nothing yet. */
  #deletedSend(clientMessageId: string): boolean {
    for (const d of this.#deletes.values())
      if (typeof d.message !== "string" && d.message.clientMessageId === clientMessageId)
        return true;
    return false;
  }

  /**
   * `m` as the tombstone your delete still queued makes of it, as the server makes it: no
   * content, no reactions, deleted when the delete was made. The server's tombstone
   * replaces it; a refusal shows `m` again.
   */
  #withDelete(m: Message, tombstoned: Map<string, { base: Message; shown: Message }>): Message {
    if (m.deletedAt !== null) return m;
    const d = this.#deleteOf(m.id);
    if (d === undefined) return m;
    const before = this.#tombstoned.get(m.id);
    if (before !== undefined && before.base === m && before.shown.deletedAt === d.createdAt) {
      tombstoned.set(m.id, before);
      return before.shown;
    }
    const shown = tombstoneOf(m, d.createdAt);
    tombstoned.set(m.id, { base: m, shown });
    return shown;
  }

  /**
   * `m` with your reactions still queued applied in the order made: an add puts yours on
   * it once, a remove takes yours off. The server's answer replaces it, as the stored
   * message; a refusal takes the reaction away again. A deleted message shows none.
   */
  /** `m` with its text so far while it is an AI reply still streaming. */
  #withStream(
    m: Message,
    streamed: Map<string, { base: Message; text: string; shown: Message }>,
  ): Message {
    const text = isStreaming(m) ? this.#handle.streamed(m.id) : undefined;
    if (text === undefined || text === m.text) return m;
    const before = this.#streamed.get(m.id);
    const shown = before?.base === m && before.text === text ? before.shown : { ...m, text };
    streamed.set(m.id, { base: m, text, shown });
    return shown;
  }

  #withReactions(
    m: Message,
    overlaid: Map<string, { base: Message; sig: string; shown: Message }>,
  ): Message {
    const me = this.#handle.userId();
    if (me === null || m.deletedAt !== null || this.#reactions.size === 0) return m;
    const sent = this.#keyOf.get(m.id);
    // In queue order (see #read), never by the time in a write id: the device's clock may
    // step back between two reactions.
    const mine = [...this.#reactions.values()].filter((r) =>
      typeof r.message === "string"
        ? r.message === m.id
        : sent !== undefined && r.message.clientMessageId === sent,
    );
    if (mine.length === 0) return m;
    const sig = `${me}|${mine.map((r) => `${r.writeId}:${r.added}`).join(",")}`;
    const before = this.#overlaid.get(m.id);
    if (before !== undefined && before.base === m && before.sig === sig) {
      overlaid.set(m.id, before);
      return before.shown;
    }
    let reactions = m.reactions;
    for (const r of mine) {
      const has = reactions.some((x) => x.userId === me && x.kind === r.kind);
      if (r.added && !has)
        reactions = [...reactions, { kind: r.kind, userId: me, createdAt: r.createdAt }];
      else if (!r.added && has)
        reactions = reactions.filter((x) => !(x.userId === me && x.kind === r.kind));
    }
    const shown = reactions === m.reactions ? m : { ...m, reactions };
    overlaid.set(m.id, { base: m, sig, shown });
    return shown;
  }

  /**
   * `m` quoting the newest quote known of its parent: its own, the one the handle learned
   * from the parent's changes, or the parent itself when shown, which is the most current.
   */
  #withQuote<T extends Message | LocalMessage>(
    m: T,
    key: string,
    requoted: Map<
      string,
      { base: Message | LocalMessage; quote: MessageParent; shown: Message | LocalMessage }
    >,
  ): T {
    const id = m.parentMessageId;
    // A deleted reply keeps its parentMessageId but quotes nothing.
    if (!id || ("deletedAt" in m && m.deletedAt !== null)) return m;
    const shown = this.#messages.get(id);
    let quote: MessageParent | null = m.parent;
    const known = this.#handle.quote(id);
    if (isNewerQuote(known, quote)) quote = known ?? null;
    const own = shown === undefined ? undefined : quoteOf(shown);
    if (isNewerQuote(own, quote)) quote = own ?? null;
    // A parent you edited, the server not answered yet, quotes the edit already.
    const edits =
      quote !== null && !quote.unavailable && quote.deletedAt === null ? this.#editsOf(id) : [];
    const text = edits.reduce<string | undefined>(
      (t, e) => (e.edit.text !== undefined ? e.edit.text : t),
      undefined,
    );
    if (quote !== null && !quote.unavailable && edits.length > 0)
      quote = {
        ...quote,
        text: text === undefined ? quote.text : cutQuoteText(text),
        editedAt: edits[edits.length - 1]?.createdAt ?? quote.editedAt,
      };
    // A parent you deleted, the server not answered yet, quotes as deleted already.
    const deleting = quote !== null && !quote.unavailable && quote.deletedAt === null;
    const d = deleting ? this.#deleteOf(id) : undefined;
    if (quote !== null && !quote.unavailable && d !== undefined)
      quote = {
        ...quote,
        type: "text",
        customType: null,
        text: null,
        attachments: [],
        deletedAt: d.createdAt,
      };
    if (quote === m.parent || quote === null) return m;
    const before = this.#requoted.get(key);
    if (
      before !== undefined &&
      before.base === m &&
      !isNewerQuote(quote, before.quote) &&
      !isNewerQuote(before.quote, quote) &&
      deletedAtOf(quote) === deletedAtOf(before.quote) &&
      editedAtOf(quote) === editedAtOf(before.quote) &&
      quoteTextOf(quote) === quoteTextOf(before.quote)
    ) {
      requoted.set(key, before);
      return before.shown as T;
    }
    const next = { ...m, parent: quote };
    requoted.set(key, { base: m, quote, shown: next });
    return next;
  }

  #set(patch: Partial<ConversationSnapshot>) {
    this.#snapshot = { ...this.#snapshot, ...patch };
    this.#state.changed();
  }

  #build(): ConversationSnapshot {
    const rows = new Map<string, MessageItem>();
    const items: MessageItem[] = [];
    const overlaid = new Map<string, { base: Message; sig: string; shown: Message }>();
    const tombstoned = new Map<string, { base: Message; shown: Message }>();
    const edited = new Map<
      string,
      { base: Message | LocalMessage; sig: string; shown: Message | LocalMessage }
    >();
    const requoted = new Map<
      string,
      { base: Message | LocalMessage; quote: MessageParent; shown: Message | LocalMessage }
    >();
    const streamed = new Map<string, { base: Message; text: string; shown: Message }>();
    const stored = [...this.#messages.values()]
      .filter((m) => this.#shows(m.seq))
      .sort((a, b) => a.seq - b.seq);
    let target: JumpTarget | null = null;
    // Your queued sends show at the newest messages only: those queued or on the wire at
    // the end, as the server stores them; a failed one where it was sent, after the
    // message it followed then, so messages that come later show below it.
    const locals =
      this.#place.kind === "latest"
        ? [...this.#local.values()].filter((l) => !this.#deletedSend(l.clientMessageId))
        : [];
    const placed = locals
      .filter((l) => l.status === "failed" && typeof l.afterSeq === "number")
      .sort((a, b) => (a.afterSeq ?? 0) - (b.afterSeq ?? 0));
    const trailing = locals.filter((l) => !placed.includes(l));
    let shownPlaced = 0;
    const pushLocal = (queued: LocalMessage) => {
      const key = queued.clientMessageId;
      const local = this.#withQuote(
        this.#withEdits(queued, `l:${key}`, this.#editsOf(key, true), edited),
        `l:${key}`,
        requoted,
      );
      const before = this.#rows.get(key);
      const row: MessageItem =
        before?.kind === "local" && before.local === local
          ? before
          : { kind: "local", key, local, status: local.status };
      rows.set(key, row);
      items.push(row);
    };
    /** Shows the failed sends placed before the message `seq`, not shown yet. */
    const showPlacedBefore = (seq: number) => {
      for (const l of placed.slice(shownPlaced)) {
        if ((l.afterSeq ?? 0) >= seq) return;
        pushLocal(l);
        shownPlaced++;
      }
    };
    for (const message of stored) {
      showPlacedBefore(message.seq);
      const sent = this.#keyOf.get(message.id);
      // A message with the clientMessageId of a send still on its way may be that send,
      // stored before its reply came (its push or a read was first): it shows once
      // message.sent says which message the send became. clientMessageIds are unique per
      // sender only, so another member's message with the same one shows then, as itself.
      // A message already shown as itself is no such send, and never leaves the list.
      const waiting = this.#local.get(message.clientMessageId);
      if (
        sent === undefined &&
        waiting !== undefined &&
        waiting.status !== "failed" &&
        !this.#shownAsItself.has(message.id)
      )
        continue;
      if (sent === undefined) this.#shownAsItself.add(message.id);
      const key = sent ?? message.id;
      const status = this.#handle.status(message);
      const shown = this.#withReactions(
        this.#withQuote(
          this.#withDelete(
            this.#withEdits(
              this.#withStream(message, streamed),
              `m:${message.id}`,
              this.#editsOf(message.id),
              edited,
            ),
            tombstoned,
          ),
          `m:${message.id}`,
          requoted,
        ),
        overlaid,
      );
      const before = this.#rows.get(key);
      const row: MessageItem =
        before?.kind === "stored" && before.message === shown && before.status === status
          ? before
          : { kind: "stored", key, message: shown, status };
      rows.set(key, row);
      items.push(row);
      if (message.id === this.#targetId) {
        const before = this.#snapshot.target;
        target =
          before?.key === key && before.messageId === message.id
            ? before
            : { key, messageId: message.id };
      }
    }
    showPlacedBefore(Number.POSITIVE_INFINITY);
    for (const queued of trailing) pushLocal(queued);
    this.#overlaid = overlaid;
    this.#tombstoned = tombstoned;
    this.#edited = edited;
    this.#requoted = requoted;
    this.#streamed = streamed;
    const prev = this.#rows;
    this.#rows = rows;
    const same = items.length === prev.size && items.every((row) => prev.get(row.key) === row);
    const sameTyping =
      this.#typing.length === this.#snapshot.typing.length &&
      this.#typing.every((id, i) => this.#snapshot.typing[i] === id);
    // A snapshot whose parts all held is the same object, so a UI renders nothing.
    const next: ConversationSnapshot = {
      ...this.#snapshot,
      messages: same ? this.#snapshot.messages : items,
      typing: sameTyping ? this.#snapshot.typing : this.#typing,
      // A new array only when a status changed.
      agents: this.#handle.agentStatuses(),
      target,
    };
    const changed = (Object.keys(next) as (keyof ConversationSnapshot)[]).some(
      (k) => next[k] !== this.#built?.[k],
    );
    if (changed || this.#built === null) this.#built = next;
    this.#snapshot = this.#built;
    return this.#built;
  }
}

/**
 * Puts what a read of the queue returned into `pending`, in the queue's order: an entry
 * whose event came during the read is as that event left it (gone, or as it changed), and
 * those queued since the read follow. True when anything was read.
 */
function mergeRead<T extends { writeId: string }>(
  pending: Map<string, T>,
  seen: Map<string, number>,
  read: readonly T[],
  tick: number,
): boolean {
  if (read.length === 0) return false;
  const now = new Map(pending);
  pending.clear();
  for (const r of read) {
    if ((seen.get(r.writeId) ?? 0) <= tick) pending.set(r.writeId, r);
    else {
      const later = now.get(r.writeId);
      if (later !== undefined) pending.set(r.writeId, later);
    }
    now.delete(r.writeId);
  }
  for (const [id, r] of now) pending.set(id, r);
  return true;
}

const deletedAtOf = (p: MessageParent): string | null => (p.unavailable ? null : p.deletedAt);

const editedAtOf = (p: MessageParent): string | null => (p.unavailable ? null : p.editedAt);

const quoteTextOf = (p: MessageParent): string | null => (p.unavailable ? null : p.text);
