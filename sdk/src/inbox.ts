// The signed-in user's inbox, kept current. `inbox.updated` events change it
// while the socket is up; after every connect it syncs from its inbox_seq over REST, so
// what changed while the device was away arrives without a full reload.
//
// Every change to the user's inbox takes the user's next inbox_seq, and events carry it,
// so the inbox knows the highest number up to which it has every change. An event that
// skips a number means one was missed or is still in flight: after a short wait for it,
// the inbox syncs. Events and sync pages can arrive in any order and more than once; of
// two copies of an entry, the one with the higher inbox_seq wins.

import { activityMicros, newestFirst } from "./activity.js";
import type { ChatClient, LocalMessage } from "./client.js";
import type { components } from "./gen/openapi.js";
import { retryWhileConnected } from "./http.js";
import {
  counted,
  type Mark,
  type MarkAsk,
  ownMember,
  readTo,
  shows,
  withMarks,
} from "./inbox-marks.js";
import { madeAt, type OwnWrite, unhidden, withWrites } from "./inbox-writes.js";
import { notify } from "./listeners.js";
import { query } from "./query.js";
import { type LoadStatus, type ReadableState, RepeatedRead, State } from "./state.js";
import {
  type Conversation,
  type Member,
  type Message,
  toConversation,
  toMember,
  toMessage,
} from "./types.js";
import { type UnreadCounts, UnreadTotals } from "./unread.js";
import { isMessage, type Outcome, type QueuedMark, type QueuedReadAll } from "./write-queue.js";

type S = components["schemas"];

/** How long a skipped inbox_seq may stay missing before the inbox syncs. */
const GAP_WAIT_MS = 500;

/** The `inbox.updated` frame's payload (`Core.Domain.Inbox.inbox_update`). */
export interface WireInboxUpdate {
  conversation_id: string;
  inbox_seq: number;
  epoch: string;
  last_activity_at: string;
  member: S["Member"];
  last_message?: S["Message"];
  /** The conversation as the user sees it, after a change of its state, expiry or metadata. */
  conversation?: S["Conversation"];
}

/**
 * One conversation of the inbox, as the signed-in user sees it. Your own member is always
 * current. The other members' read and delivery receipts follow `member.read` and
 * `member.delivered` events while connected, and a member's own latest message, which
 * marks it read and delivered for them; a receipt sent while this device was offline
 * shows at the entry's next change, or open the conversation for an exact view.
 */
export interface InboxEntry {
  conversation: Conversation;
  /** Your change number of the entry's latest change; the higher of two copies is current. */
  inboxSeq: number;
  /**
   * The latest message the user can see, or the creation; the inbox lists newest first.
   * While a send of yours waits (`pending`), when you sent it, by this device's clock.
   */
  lastActivityAt: string;
  /**
   * Your newest send to the conversation the server has not stored yet, `queued`,
   * `sending` or `failed`: show it as the preview in place of `conversation.lastMessage`.
   * A failed one shows until a newer message arrives. Absent when there is none, and in
   * entries a store holds.
   */
  pending?: LocalMessage;
}

/**
 * Where the inbox stands. `idle`: sync() was not called. `loading`: the first sync runs.
 * `ready`: `entries` is the inbox; `error` may still hold why the latest sync failed.
 * `error`: the first sync failed; sync() tries again.
 */
export type InboxStatus = LoadStatus;

/** The inbox as a UI shows it (`inbox.state`). */
export interface InboxSnapshot {
  status: InboxStatus;
  /** Why the latest sync failed, or null. */
  error: unknown;
  /** As `entries()` lists them. */
  entries: readonly InboxEntry[];
  /** The message requests waiting for the user, as `entries({ status: "pending" })` lists them. */
  requests: readonly InboxEntry[];
}

/** The time of a write no run saw being queued: it lists by nothing it did. */
const EPOCH = new Date(0).toISOString();

type Listener = (entry: InboxEntry) => void;
type RemovedListener = (conversationId: string) => void;

type InboxClient = Pick<
  ChatClient,
  "rest" | "state" | "connection" | "ack" | "presence" | "waitOnConnection"
> &
  Partial<
    Pick<
      ChatClient,
      "queuedMarks" | "queuedOwnWrites" | "store" | "storeOwned" | "reportStoreError" | "signedOut"
    >
  >;

export class Inbox {
  readonly #client: InboxClient;
  readonly #entries = new Map<string, InboxEntry>();
  readonly #listeners = new Set<Listener>();
  readonly #removedListeners = new Set<RemovedListener>();
  /** Every change up to this inbox_seq is applied; null before the first sync. */
  #seq: number | null = null;
  /** The history #seq belongs to; a different one means the service's data was replaced. */
  #epoch: string | null = null;
  /** Events past a skipped inbox_seq, by inbox_seq, until the gap closes. */
  readonly #ahead = new Map<number, WireInboxUpdate>();
  #gapTimer: ReturnType<typeof setTimeout> | null = null;
  /** The inbox_seq the gap timer waits for. */
  #gapFor: number | null = null;
  /** The inbox_seq of the event for a conversation not held that last started a sync. */
  #syncedFor: number | null = null;
  /** The sync retrying on a connection, which later gaps on it wait for instead of starting another. */
  #resyncing: Resync | null = null;
  #started = false;
  /** The sync, shared by concurrent calls, and its status. */
  readonly #load = new RepeatedRead(
    () => this.#syncPass(),
    () => this.#state.changed(),
    () => {
      this.#shown = null;
    },
  );
  #snapshot: InboxSnapshot | null = null;
  #listed: readonly InboxEntry[] = [];
  #requests: readonly InboxEntry[] = [];
  /** The first sync start() began, shared by later calls until it settles. */
  #starting: Promise<void> | null = null;
  /** Cached promise for Suspense bindings (`shown()`); cleared only when a new first sync starts. */
  #shown: Promise<void> | null = null;
  readonly #state = new State<InboxSnapshot>(() => this.#snap());
  readonly #unread: UnreadTotals;
  /** Your queued reads and unread marks, by write id in queue order (inbox-marks.ts). */
  readonly #marks = new ByConversation<Mark>();
  /** Your queued sends and edits (failed ones too) and deletes, by write id in queue order (inbox-writes.ts). */
  readonly #writes = new ByConversation<OwnWrite>();
  /** When this run first saw each of those writes, for one whose id holds no time. */
  readonly #seen = new Map<string, string>();
  /** When this run last retried each of those sends: it shows as sent then. */
  readonly #retriedAt = new Map<string, string>();
  /** Each entry as shown with its marks and writes, kept while none changes so it keeps its identity. */
  readonly #shownEntries = new Map<
    string,
    { held: InboxEntry; markRev: number; writeRev: number; shown: InboxEntry }
  >();
  /** Syncs begun, so a mark the server applied before one began stops showing after it. */
  #syncsBegun = 0;
  /**
   * What marks changed in the totals before the inbox held the server's answer to them,
   * kept until a totals read begun after that answer counts it (#hold).
   */
  #uncounted: { delta: UnreadCounts; countedAfter: number }[] = [];
  /** The marks and writes a previous run left queued, read before the first sync shows any entry. */
  #seeding: Promise<void> | null = null;
  /**
   * The writes that left the queue, applied or not, while the seeding read it: the list it
   * read may still name them, and a mark seeded from it would never leave.
   */
  #leftWhileSeeding: Set<string> | null = null;
  /**
   * Whether the inbox a store held shows: it resolves once the store was read, true when
   * it held entries. Null before the first sync().
   */
  #stored: Promise<boolean> | null = null;
  /** Conversations whose entries changed since the store last saved the inbox. */
  readonly #unsaved = new Set<string>();
  /** Conversations whose entries left since the store last saved the inbox. */
  readonly #unsavedGone = new Set<string>();
  /** Whether the whole inbox was read again since the store last saved it. */
  #unsavedReset = false;
  #saveQueued = false;
  /** The store's latest save of the inbox; each starts after the one before. */
  #saving: Promise<void> = Promise.resolve();
  /**
   * A save failed, so the store may lack its change: only a save of the whole inbox makes
   * it right again, and a later partial one would mark the store current past the change.
   */
  #saveFailed = false;
  /**
   * Whether a sync ended: until then a ready inbox shows only what the store held, and
   * start() after a failed first sync syncs again.
   */
  #synced = false;

  /** @internal Created by ChatClient.inbox. */
  constructor(client: InboxClient) {
    this.#client = client;
    this.#unread = new UnreadTotals(client, (through) => this.#marksDelta(through));
  }

  /**
   * The user's unread totals for a badge, as the server counts them: unread messages,
   * unread conversations (a conversation marked unread included) and unread mentions, over
   * the conversations the inbox shows and the user has not muted. Call
   * `inbox.unread.start()` once; they are read again after every reconnect and shortly
   * after the inbox changes, whether or not the inbox itself is synced.
   */
  get unread(): UnreadTotals {
    return this.#unread;
  }

  /** Every change up to this inbox_seq is applied; null before the first sync. */
  get inboxSeq(): number | null {
    return this.#seq;
  }

  /**
   * The entries, newest activity first. Entries the user hid, and archived conversations,
   * are left out unless `includeHidden` is true, as the server's list does. Each
   * conversation's own member carries its unread count. A deleted conversation, and a
   * group you left or were removed from, leave the inbox (`removed`). Message requests
   * waiting for the user are not in the inbox: `status` `pending` lists them instead, and
   * `declined` the ones the user declined.
   */
  entries(
    opts: { includeHidden?: boolean; status?: "accepted" | "pending" | "declined" } = {},
  ): InboxEntry[] {
    const status = opts.status ?? "accepted";
    const shown: InboxEntry[] = [];
    for (const held of this.#entries.values()) {
      const e = this.#withMarks(held);
      const own = ownMember(e);
      if (
        (own?.status ?? "accepted") === status &&
        (opts.includeHidden || (!own?.hidden && e.conversation.state !== "archived"))
      ) {
        shown.push(e);
      }
    }
    return newestFirst(shown);
  }

  /**
   * Follows the presence of the other members of the newest `rows` entries (20 unless
   * given, at most 100) until the returned function is called, as the inbox changes: call
   * it when the inbox screen opens, with about as many rows as it shows, and the function
   * when it closes. Read each member's presence with `client.presence`.
   */
  followPresence(rows = 20): () => void {
    const count = Math.min(Math.max(rows, 0), 100);
    let ids = "";
    let stop = () => {};
    let following = true;
    let queued = false;
    const refresh = () => {
      const others = this.#state
        .get()
        .entries.slice(0, count)
        .flatMap((e) => {
          const own = ownMember(e);
          return e.conversation.members.filter((m) => m !== own).map((m) => m.userId);
        });
      const next = JSON.stringify([...new Set(others)].sort());
      if (next === ids) return;
      ids = next;
      // The new list is followed before the old one stops, so users on both stay followed.
      const previous = stop;
      stop = this.#client.presence.follow(others);
      previous();
    };
    refresh();
    // A sync changes many entries at once: the list is read again once after them, not
    // once per entry, which would sort the whole inbox for each. It is read from the
    // state's snapshot, which a UI showing the inbox then reads without sorting it again.
    const later = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (following) refresh();
      });
    };
    const offChanged = this.on("changed", later);
    const offRemoved = this.on("removed", later);
    return () => {
      following = false;
      offChanged();
      offRemoved();
      stop();
    };
  }

  /**
   * The inbox kept current for a UI: its status and its entries as `entries()` lists them.
   * The same snapshot until the inbox changes, and an entry that did not change keeps its
   * identity. Call `sync()` once to start keeping the inbox current.
   */
  get state(): ReadableState<InboxSnapshot> {
    return this.#state;
  }

  #snap(): InboxSnapshot {
    const listed = this.entries();
    const same = sameEntries(listed, this.#listed);
    if (!same) this.#listed = listed;
    const requests = this.entries({ status: "pending" });
    const sameRequests = sameEntries(requests, this.#requests);
    if (!sameRequests) this.#requests = requests;
    const prev = this.#snapshot;
    if (
      prev &&
      same &&
      sameRequests &&
      prev.status === this.#load.status &&
      prev.error === this.#load.error
    )
      return prev;
    this.#snapshot = {
      status: this.#load.status,
      error: this.#load.error,
      entries: this.#listed,
      requests: this.#requests,
    };
    return this.#snapshot;
  }

  /** One entry, or undefined when the inbox does not hold it. */
  get(conversationId: string): InboxEntry | undefined {
    const held = this.#entries.get(conversationId);
    return held && this.#withMarks(held);
  }

  /**
   * `changed` reports each entry that changed, after the inbox holds the change.
   * `removed` reports the id of each entry the inbox no longer holds: a deleted
   * conversation, or after a sync that read the whole inbox again (as after a
   * restore of the service's data), the entries it did not bring back. Both return a
   * function that stops the listener.
   */
  on(event: "changed", fn: Listener): () => void;
  on(event: "removed", fn: RemovedListener): () => void;
  on(event: "changed" | "removed", fn: Listener | RemovedListener): () => void {
    const set = (event === "changed" ? this.#listeners : this.#removedListeners) as Set<
      Listener | RemovedListener
    >;
    set.add(fn);
    return () => set.delete(fn);
  }

  /**
   * Starts keeping the inbox current, for a UI that shows it: the first call syncs, later
   * calls share that sync until it settles, and a call after a failed one syncs again.
   * Once the inbox is ready it resolves at once. Never rejects: a failure is in `state`.
   */
  start(): Promise<void> {
    if (this.#starting !== null && this.#load.status !== "error")
      return this.#shown ?? this.#starting;
    // Ready with only what the store held, after a failed first sync: this call syncs again.
    if (this.#load.status === "ready" && (this.#synced || this.#load.running !== null)) {
      this.#shown ??= Promise.resolve();
      return this.#shown;
    }
    // A sync the app started shares its result; sync() would queue a second one after it.
    const run: Promise<void> = (this.#load.running ?? this.sync())
      .catch(() => undefined)
      .finally(() => {
        if (this.#starting === run) this.#starting = null;
      });
    this.#starting = run;
    // The inbox the store held shows before the network answers, offline too.
    const stored = this.#stored ?? Promise.resolve(false);
    this.#shown = stored.then((shown) => (shown ? undefined : run));
    return this.#shown;
  }

  /**
   * Starts the first sync if not yet started, and resolves once the inbox is ready or its
   * first sync failed. Keeps returning the same promise until a new first sync starts
   * (`start()` after a failure), so Suspense bindings can pass it directly to `use()`.
   */
  shown(): Promise<void> {
    if (this.#load.status === "idle") return this.start();
    if (this.#shown !== null) return this.#shown;
    if (this.#load.status === "loading") return this.start();
    this.#shown = Promise.resolve();
    return this.#shown;
  }

  /**
   * Reads what changed since the inbox_seq (everything, the first time) and starts keeping
   * the inbox current: from then on it applies `inbox.updated` events, syncs when they
   * skip a number, and syncs again after every reconnect. Those syncs retry with backoff
   * while the connection stays up. Concurrent calls share one sync.
   */
  sync(): Promise<void> {
    if (!this.#started) {
      this.#leftWhileSeeding = new Set();
      this.#stored = this.#seedStore();
      this.#seeding = Promise.all([this.#seedMarks(), this.#stored]).then(() => undefined);
    }
    this.#started = true;
    return this.#load.run();
  }

  /**
   * Shows the inbox the store held, before the first sync lands, and resolves with whether
   * it held entries. A whole inbox carries on from its inbox_seq; one the store's bound
   * left entries out of shows them until the first sync reads the whole inbox again.
   */
  async #seedStore(): Promise<boolean> {
    const store = this.#client.store;
    if (store?.inbox === undefined || this.#client.storeOwned === undefined) return false;
    try {
      // After signOut() the store is cleared, or about to be: nothing of it shows.
      if (!(await this.#client.storeOwned()) || this.#client.signedOut) return false;
      const held = await store.inbox();
      // A deferred store whose store has no inbox() answers undefined.
      if (!held || this.#entries.size > 0) return false;
      for (const e of held.entries) this.#entries.set(e.conversation.id, e);
      if (held.complete && held.inboxSeq !== null) {
        this.#seq = held.inboxSeq;
        this.#epoch = held.epoch;
      }
      if (held.entries.length === 0) return false;
      this.#load.show();
      this.#state.changed();
      // The totals count your queued reads and unread marks over the entries held: a mark
      // seeded before these entries counted nothing until now.
      this.#unread.marksChanged();
      for (const e of held.entries) {
        const shown = this.#withMarks(e);
        notify(this.#listeners, shown);
      }
      return true;
    } catch (e) {
      this.#client.reportStoreError?.(e);
      return false;
    }
  }

  /**
   * Saves what changed in the inbox, once per burst of changes: the entries as the server
   * sent them, and the inbox_seq they are current up to.
   */
  #save() {
    const store = this.#client.store;
    if (store?.saveInbox === undefined || this.#saveQueued) return;
    this.#saveQueued = true;
    queueMicrotask(() => {
      this.#saveQueued = false;
      const reset = this.#unsavedReset;
      const ids = reset ? [...this.#entries.keys()] : [...this.#unsaved];
      const change = {
        reset,
        put: ids.flatMap((id) => this.#entries.get(id) ?? []),
        remove: reset ? [] : [...this.#unsavedGone],
        inboxSeq: this.#seq,
        epoch: this.#epoch,
      };
      this.#unsavedReset = false;
      this.#unsaved.clear();
      this.#unsavedGone.clear();
      this.#saving = this.#saving.then(async () => {
        if (this.#saveFailed && !change.reset) return;
        try {
          // After signOut() the store is cleared, or about to be, for the next user.
          if (!(await this.#client.storeOwned?.()) || this.#client.signedOut) return;
          await store.saveInbox?.(change);
          if (change.reset) this.#saveFailed = false;
        } catch (e) {
          this.#saveFailed = true;
          this.#unsavedReset = true;
          this.#client.reportStoreError?.(e);
        }
      });
    });
  }

  /**
   * Shows the reads, unread marks, sends, edits and deletes a previous run of the app left
   * queued, before the first sync lands, so the entries never show them undone.
   */
  async #seedMarks() {
    const [queued, writes] = await Promise.all([
      this.#client.queuedMarks?.().catch(() => []) ?? [],
      this.#client.queuedOwnWrites?.().catch(() => []) ?? [],
    ]);
    const left = this.#leftWhileSeeding;
    this.#leftWhileSeeding = null;
    for (const w of queued) {
      if (left?.has(w.id)) continue;
      if (w.kind === "readAll") this.readAllQueued(w);
      else if (!this.#marks.has(w.id)) this.markQueued(w);
    }
    for (const w of writes) if (!this.#writes.has(w.id) && !left?.has(w.id)) this.#writeQueued(w);
  }

  /**
   * @internal One of your sends, edits or deletes was queued or changed state: the inbox
   * shows it on its entry until the server stores it, then shows what the server answered.
   */
  writeChanged(w: OwnWrite, outcome: Outcome) {
    switch (outcome.kind) {
      case "succeeded": {
        // The entry changes once: to the server's answer when it is the latest message.
        const had = this.#forget(w);
        if (!(isMessage(outcome.result) && this.#own(outcome.result, w.kind === "send")) && had)
          this.#writesChanged(w.conversationId);
        return;
      }
      case "refused":
        // A refused send stays, failed, until retried or discarded; a refused edit stays
        // in the queue but no longer shows; a refused delete leaves.
        if (w.kind === "delete") this.#writeLeft(w);
        else this.#writeQueued(w);
        return;
      case "merged":
      case "dropped":
      case "cancelled":
      case "discarded":
        this.#writeLeft(w);
        return;
      case "retried":
        // A write retried keeps its place in the queue, so edits still apply in the order
        // the server applies them; a send shows as sent now.
        this.#retriedAt.set(w.id, new Date().toISOString());
        this.#writeQueued(w);
        return;
      default:
        this.#writeQueued(w);
    }
  }

  /**
   * Holds a write in its place in the queue. A failed edit stays held, unshown, so that a
   * retry shows it in its place again, before the edits made after it.
   */
  #writeQueued(w: OwnWrite) {
    if (w.kind === "delete" && w.state === "failed") {
      this.#writeLeft(w);
      return;
    }
    if (!this.#seen.has(w.id)) this.#seen.set(w.id, new Date().toISOString());
    this.#writes.set(w.id, w);
    this.#writesChanged(w.conversationId);
  }

  #writeLeft(w: OwnWrite) {
    if (this.#forget(w)) this.#writesChanged(w.conversationId);
  }

  /** Stops holding a write that left the queue; whether the inbox held it. */
  #forget(w: OwnWrite): boolean {
    this.#leftWhileSeeding?.add(w.id);
    this.#seen.delete(w.id);
    this.#retriedAt.delete(w.id);
    return this.#writes.delete(w.id);
  }

  /**
   * When a write was made: when this run last retried it, or else from its id, or when
   * this run first saw it.
   */
  #madeAt = (w: OwnWrite): string =>
    this.#retriedAt.get(w.id) ?? madeAt(w.id, this.#seen.get(w.id) ?? EPOCH);

  /** The writes of one conversation, in queue order. */
  #writesOf(conversationId: string): OwnWrite[] {
    return this.#writes.of(conversationId);
  }

  /** The writes of a conversation changed: its entry shows it, and so does `changed`. */
  #writesChanged(conversationId: string) {
    const held = this.#entries.get(conversationId);
    if (!held) return;
    if (this.#listeners.size === 0) {
      this.#state.changed();
      return;
    }
    const prev = this.#shownEntries.get(conversationId)?.shown;
    const shown = this.#withMarks(held);
    if (shown !== prev) {
      this.#state.changed();
      notify(this.#listeners, shown);
    }
  }

  /**
   * The server stored a send, edit or delete of yours and answered with the message: the
   * entry holds it at once when it is the latest, as the event that follows will. That
   * event, or a sync, replaces it with the server's entry. Only a send makes a new latest
   * message; an edit or delete changes the latest only when it is about it. Whether the
   * entry took it.
   */
  #own(m: Message, sent: boolean): boolean {
    const held = this.#entries.get(m.conversationId);
    const c = held?.conversation;
    if (!held || !c) return false;
    const latest = c.lastMessage;
    const newer = sent && m.seq > (latest?.seq ?? 0);
    if (!newer && !(latest?.id === m.id && m.version > latest.version)) return false;
    // A send shows a conversation you hid again, as Core clears the sender's hidden flag.
    const base = newer ? unhidden(held) : held;
    this.#put(
      withSenderReceipts({
        ...base,
        conversation: {
          ...base.conversation,
          lastMessage: m,
          lastSeq: Math.max(c.lastSeq, m.seq),
          version: Math.max(c.version, m.version),
        },
        lastActivityAt:
          newer && activityMicros(m.createdAt) > activityMicros(held.lastActivityAt)
            ? m.createdAt
            : held.lastActivityAt,
      }),
    );
    return true;
  }

  /**
   * @internal A read, an unread mark, a membership change, or an accept or decline was
   * queued, or changed state; the inbox shows it.
   */
  markQueued(w: QueuedMark) {
    if (w.state === "failed") return;
    if (this.#marks.get(w.id)?.state === "applied") return;
    this.#marks.set(w.id, { ...markOf(w), state: "queued" });
    this.#marksChanged(w.conversationId);
  }

  /**
   * @internal The server applied a change of your member; `member` is your member after it.
   * It shows until the inbox holds an entry that shows it, or a sync begun after it ends.
   */
  markApplied(w: QueuedMark, member: Member) {
    this.#leftWhileSeeding?.add(w.id);
    const mark = this.#marks.get(w.id);
    if (mark === undefined) return;
    const applied =
      w.kind === "read" ? member.readSeq : w.kind === "unread" ? member.unreadFromSeq : 0;
    // Before the inbox started it holds no entry, and its first sync reads the answer: a
    // mark kept until then would never leave.
    if (applied === null || !this.#started) {
      this.markGone(w);
      return;
    }
    const held = this.#entries.get(w.conversationId);
    this.#marks.set(w.id, {
      ...markOf(w),
      state: "applied",
      applied,
      member,
      heldSeq: held?.inboxSeq ?? Number.MAX_SAFE_INTEGER,
      countedAfter: this.#unread.readsBegun,
      syncedAfter: this.#syncsBegun,
    });
    this.#unread.markApplied();
    if (held) this.#dropShownHolding(held);
    this.#marksChanged(w.conversationId);
  }

  /** @internal A change of your member left the queue unapplied: refused or discarded. */
  markGone(w: QueuedMark) {
    this.#leftWhileSeeding?.add(w.id);
    if (this.#marks.delete(w.id)) this.#marksChanged(w.conversationId);
  }

  /**
   * @internal What a read of every conversation shows read while it waits: each entry the
   * server's mark_all_read would change, as the inbox shows it now (an accepted
   * conversation, active or frozen, not hidden, with something unread or marked), with the
   * seq of the latest message the server's read will reach.
   */
  readAllTargets(): Record<string, number> {
    const upTo: Record<string, number> = {};
    for (const held of this.#entries.values()) {
      const e = this.#withMarks(held);
      const own = ownMember(e);
      const c = e.conversation;
      if (own?.status !== "accepted" || own.hidden === true) continue;
      if (c.state !== "active" && c.state !== "frozen") continue;
      const last = Math.max(c.lastSeq, c.lastMessage?.seq ?? 0);
      const unread =
        own.readSeq < last ||
        own.unreadFromSeq !== null ||
        (own.unreadCount ?? 0) > 0 ||
        (own.mentionCount ?? 0) > 0;
      if (!unread) continue;
      // The server's read never names a shadowed message (mark_all_read), so it stops
      // short of a shadowed latest message of yours, and of any past the latest you hold:
      // the entry shows the read once its receipt reaches what the server will read.
      const latest = c.lastMessage;
      upTo[c.id] =
        latest === null ? last : latest.moderation === "shadowed" ? own.readSeq : latest.seq;
    }
    return upTo;
  }

  /** @internal A read of every conversation was queued, or changed state; the inbox shows it. */
  readAllQueued(w: QueuedReadAll) {
    if (w.state === "failed") return;
    const changed: string[] = [];
    for (const [conversationId, seq] of Object.entries(w.upTo)) {
      const id = readAllMark(w.id, conversationId);
      if (this.#marks.get(id)?.state === "applied") continue;
      this.#marks.set(id, { conversationId, kind: "readAll", seq, state: "queued" });
      changed.push(conversationId);
    }
    if (changed.length > 0) this.#marksChangedMany(changed);
  }

  /**
   * @internal The server read every conversation and answered with your unread totals:
   * they show at once, and each entry shows read until the inbox holds an entry that shows
   * it, or a sync begun after it ends.
   */
  readAllApplied(w: QueuedReadAll, counts: UnreadCounts) {
    this.#leftWhileSeeding?.add(w.id);
    const changed: string[] = [];
    for (const [conversationId, seq] of Object.entries(w.upTo)) {
      const id = readAllMark(w.id, conversationId);
      const mark = this.#marks.get(id);
      if (mark === undefined) continue;
      const held = this.#entries.get(conversationId);
      const own = held && ownMember(held);
      // Before the inbox started its first sync reads the answer: a mark kept until then
      // would never leave.
      if (!this.#started || held === undefined || own === undefined) {
        this.#marks.delete(id);
        changed.push(conversationId);
        continue;
      }
      this.#marks.set(id, {
        conversationId,
        kind: "readAll",
        seq,
        state: "applied",
        applied: seq,
        member: own,
        heldSeq: held.inboxSeq,
        countedAfter: this.#unread.readsBegun,
        syncedAfter: this.#syncsBegun,
      });
      this.#dropShownHolding(held);
      changed.push(conversationId);
    }
    // After the marks, so the totals count them as applied before the answer was made.
    this.#unread.answered(counts);
    if (changed.length > 0) this.#marksChangedMany(changed);
  }

  /** @internal A read of every conversation left the queue unapplied: refused or discarded. */
  readAllGone(w: QueuedReadAll) {
    this.#leftWhileSeeding?.add(w.id);
    const changed: string[] = [];
    for (const conversationId of Object.keys(w.upTo)) {
      if (this.#marks.delete(readAllMark(w.id, conversationId))) changed.push(conversationId);
    }
    if (changed.length > 0) this.#marksChangedMany(changed);
  }

  /** The marks of one conversation, in queue order. */
  #marksOf(conversationId: string): Mark[] {
    return this.#marks.of(conversationId);
  }

  /** The entry as shown: with your queued reads, unread marks, sends, edits and deletes. */
  #withMarks(held: InboxEntry): InboxEntry {
    const id = held.conversation.id;
    const markRev = this.#marks.revision(id);
    const writeRev = this.#writes.revision(id);
    if (markRev === 0 && writeRev === 0) {
      // Nothing shows on it any more: the entry as shown before is not kept.
      this.#shownEntries.delete(id);
      return held;
    }
    const cached = this.#shownEntries.get(id);
    if (
      cached &&
      cached.held === held &&
      cached.markRev === markRev &&
      cached.writeRev === writeRev
    )
      return cached.shown;
    const marks = this.#marksOf(id);
    const writes = this.#writesOf(id);
    const shown = withWrites(withMarks(held, marks), writes, this.#madeAt);
    // An entry the marks leave as it was keeps its identity, so a UI does not render again.
    const same = cached && sameEntry(cached.shown, shown) ? cached.shown : shown;
    this.#shownEntries.set(id, { held, markRev, writeRev, shown: same });
    return same;
  }

  /** Stops showing the applied marks that the entry, as the server sent it, shows. */
  #dropShown(held: InboxEntry): boolean {
    let dropped = false;
    for (const [id, mark] of this.#marks.entriesOf(held.conversation.id))
      if (shows(held, mark)) {
        this.#marks.delete(id);
        dropped = true;
      }
    return dropped;
  }

  /** Drops applied marks `held` already shows, holding any totals delta they carried. */
  #dropShownHolding(held: InboxEntry) {
    if (!this.#marks.someOf(held.conversation.id, (m) => shows(held, m))) return;
    const before = this.#unread.readsBegun > 0 ? this.#markedDelta(held) : null;
    this.#dropShown(held);
    if (before !== null) this.#hold(before, this.#markedDelta(held));
  }

  /** The marks of a conversation changed: its entry and the totals show it. */
  #marksChanged(conversationId: string) {
    this.#unread.marksChanged();
    this.#writesChanged(conversationId);
  }

  /** The marks of several conversations changed in one step: notify totals and state once. */
  #marksChangedMany(conversationIds: Iterable<string>) {
    this.#unread.marksChanged();
    // Every entry as shown is made before any listener runs: a listener that reads the
    // inbox would otherwise make the next one first, and it would seem not to have changed.
    const changed: string[] = [];
    for (const conversationId of conversationIds) {
      const held = this.#entries.get(conversationId);
      if (!held) continue;
      if (this.#listeners.size === 0) {
        this.#state.changed();
        return;
      }
      const prev = this.#shownEntries.get(conversationId)?.shown;
      if (this.#withMarks(held) !== prev) changed.push(conversationId);
    }
    if (changed.length === 0) return;
    this.#state.changed();
    for (const conversationId of changed) {
      // A listener before it may have changed or removed it: it reports the entry as now.
      const held = this.#entries.get(conversationId);
      if (held) notify(this.#listeners, this.#withMarks(held));
    }
  }

  /**
   * What the marks change in the unread totals of the last read, which began after
   * `through` reads: each held entry as shown, less the entry with only the marks that read
   * counted already (applied before it began), and what the marks changed before the inbox
   * held the server's answer to them that no read counted yet.
   */
  #marksDelta(through: number): UnreadCounts {
    const delta = { messages: 0, conversations: 0, mentions: 0 };
    this.#uncounted = this.#uncounted.filter((u) => u.countedAfter > through);
    for (const u of this.#uncounted) addTo(delta, u.delta, 1);
    const now = Date.now();
    for (const id of this.#marks.conversations()) {
      const held = this.#entries.get(id);
      if (held) addTo(delta, this.#markedDelta(held, through, now), 1);
    }
    return delta;
  }

  /** What the marks of the entry's conversation change in the totals of the last read. */
  #markedDelta(
    held: InboxEntry,
    through = this.#unread.countedThrough,
    now = Date.now(),
  ): UnreadCounts {
    const marks = this.#marksOf(held.conversation.id);
    const read = marks.filter((m) => m.state === "applied" && m.countedAfter <= through);
    const delta = { messages: 0, conversations: 0, mentions: 0 };
    addTo(delta, counted(withMarks(held, marks), now), 1);
    addTo(delta, counted(withMarks(held, read), now), -1);
    return delta;
  }

  /**
   * Keeps the totals as they were while the inbox takes in the server's answer to a mark:
   * the totals read last may predate it, so the change the mark made, `before`, less what
   * the marks still change, `after`, counts until a read begun from now on ends.
   */
  #hold(before: UnreadCounts, after: UnreadCounts) {
    // No read begun yet: the first one counts the answer.
    if (this.#unread.readsBegun === 0) return;
    const delta = { messages: 0, conversations: 0, mentions: 0 };
    addTo(delta, before, 1);
    addTo(delta, after, -1);
    if (delta.messages === 0 && delta.conversations === 0 && delta.mentions === 0) return;
    const through = this.#unread.countedThrough;
    this.#uncounted = this.#uncounted.filter((u) => u.countedAfter > through);
    this.#uncounted.push({ delta, countedAfter: this.#unread.readsBegun });
  }

  /** @internal Called after every welcome. */
  catchUp() {
    this.#unread.catchUp();
    if (this.#started) void this.#resync();
  }

  /** @internal Called for every inbox.updated frame. */
  receive(u: WireInboxUpdate) {
    this.#unread.changed();
    if (!this.#started) return;
    this.#ahead.set(u.inbox_seq, u);
    this.#advance();
  }

  /** @internal Called for every member.read frame: another member's receipt, or yours. */
  receiveRead(r: { conversationId: string; userId: string; seq: number }) {
    const held = this.#entries.get(r.conversationId);
    if (!held?.conversation.members.some((m) => m.userId === r.userId && m.readSeq < r.seq)) return;
    const c = held.conversation;
    const last = Math.max(c.lastSeq, c.lastMessage?.seq ?? 0);
    // A read is a delivery too, so the delivery receipt is never behind the read receipt.
    // Your own read also changes what you have to read, as the server counts it.
    this.#put({
      ...held,
      conversation: {
        ...c,
        members: c.members.map((m) =>
          m.userId !== r.userId
            ? m
            : m.unreadCount !== null
              ? readTo(m, r.seq, last)
              : { ...m, readSeq: r.seq, deliveredSeq: Math.max(m.deliveredSeq, r.seq) },
        ),
      },
    });
  }

  /** @internal Called for every member.delivered frame: another member's receipt. */
  receiveDelivered(r: { conversationId: string; userId: string; seq: number }) {
    const held = this.#entries.get(r.conversationId);
    if (!held?.conversation.members.some((m) => m.userId === r.userId && m.deliveredSeq < r.seq))
      return;
    const c = held.conversation;
    this.#put({
      ...held,
      conversation: {
        ...c,
        members: c.members.map((m) => (m.userId === r.userId ? { ...m, deliveredSeq: r.seq } : m)),
      },
    });
  }

  /**
   * Applies one event to the entry it names. A stale one loses the merge. An event that
   * carries the conversation replaces the held one; a deleted conversation, or a group
   * that no longer lists you, leaves.
   */
  #apply(u: WireInboxUpdate) {
    const held = this.#entries.get(u.conversation_id);
    if (!held) return;
    if (u.conversation && gone(u.conversation)) {
      this.#remove(u.conversation_id);
      return;
    }
    if (u.conversation) {
      this.#merge({
        conversation: toConversation(u.conversation),
        inboxSeq: u.inbox_seq,
        lastActivityAt: u.last_activity_at,
      });
      return;
    }
    const member = toMember(u.member);
    const c = held.conversation;
    // The same key order as a sync entry, which sameEntry's JSON comparison relies on.
    this.#merge({
      conversation: {
        ...c,
        members: c.members.map((m) => (m.userId === member.userId ? member : m)),
        lastMessage: u.last_message ? toMessage(u.last_message) : null,
      },
      inboxSeq: u.inbox_seq,
      lastActivityAt: u.last_activity_at,
    });
  }

  /**
   * Applies the held events in inbox_seq order while no number is missing, and moves the
   * inbox_seq with them. An event for a conversation the inbox does not hold, such as a
   * new one, needs the whole entry, so it waits for a sync; one the last sync already
   * covered is dropped, since that sync read the entry as it was then or later.
   */
  #advance() {
    if (this.#seq !== null) {
      for (const [n, u] of [...this.#ahead].sort(([a], [b]) => a - b)) {
        // Numbers from another history say nothing about these: read the inbox again.
        if (u.epoch !== this.#epoch) {
          this.#ahead.clear();
          void this.#resync();
          return;
        }
        if (n > this.#seq + 1) break;
        if (this.#entries.has(u.conversation_id)) this.#apply(u);
        // A conversation deleted or left before the inbox held it needs nothing.
        else if (n > this.#seq && !(u.conversation && gone(u.conversation))) {
          // Once per event: a sync that ended short of it (a lagging read) leaves it to the
          // gap wait, rather than syncing again at once, and again.
          if (this.#syncedFor === n) break;
          this.#syncedFor = n;
          void this.#resync();
          return;
        }
        this.#ahead.delete(n);
        this.#seq = Math.max(this.#seq, n);
      }
      this.#save();
    }
    this.#watchGap();
  }

  /**
   * @internal The client disconnected: the gap timer would only keep the process awake, or
   * sync after a sign-out. The welcome of the next connection syncs from #seq anyway.
   */
  pause() {
    this.#stopGapTimer();
    this.#ahead.clear();
  }

  #stopGapTimer() {
    if (this.#gapTimer !== null) clearTimeout(this.#gapTimer);
    this.#gapTimer = null;
    this.#gapFor = null;
  }

  /**
   * Syncs when a skipped number is still missing after GAP_WAIT_MS. Each gap gets its own
   * wait: once one fills, the next missing number waits from then, not from the first.
   */
  #watchGap() {
    if (this.#ahead.size === 0) {
      this.#stopGapTimer();
      return;
    }
    const missing = (this.#seq ?? 0) + 1;
    if (this.#gapTimer !== null && this.#gapFor === missing) return;
    this.#stopGapTimer();
    this.#gapFor = missing;
    this.#gapTimer = setTimeout(() => {
      this.#gapTimer = null;
      this.#gapFor = null;
      if (this.#ahead.size > 0) void this.#resync();
    }, GAP_WAIT_MS);
  }

  /**
   * A sync the inbox starts itself: after a welcome, a gap or a new conversation. It
   * retries with backoff while the connection it started on stays up; the next welcome
   * starts its own. One runs per connection: a gap or event while it retries waits for it,
   * since its next pass reads from where the inbox is then.
   */
  #resync(): Promise<void> {
    const connection = this.#client.connection;
    const running = this.#resyncing;
    if (running !== null && running.connection === connection) {
      // A pass of its own under way may have read its pages before what asks for this one,
      // such as a new conversation's event: it runs once more. It asks until its loop has
      // checked for the last time, which the sync's own status, cleared a few turns after
      // its last pass, cannot tell. One waiting out a backoff reads from where the inbox is
      // then anyway, so it is left to its wait, but a sync the app runs meanwhile takes
      // another pass.
      if (running.passing) running.again = true;
      else if (this.#load.running !== null) void this.sync().catch(() => undefined);
      return running.done;
    }
    const entry: Resync = { connection, passing: false, again: false, done: Promise.resolve() };
    entry.done = retryWhileConnected(this.#client, async () => {
      entry.passing = true;
      try {
        do {
          entry.again = false;
          await this.sync();
        } while (entry.again);
      } finally {
        entry.passing = false;
      }
      // In the same turn as the last check, so a call from now on starts its own.
      if (this.#resyncing === entry) this.#resyncing = null;
    }).finally(() => {
      if (this.#resyncing === entry) this.#resyncing = null;
    });
    this.#resyncing = entry;
    return entry.done;
  }

  /** One pass of a sync: every page since #seq. */
  async #syncPass() {
    if (this.#seeding !== null) await this.#seeding;
    this.#seeding = null;
    const begun = ++this.#syncsBegun;
    let after = this.#seq ?? 0;
    let epoch = this.#epoch;
    let more = true;
    /**
     * The whole inbox read again, collected until its last page so that a sync that fails
     * part way leaves the entries held as they were; null when the sync is not a reset.
     * A first read over entries the store held replaces them too: the ones gone since are
     * not on its pages.
     */
    let fresh: InboxEntry[] | null = after === 0 && this.#entries.size > 0 ? [] : null;
    const whole = after === 0;
    while (more) {
      const page = await this.#client.rest<S["SyncPage"]>(
        "GET",
        `/sync${query({ after: after || undefined, epoch: after ? (epoch ?? undefined) : undefined })}`,
      );
      // The service read the whole inbox again: what this device holds may be gone. Its
      // numbers may have started over, so events wait (#seq null) until the reset lands.
      if (page.reset) {
        fresh = [];
        this.#seq = null;
      }
      for (const e of page.data) {
        const entry: InboxEntry = {
          conversation: toConversation(e.conversation),
          inboxSeq: e.inbox_seq,
          lastActivityAt: e.last_activity_at,
        };
        if (gone(e.conversation)) {
          if (!fresh) this.#remove(entry.conversation.id);
          continue;
        }
        if (fresh) fresh.push(entry);
        else this.#merge(entry);
        this.#ack(entry);
      }
      after = page.inbox_seq;
      epoch = page.epoch;
      more = page.has_more;
    }
    if (fresh) {
      const before = new Set(this.#entries.keys());
      this.#entries.clear();
      this.#state.changed();
      for (const e of fresh) this.#merge(e);
      for (const id of before)
        if (!this.#entries.has(id)) {
          this.#shownEntries.delete(id);
          notify(this.#removedListeners, id);
        }
    }
    if (whole || fresh) this.#unsavedReset = true;
    // Events applied while the sync ran may have moved past where it ended, within the
    // same history; a new history starts at the sync's end.
    this.#seq = epoch === this.#epoch ? Math.max(this.#seq ?? 0, after) : after;
    this.#epoch = epoch;
    // The sync read every entry after the marks applied before it began: what it holds is
    // the server's answer to them, or newer.
    const read = new Set<string>();
    for (const mark of this.#marks.values())
      if (mark.state === "applied" && mark.syncedAfter < begun) read.add(mark.conversationId);
    for (const id of read) {
      const held = this.#entries.get(id);
      const before = held && this.#unread.readsBegun > 0 ? this.#markedDelta(held) : null;
      for (const [markId, mark] of this.#marks.entriesOf(id))
        if (mark.state === "applied" && mark.syncedAfter < begun) this.#marks.delete(markId);
      if (held && before !== null) this.#hold(before, this.#markedDelta(held));
    }
    if (read.size > 0) this.#marksChangedMany(read);
    this.#synced = true;
    this.#advance();
    this.#save();
  }

  /**
   * Keeps the newer of the held copy and `next`. The higher inbox_seq wins your own state
   * and the list order. Two things only move forward whatever copy carries them, so they
   * are merged from both: the latest message (the one with the higher seq; an update
   * that crossed a send can carry the send's inbox_seq without its message), and each
   * member's read and delivery receipts. A delivery receipt takes no inbox_seq, so a copy
   * with a higher one can still carry an older delivery receipt.
   */
  #merge(entry: InboxEntry) {
    const next = withSenderReceipts(entry);
    const held = this.#entries.get(next.conversation.id);
    if (!held) {
      this.#put(next);
      return;
    }
    const [base, other] = next.inboxSeq > held.inboxSeq ? [next, held] : [held, next];
    const latest = [base.conversation.lastMessage, other.conversation.lastMessage].reduce((a, b) =>
      (b?.seq ?? 0) > (a?.seq ?? 0) ? b : a,
    );
    const merged: InboxEntry = {
      ...base,
      conversation: {
        ...base.conversation,
        lastMessage: latest,
        lastSeq: Math.max(base.conversation.lastSeq, other.conversation.lastSeq, latest?.seq ?? 0),
        // An update that carries a send keeps the held conversation, so its message's
        // version can be the newest.
        version: Math.max(
          base.conversation.version,
          other.conversation.version,
          latest?.version ?? 0,
        ),
        members: base.conversation.members.map((m) => {
          const seen = other.conversation.members.find((o) => o.userId === m.userId);
          if (!seen || (seen.readSeq <= m.readSeq && seen.deliveredSeq <= m.deliveredSeq)) return m;
          return {
            ...m,
            readSeq: Math.max(m.readSeq, seen.readSeq),
            deliveredSeq: Math.max(m.deliveredSeq, seen.deliveredSeq),
          };
        }),
      },
    };
    if (!sameEntry(merged, held)) this.#put(merged);
  }

  /**
   * This device has the entry's latest message now, as it has a live one, so the other
   * members get a delivery receipt for a message sent while it was offline.
   */
  #ack(e: InboxEntry) {
    const seq = e.conversation.lastMessage?.seq ?? 0;
    const own = ownMember(e);
    if (own && seq > own.deliveredSeq) this.#client.ack(e.conversation.id, seq);
  }

  #remove(conversationId: string) {
    if (!this.#entries.delete(conversationId)) return;
    this.#unsaved.delete(conversationId);
    this.#unsavedGone.add(conversationId);
    this.#save();
    this.#shownEntries.delete(conversationId);
    this.#state.changed();
    notify(this.#removedListeners, conversationId);
  }

  #put(e: InboxEntry) {
    const id = e.conversation.id;
    const held = this.#entries.get(id);
    const marked = this.#marks.revision(id) !== 0;
    const before = marked && held ? this.#markedDelta(held) : null;
    this.#entries.set(id, e);
    this.#unsavedGone.delete(id);
    this.#unsaved.add(id);
    this.#save();
    this.#dropShown(e);
    // The server's entry may hold a mark's answer before the totals do.
    if (before !== null) this.#hold(before, this.#markedDelta(e));
    if (marked) this.#unread.marksChanged();
    this.#state.changed();
    const shown = this.#withMarks(e);
    notify(this.#listeners, shown);
  }
}

/** The key of one conversation's mark of the read of every conversation `writeId`. */
const readAllMark = (writeId: string, conversationId: string) => `${writeId}/${conversationId}`;

/** What a queued change of your member asks, as a mark keeps it. */
function markOf(w: QueuedMark): MarkAsk {
  const base = { conversationId: w.conversationId };
  switch (w.kind) {
    case "read":
      return { ...base, kind: w.kind, seq: w.seq };
    case "unread":
      return { ...base, kind: w.kind, seq: w.seq };
    case "membership":
      return { ...base, kind: w.kind, update: w.update };
    case "accept":
      return { ...base, kind: w.kind };
    case "decline":
      return { ...base, kind: w.kind };
  }
}

/**
 * A message every member can see marks everything up to it read and delivered for its
 * sender. The service sends no receipt when that moves the sender's receipts over the
 * message alone, since the message shows it, so the entry raises them from its latest
 * message, never lowering them. A shadowed message moves no receipt.
 */
function withSenderReceipts(e: InboxEntry): InboxEntry {
  const message = e.conversation.lastMessage;
  if (!message || message.moderation === "shadowed") return e;
  const { senderId, seq } = message;
  if (
    !e.conversation.members.some(
      (m) => m.userId === senderId && (m.readSeq < seq || m.deliveredSeq < seq),
    )
  )
    return e;
  return {
    ...e,
    conversation: {
      ...e.conversation,
      members: e.conversation.members.map((m) =>
        m.userId === senderId
          ? { ...m, readSeq: Math.max(m.readSeq, seq), deliveredSeq: Math.max(m.deliveredSeq, seq) }
          : m,
      ),
    },
  };
}

function sameEntry(a: InboxEntry, b: InboxEntry): boolean {
  return sameValue(a, b);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  for (const k of Object.keys(aObj)) {
    const av = aObj[k];
    const bv = bObj[k];
    if (av === undefined && bv === undefined) continue;
    if (!sameValue(av, bv)) return false;
  }
  for (const k of Object.keys(bObj)) {
    if (bObj[k] !== undefined && aObj[k] === undefined) return false;
  }
  return true;
}

/**
 * Whether a conversation leaves the inbox: it was deleted, or it is a group that no
 * longer lists the signed-in user, who left or was removed. A user token sees
 * the unread count on its own member only, so a conversation without one lists no own
 * member.
 */
function gone(c: S["Conversation"]): boolean {
  return c.state === "deleted" || !c.members.some((m) => m.unread_count !== null);
}

/** Adds `n` times `b` to `a`. */
function addTo(a: UnreadCounts, b: UnreadCounts, n: 1 | -1) {
  a.messages += n * b.messages;
  a.conversations += n * b.conversations;
  a.mentions += n * b.mentions;
}

function sameEntries(a: readonly InboxEntry[], b: readonly InboxEntry[]): boolean {
  return a.length === b.length && a.every((e, i) => e === b[i]);
}

/** A sync the inbox retries on one connection (#resync). */
interface Resync {
  connection: number;
  /** Its loop is in a pass, from its start until its loop checked `again` for the last time. */
  passing: boolean;
  /** Something asked for another pass while one ran. */
  again: boolean;
  done: Promise<void>;
}

/**
 * Items by id, in the order they were added, with each conversation's kept apart: the
 * inbox asks for one conversation's marks and writes on every change of its entry, which a
 * scan of all of them would make cost the whole queue each time.
 */
class ByConversation<T extends { conversationId: string }> {
  readonly #all = new Map<string, T>();
  readonly #of = new Map<string, { map: Map<string, T>; rev: number }>();
  #nextRev = 1;

  get(id: string): T | undefined {
    return this.#all.get(id);
  }

  has(id: string): boolean {
    return this.#all.has(id);
  }

  set(id: string, item: T) {
    const before = this.#all.get(id);
    if (before !== undefined && before.conversationId !== item.conversationId)
      this.#unindex(id, before.conversationId);
    this.#all.set(id, item);
    let bucket = this.#of.get(item.conversationId);
    if (bucket === undefined) {
      bucket = { map: new Map(), rev: this.#nextRev++ };
      this.#of.set(item.conversationId, bucket);
    } else {
      bucket.rev = this.#nextRev++;
    }
    bucket.map.set(id, item);
  }

  delete(id: string): boolean {
    const item = this.#all.get(id);
    if (item === undefined) return false;
    this.#all.delete(id);
    this.#unindex(id, item.conversationId);
    return true;
  }

  values(): IterableIterator<T> {
    return this.#all.values();
  }

  /** Monotonic revision of one conversation's items; 0 when it has none. */
  revision(conversationId: string): number {
    return this.#of.get(conversationId)?.rev ?? 0;
  }

  /** Whether any item of `conversationId` matches `pred`. */
  someOf(conversationId: string, pred: (item: T) => boolean): boolean {
    const bucket = this.#of.get(conversationId);
    if (bucket === undefined) return false;
    for (const item of bucket.map.values()) if (pred(item)) return true;
    return false;
  }

  /** One conversation's items, in the order they were added. */
  of(conversationId: string): T[] {
    const bucket = this.#of.get(conversationId);
    return bucket === undefined ? [] : [...bucket.map.values()];
  }

  /** One conversation's items with their ids, a copy, so the caller may delete them. */
  entriesOf(conversationId: string): [string, T][] {
    const bucket = this.#of.get(conversationId);
    return bucket === undefined ? [] : [...bucket.map.entries()];
  }

  /** The conversations with an item, a copy. */
  conversations(): string[] {
    return [...this.#of.keys()];
  }

  #unindex(id: string, conversationId: string) {
    const bucket = this.#of.get(conversationId);
    if (bucket === undefined) return;
    bucket.map.delete(id);
    if (bucket.map.size === 0) this.#of.delete(conversationId);
    else bucket.rev = this.#nextRev++;
  }
}
