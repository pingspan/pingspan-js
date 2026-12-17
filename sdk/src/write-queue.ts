// The write queue: every write a user makes is kept in the store until the
// server answers it, so a write made offline, or one whose answer was lost, is sent when
// the socket is back, across app restarts, and never twice. Part of the sync engine:
// transport-free, the client hands it a dispatcher.
//
// Each queued write is an explicit state machine:
//
//   queued --dispatch--> sending --succeeded--> (removed)
//                           |---deferred----> queued   (may pass later: offline, 5xx, 429)
//                           |---refused-----> failed   (never passes as it is)
//   failed --retry-->   queued
//   queued | failed --discard--> (removed)
//
// A refused reaction, delete or change of your own member (a read, an unread mark, a
// membership change, an accept, a decline, or a read of every conversation) is discarded
// at once: the app showed it from
// the queue, the refusal takes it away again, and retrying it would be refused the same way.
//
// A write still `sending` when the app stopped is `queued` again at the next start, as on
// a deferral: the server may or may not have it, and replay is safe (client_message_id,
// Idempotency-Key, PUT and DELETE). Such a write stays `dispatched`, so no later write
// merges into it or cancels it out, and a send the server may hold cannot be discarded; a
// deferral the server answered (a 429 or a 503) clears it.

import type { ChatStore } from "./store.js";
import {
  type AttachmentInput,
  type Conversation,
  isLocal,
  type Member,
  type Message,
  type MessageEdit,
  type MessageParent,
} from "./types.js";
import type { UnreadCounts } from "./unread.js";

export type WriteState = "queued" | "sending" | "failed";

type WriteEvent = "dispatch" | "succeeded" | "deferred" | "refused" | "retry" | "discard";

/** Each state's transitions; an event a state does not list is a bug. */
const TRANSITIONS: Record<WriteState, Partial<Record<WriteEvent, WriteState | "removed">>> = {
  queued: { dispatch: "sending", discard: "removed" },
  sending: { succeeded: "removed", deferred: "queued", refused: "failed" },
  failed: { retry: "queued", discard: "removed" },
};

/** A write was given an event its state does not take: a bug in the queue. */
class WriteTransitionError extends Error {
  readonly state: WriteState;
  readonly event: string;

  constructor(state: WriteState, event: string) {
    super(`A ${state} write does not take ${event}.`);
    this.name = "WriteTransitionError";
    this.state = state;
    this.event = event;
  }
}

/** The state after `event`, or "removed"; throws when `state` does not take `event`. */
function transition(state: WriteState, event: WriteEvent): WriteState | "removed" {
  const next = TRANSITIONS[state][event];
  if (next === undefined) throw new WriteTransitionError(state, event);
  return next;
}

/**
 * The message a write is about: one the server stored, by its id, or one of your sends
 * still in the queue, by its client_message_id, until the send's reply gives its id.
 */
export type WriteTarget = { messageId: string } | { clientMessageId: string };

/** Why the server refused a write for good, as its error said. */
export interface WriteError {
  code: string;
  message: string;
}

interface WriteBase {
  /** Unique in the queue; a send's is its client_message_id. */
  id: string;
  conversationId: string;
  state: WriteState;
  /** Set while `failed`. */
  error: WriteError | null;
  /**
   * True once the write was dispatched and not refused since, so the server may hold it:
   * no later write merges into it or cancels it out. Absent in writes saved before it.
   */
  dispatched?: boolean;
}

/** A queued write, as the store keeps it: plain JSON, so any store can hold it. */
export type QueuedWrite = WriteBase &
  (
    | {
        kind: "send";
        text: string | null;
        attachments: AttachmentInput[];
        parentMessageId: string | null;
        /** The quote the send shows of its parent; absent in sends saved before quotes. */
        parent?: MessageParent | null;
        /** Absent in sends saved before mentions; then none. */
        mentionedUserIds?: string[];
        mentionAll?: boolean;
        metadata: Record<string, unknown>;
        /** Set when the send gives the message no link preview. */
        skipLinkPreview?: boolean;
        /** What the message is in the app; absent when the send set none. */
        customType?: string;
        /**
         * The copies the client's file keeper made of the send's files on the device, to
         * release once the send is stored or discarded. Absent when it made none.
         */
        kept?: string[];
        /**
         * The seq of the newest message the conversation held when the send was queued or
         * last retried, or of a send stored ahead of it in the queue after that, or null
         * when it held none yet: a failed send shows after it.
         * Absent in sends saved before it.
         */
        afterSeq?: number | null;
      }
    | {
        kind: "edit";
        target: WriteTarget;
        edit: MessageEdit;
        /** The version the user edited, sent as If-Match; null for a send not stored yet. */
        version: number | null;
        /** Sent as Idempotency-Key on every attempt, so a replay never applies twice. */
        idempotencyKey: string;
        /**
         * The text and metadata the user edited, at `version`; null when not known. When the
         * version moved only by a change they do not cover, such as a reaction, the edit is
         * sent again on the version the server has.
         */
        base: EditBase | null;
      }
    | { kind: "delete"; target: WriteTarget }
    | { kind: "reaction"; target: WriteTarget; reaction: string; added: boolean }
    /** Marks the conversation read up to `seq`; reads queued in a row merge into the highest. */
    | { kind: "read"; seq: number }
    | {
        /** Marks the conversation unread from `seq`, or from its latest message when null. */
        kind: "unread";
        seq: number | null;
        /** Sent as Idempotency-Key on every attempt, so a replay never marks from a newer message. */
        idempotencyKey: string;
      }
    /** Changes your own membership: mute, hide, notify mode; fields left out keep their value. */
    | { kind: "membership"; update: MembershipUpdate }
    /** Accepts or declines the message request waiting for you. */
    | { kind: "accept" }
    | { kind: "decline" }
    | {
        /**
         * Marks every conversation read: the server reads each one up to its
         * latest message when the write reaches it. `conversationId` is "", as it is about
         * none in particular.
         */
        kind: "readAll";
        /**
         * The conversations the inbox showed unread when the user asked, each with the seq of
         * its latest message then: what the inbox shows read while the write waits.
         */
        upTo: Record<string, number>;
        /** Sent as Idempotency-Key on every attempt, so a replay answers as the first did. */
        idempotencyKey: string;
      }
  );

/** A change of your own membership, as `handle.updateMembership()` takes it. */
export interface MembershipUpdate {
  /** An ISO time to mute until, or null to unmute. */
  mutedUntil?: string | null;
  hidden?: boolean;
  /** For a hide: the messages it covers, up to this seq; null when none was seen. */
  seenSeq?: number | null;
  notify?: "all" | "mentions" | null;
}

/**
 * The answer to a write: the message after it, your member after a read, an unread or a
 * membership change, the conversation after an accept or a decline, or your unread totals
 * after a read of every conversation.
 */
export type WriteResult = Message | Member | Conversation | UnreadCounts;

/** A write about one message. */
type Targeted = Extract<QueuedWrite, { target: WriteTarget }>;

/** Whether `w` is about one message (not a send, a read or an unread). */
const isTargeted = (w: QueuedWrite): w is Targeted => "target" in w;

/** Whether `r` answers a send, edit, delete or reaction. */
export const isMessage = (r: WriteResult): r is Message => "seq" in r;

/** Whether `r` answers an accept or a decline. */
export const isConversation = (r: WriteResult): r is Conversation => "members" in r;

/** Whether `r` answers a read of every conversation. */
export const isCounts = (r: WriteResult): r is UnreadCounts =>
  "conversations" in r && "mentions" in r;

/** What an edit was made from: the message's text and metadata as the user saw them. */
export interface EditBase {
  text: string | null;
  metadata: Record<string, unknown>;
}

export type QueuedSend = Extract<QueuedWrite, { kind: "send" }>;
export type QueuedReadAll = Extract<QueuedWrite, { kind: "readAll" }>;
type QueuedRead = Extract<QueuedWrite, { kind: "read" }>;
type QueuedMembership = Extract<QueuedWrite, { kind: "membership" }>;
/**
 * A queued change of your own member the inbox shows: a read, an unread mark, a
 * membership change, or an accept or decline of a message request.
 */
export type QueuedMark = Extract<
  QueuedWrite,
  { kind: "read" | "unread" | "membership" | "accept" | "decline" }
>;

/** Whether `w` changes your own member (a mark the inbox shows). */
export const isMark = (w: QueuedWrite): w is QueuedMark =>
  w.kind === "read" ||
  w.kind === "unread" ||
  w.kind === "membership" ||
  w.kind === "accept" ||
  w.kind === "decline";

/** What adding a write to the queue does to it, by the merge rules. */
export type Merge =
  /** Queue the write as it is. */
  | { action: "queue" }
  /** The write folds into the queued send, read or membership change `into`, which is saved as given. */
  | { action: "merged"; into: QueuedSend | QueuedRead | QueuedMembership }
  /** A send with the same client_message_id is queued already: the write waits for it. */
  | { action: "joined"; into: QueuedSend }
  /** The write cancels these queued writes and is not queued itself. */
  | { action: "cancel"; removed: QueuedWrite[] };

/**
 * How a new write combines with the writes queued before it: an edit of a send
 * not yet dispatched rewrites the send (a refused one goes again), a delete of one removes
 * it with every write about it, and a reaction added and removed again before either was
 * dispatched cancels out.
 * A write already dispatched once takes no merge, as the server may hold it, also when it
 * is queued again after a deferral or a restart: the new write waits for its reply
 * instead. A send queued again with the same client_message_id joins the one queued.
 */
function merge(queue: readonly QueuedWrite[], w: QueuedWrite): Merge {
  if (w.kind === "read") {
    // Into the conversation's last read or unread not yet dispatched, when it is a read: a
    // read queued after an unread must go after it, or it would clear the mark first.
    const last = queue.findLast(
      (q) => q.conversationId === w.conversationId && (q.kind === "read" || q.kind === "unread"),
    );
    if (last?.kind === "read" && last.state === "queued" && !last.dispatched)
      return { action: "merged", into: { ...last, seq: Math.max(last.seq, w.seq) } };
    return { action: "queue" };
  }
  if (w.kind === "membership") {
    // Into the conversation's last write not yet dispatched, when it is a membership change
    // too: the later fields win, as they would on the server. Never across another write of
    // the conversation: a send between them shows a hidden conversation again, so a hide
    // moved before it would not hold. Nor across a read of every conversation, which skips
    // a hidden one: a hide and an unhide on either side of it must not merge before it.
    const last = queue.findLast(
      (q) => q.conversationId === w.conversationId || q.kind === "readAll",
    );
    if (last?.kind === "membership" && last.state === "queued" && !last.dispatched)
      return { action: "merged", into: { ...last, update: { ...last.update, ...w.update } } };
    return { action: "queue" };
  }
  if (isMark(w) || w.kind === "readAll") return { action: "queue" };
  if (w.kind === "send") {
    const same = queue.find((q): q is QueuedSend => q.kind === "send" && q.id === w.id);
    return same ? { action: "joined", into: same } : { action: "queue" };
  }
  const target = w.target;
  if ("clientMessageId" in target) {
    const send = queue.find(
      (q): q is QueuedSend => q.kind === "send" && q.id === target.clientMessageId,
    );
    if (send && send.state !== "sending" && !send.dispatched) {
      // An edit that would leave a custom send with no content is not merged: it
      // waits for the send, and the server refuses the edit alone, as it would once stored.
      if (w.kind === "edit" && !emptiesContent(send, w.edit))
        return {
          action: "merged",
          into: {
            ...send,
            text: w.edit.text !== undefined ? w.edit.text : send.text,
            metadata: w.edit.metadata ?? send.metadata,
          },
        };
      if (w.kind === "delete")
        return {
          action: "cancel",
          removed: queue.filter((q) => q === send || targets(q, target.clientMessageId)),
        };
    }
  }
  if (w.kind === "reaction") {
    const opposite = queue.find(
      (q) =>
        q.kind === "reaction" &&
        q.state === "queued" &&
        !q.dispatched &&
        sameTarget(q.target, target) &&
        q.reaction === w.reaction &&
        q.added !== w.added,
    );
    if (opposite) return { action: "cancel", removed: [opposite] };
  }
  return { action: "queue" };
}

/**
 * Whether `edit` would leave `send` with no text, no attachments and empty metadata, which
 * only a custom message's send can come to and the server refuses.
 */
function emptiesContent(send: QueuedSend, edit: MessageEdit): boolean {
  return (
    (edit.text ?? send.text) === null &&
    send.attachments.length === 0 &&
    edit.metadata !== undefined &&
    Object.keys(edit.metadata).length === 0
  );
}

/** Whether `w` is about the send whose client_message_id is `clientMessageId`. */
function targets(w: QueuedWrite, clientMessageId: string): w is Targeted {
  return (
    isTargeted(w) && "clientMessageId" in w.target && w.target.clientMessageId === clientMessageId
  );
}

function sameTarget(a: WriteTarget, b: WriteTarget): boolean {
  if ("messageId" in a) return "messageId" in b && a.messageId === b.messageId;
  return "clientMessageId" in b && a.clientMessageId === b.clientMessageId;
}

/** What the server answered to a dispatched write. */
export type Dispatched =
  | { ok: true; result: WriteResult }
  | {
      ok: false;
      /** True when the write may pass later (offline, a 5xx, a 429): it stays queued. */
      deferred: boolean;
      /**
       * True when the server may hold the write: its answer was lost, or it is still
       * working on it. A 429 or a 503 the server answered holds nothing.
       */
      held: boolean;
      /** How long the server asked to wait before the next write, or null. */
      retryAfterMs: number | null;
      error: WriteError;
      cause: unknown;
    };

/** What the queue needs from its client. */
export interface WriteQueueHost {
  readonly store: Pick<ChatStore, "writes" | "saveWrite" | "deleteWrite">;
  /** Whether a write may be dispatched now: the socket is up. */
  connected(): boolean;
  /** Sends the write to the server; never rejects. */
  dispatch(w: QueuedWrite): Promise<Dispatched>;
  /** How long to wait before the next attempt after a deferral without a server-given wait. */
  backoffMs(attempt: number): number;
  /** A write changed state, was answered or was removed (`removed` true). */
  changed(w: QueuedWrite, outcome: Outcome): void;
  reportStoreError(e: unknown): void;
}

/** Why `changed` was called. */
export type Outcome =
  | { kind: "queued" | "sending" | "retried" }
  | { kind: "succeeded"; result: WriteResult }
  | { kind: "deferred" }
  | { kind: "refused"; cause: unknown }
  | { kind: "discarded" }
  /** A refused write shown from the queue left it right after its refusal. */
  | { kind: "dropped" }
  | { kind: "merged"; into: QueuedSend | QueuedRead | QueuedMembership }
  /** Cancelled out by an opposite write; `queued` false for that new write, never queued. */
  | { kind: "cancelled"; queued: boolean };

/**
 * Runs the queue: one write at a time, in the order written, while the socket is up. A
 * write that may pass later stays at the head and is tried again after the wait the
 * server asked for, or after a backoff, so replay never floods the server after a
 * reconnect. A write about a send waits behind it; when the send is
 * refused, the writes about it are refused too.
 */
export class WriteQueue {
  readonly #host: WriteQueueHost;
  #queue: QueuedWrite[] = [];
  /** The read of the queue the store kept; null until something first needs the queue. */
  #loaded: Promise<void> | null = null;
  #draining = false;
  /** Set by forget(): the queue saves nothing more and dispatches nothing more. */
  #forgotten = false;
  /** Ends the wait for the server's pace early; null while not waiting. */
  #wake: (() => void) | null = null;
  /** Whether the wait under way is one the server asked for (retry_after), not a backoff. */
  #serverWait = false;
  /**
   * Set by interrupt() or socketClosed() during an attempt: the socket it went out on
   * closed. A deferral then waits no more if a new socket is up, since that socket's
   * drain() found this loop running.
   */
  #interrupted = false;
  /**
   * The messages that sends answered this run, by client_message_id, so a write that names
   * a send by it after its reply still finds the message. The latest SENT_KEPT only.
   */
  readonly #sent = new Map<string, Message>();
  /** Callers of settled() waiting for no write to be queued or sending. */
  readonly #settling = new Set<() => void>();

  /** Touches no store: the queue is read on the first call that needs it (see load()). */
  constructor(host: WriteQueueHost) {
    this.#host = host;
  }

  /**
   * Reads the queue the store kept, once; every other call waits on it. A queue created and
   * never used reads nothing, so a client a framework creates and throws away, as React may
   * do with a state initializer, leaves the store alone. After forget() it reads
   * nothing: the store belongs to the next user.
   */
  load(): Promise<void> {
    this.#loaded ??= this.#forgotten ? Promise.resolve() : this.#load();
    return this.#loaded;
  }

  /** Reads the queue the store kept; a write the last run left `sending` is `queued` again. */
  async #load() {
    try {
      const saved = await this.#host.store.writes();
      // A refused reaction or delete the last run kept, as versions before they were
      // dropped did.
      const dropped = saved.filter(refusedShown);
      const live = saved.filter((w) => !refusedShown(w));
      // Held unless saved as not yet on the wire: a send stopped while its files uploaded.
      this.#queue = live.map((w) =>
        w.state === "sending"
          ? { ...w, state: kept(w.state, "deferred"), dispatched: w.dispatched !== false }
          : w,
      );
      for (const [i, w] of this.#queue.entries())
        if (live[i]?.state === "sending") await this.#saveWrite(w);
      for (const w of dropped) await this.#host.store.deleteWrite(w.id);
    } catch (e) {
      this.#host.reportStoreError(e);
    }
  }

  /** The writes queued, in order; those of one conversation when `conversationId` is given. */
  async list(conversationId?: string): Promise<QueuedWrite[]> {
    await this.load();
    // Copies: a caller changing one must not change the queue's own.
    return this.#queue
      .filter((w) => conversationId === undefined || w.conversationId === conversationId)
      .map((w) => ({ ...w }));
  }

  /** Whether a write of the conversation is queued or sending: one not failed. */
  busy(conversationId: string): boolean {
    return this.#queue.some((w) => w.conversationId === conversationId && w.state !== "failed");
  }

  /** Adds a write by the merge rules, and starts the queue if it is idle. */
  async add(write: QueuedWrite): Promise<Merge> {
    await this.load();
    const w = this.#aboutSent(write);
    const m = merge(this.#queue, w);
    if (m.action === "queue") {
      this.#queue.push(w);
      await this.#saveWrite(w);
      this.#host.changed(w, { kind: "queued" });
    } else if (m.action === "merged" && m.into.state === "failed") {
      // An edit of a refused send fixes it: the send goes again, as after retry(), and the
      // edit settles with it.
      this.#host.changed(w, { kind: "merged", into: m.into });
      await this.#move(m.into, "retry", { kind: "retried" }, null);
    } else if (m.action === "merged") {
      this.#replace(m.into);
      await this.#saveWrite(m.into);
      this.#host.changed(w, { kind: "merged", into: m.into });
      this.#host.changed(m.into, { kind: "queued" });
    } else if (m.action === "joined") {
      // The caller already waits by the same id; a failed send is queued again in its place,
      // and shows where it was sent again if it fails again, as after retry().
      if (m.into.state === "failed") {
        const again =
          w.kind === "send" && m.into.kind === "send" && w.afterSeq !== undefined
            ? { ...m.into, afterSeq: w.afterSeq ?? m.into.afterSeq ?? null }
            : m.into;
        await this.#move(again, "retry", { kind: "retried" }, null);
      }
    } else {
      for (const r of m.removed) await this.#remove(r, { kind: "cancelled", queued: true });
      this.#host.changed(w, { kind: "cancelled", queued: false });
    }
    void this.drain();
    return m;
  }

  /**
   * `w` pointed at the message a send answered this run, when it names that send by its
   * client_message_id; an edit of it is made on the version the reply gave.
   */
  #aboutSent(w: QueuedWrite): QueuedWrite {
    if (!isTargeted(w) || !("clientMessageId" in w.target)) return w;
    const sent = this.#sent.get(w.target.clientMessageId);
    if (sent === undefined) return w;
    if (w.kind === "edit" && w.version === null)
      return { ...w, target: { messageId: sent.id }, version: sent.version, base: contentOf(sent) };
    return { ...w, target: { messageId: sent.id } };
  }

  /**
   * Queues a failed write again, in its place; false when no write `id` has failed, or,
   * with `at`, when it is not one of conversation `at.conversationId`. A send takes
   * `at.afterSeq`, where it was retried.
   */
  async retry(
    id: string,
    at?: { conversationId: string; afterSeq: number | null },
  ): Promise<boolean> {
    await this.load();
    const w = this.#queue.find((q) => q.id === id);
    // A refused reaction or delete is on its way out (see the top): a retry from a
    // `write.failed` listener would queue it again after it left, in the store and in what
    // the app shows.
    if (w?.state !== "failed" || shownFromQueue(w)) return false;
    if (at !== undefined && at.conversationId !== w.conversationId) return false;
    // A handle not read yet knows no place: the one the send had stays.
    const retried =
      w.kind === "send" && at !== undefined
        ? { ...w, afterSeq: at.afterSeq ?? w.afterSeq ?? null }
        : w;
    await this.#move(retried, "retry", { kind: "retried" }, null);
    void this.drain();
    return true;
  }

  /**
   * Drops a queued or failed write; dropping a send drops the writes about it too. False
   * when no such write waits: none has that id, it is on the wire, or it is a send the
   * server may already hold, which a later answer or catch-up shows. With
   * `conversationId`, only a write of that conversation is dropped.
   */
  async discard(id: string, conversationId?: string): Promise<boolean> {
    await this.load();
    const w = this.#queue.find(
      (q) => q.id === id && (conversationId === undefined || q.conversationId === conversationId),
    );
    if (!w || w.state === "sending" || (w.kind === "send" && w.dispatched)) return false;
    transition(w.state, "discard");
    const about = w.kind === "send" ? this.#queue.filter((q) => targets(q, w.id)) : [];
    for (const r of [w, ...about]) await this.#remove(r, { kind: "discarded" });
    return true;
  }

  /**
   * Saves that send `id`, on the wire after its files were uploaded, may be held by the
   * server from now on: a restart queues it again as dispatched, as any write sent.
   */
  async onWire(id: string): Promise<void> {
    const w = this.#queue.find((q) => q.id === id);
    if (w?.state !== "sending" || w.dispatched === true || this.#forgotten) return;
    const next = { ...w, dispatched: true };
    this.#replace(next);
    await this.#saveWrite(next);
  }

  /** Sends the queued writes in order while connected; a call while it runs does nothing. */
  async drain(): Promise<void> {
    await this.load();
    if (this.#draining) return;
    this.#draining = true;
    try {
      for (let attempt = 0; !this.#forgotten && this.#host.connected(); ) {
        const next = this.#queue.find((w) => w.state === "queued");
        if (!next) return;
        this.#interrupted = false;
        const blocked = this.#refusedSend(next);
        if (blocked) {
          const refusing = await this.#move(next, "dispatch", { kind: "sending" }, null);
          await this.#refuse(refusing, blocked, blocked);
          continue;
        }
        const sending = await this.#move(next, "dispatch", { kind: "sending" }, null);
        // The move waited for the store: a sign-out or a disconnect may have come meanwhile,
        // and a write must not go out after either.
        if (this.#forgotten) return;
        if (!this.#host.connected()) {
          await this.#move(
            sending,
            "deferred",
            { kind: "deferred" },
            null,
            next.dispatched === true,
          );
          // The loop checks the connection again: a welcome that came during this save
          // found the queue draining, so it is this loop that sends on that connection.
          continue;
        }
        const answer = await this.#host.dispatch(sending);
        if (this.#forgotten) return;
        if (answer.ok) {
          attempt = 0;
          const result = answer.result;
          if (sending.kind === "send" && isMessage(result)) {
            await this.#resolveTargets(sending.id, result);
            await this.#placeBelow(sending.id, result);
          }
          // Only the user's own content moves what later edits are based on: a reaction's or
          // a delete's reply may carry an edit made elsewhere, which If-Match must still
          // refuse. A version moved by a reaction is left to the 412 re-read.
          if ((sending.kind === "send" || sending.kind === "edit") && isMessage(result))
            await this.#followReply(result);
          await this.#remove(sending, { kind: "succeeded", result });
        } else if (!answer.deferred) {
          attempt = 0;
          await this.#refuse(sending, answer.cause, answer.error);
        } else {
          // Held when this attempt or an earlier one may have reached the server.
          const held = next.dispatched === true || answer.held;
          await this.#move(sending, "deferred", { kind: "deferred" }, null, held);
          // A wait the server asked for (retry_after) is kept across a close, offline or on
          // the next connection, so replay follows the server's pace; only
          // disconnect() ends it.
          if (answer.retryAfterMs !== null) {
            await this.#sleep(answer.retryAfterMs, true);
            continue;
          }
          // Offline, the loop ends here: a backoff would only hold the process, and the next
          // drain() starts afresh. A backoff under way ends early when the socket closes, so
          // it never outlives the socket.
          if (!this.#host.connected()) return;
          // Closed during this attempt and connected again since: the new connection's
          // drain() returned at once, so this loop sends at once in its place.
          if (this.#interrupted) continue;
          await this.#sleep(this.#host.backoffMs(attempt++), false);
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  /**
   * Resolves true once no write is queued or sending, or false after `ms`: how long the
   * app may wait for its writes to reach the server before the socket closes. Failed
   * writes wait for the user, so they do not count.
   */
  async settled(ms: number): Promise<boolean> {
    await this.load();
    if (this.#isSettled()) return true;
    return new Promise<boolean>((resolve) => {
      const done = (settled: boolean) => {
        clearTimeout(timer);
        this.#settling.delete(onSettled);
        resolve(settled);
      };
      const onSettled = () => done(true);
      const timer = setTimeout(() => done(false), ms);
      this.#settling.add(onSettled);
    });
  }

  #isSettled(): boolean {
    return this.#queue.every((w) => w.state === "failed");
  }

  #checkSettled() {
    if (this.#settling.size === 0 || !this.#isSettled()) return;
    for (const fn of [...this.#settling]) fn();
  }

  /**
   * Ends any wait early, the server's included, as at disconnect(), so no timer holds the
   * process; the queue then stops until the next drain().
   */
  interrupt() {
    this.#interrupted = true;
    this.#wake?.();
  }

  /**
   * The socket closed: ends a backoff early, so it never outlives the socket, but
   * keeps a wait the server asked for, which the next connection must honor too.
   */
  socketClosed() {
    this.#interrupted = true;
    if (!this.#serverWait) this.#wake?.();
  }

  /**
   * Forgets the queue held in memory, as at sign-out: a write still on the wire is never
   * saved again, whatever its answer. The store is cleared by the caller.
   */
  async forget(): Promise<QueuedWrite[]> {
    // First, so a queue never read stays unread; a read in flight ends before the drop.
    this.#forgotten = true;
    await this.load();
    this.interrupt();
    if (this.#loaded !== null) await this.#loaded;
    const dropped = this.#queue;
    this.#queue = [];
    this.#sent.clear();
    this.#checkSettled();
    return dropped;
  }

  /** Waits `ms`, or less when interrupt(), or socketClosed() for a backoff, ends the wait. */
  #sleep(ms: number, serverWait: boolean): Promise<void> {
    this.#serverWait = serverWait;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.#wake = () => {
        clearTimeout(timer);
        resolve();
      };
    }).finally(() => {
      this.#wake = null;
      this.#serverWait = false;
    });
  }

  /**
   * Moves a write on the wire to failed; a reaction or delete then leaves the queue (see
   * the top).
   */
  async #refuse(w: QueuedWrite, cause: unknown, error: WriteError) {
    const failed = await this.#move(
      this.#belowSent(w),
      "refused",
      { kind: "refused", cause },
      error,
    );
    if (!shownFromQueue(failed) || this.#forgotten) return;
    // A discard() from a `write.failed` listener may have removed it already.
    if (!this.#queue.some((q) => q.id === failed.id)) return;
    transition(failed.state, "discard");
    await this.#remove(failed, { kind: "dropped" });
  }

  /**
   * A refused send placed below the sends of its conversation stored before it:
   * sends made in a row are queued after the same message, and those ahead of it in the
   * queue were stored after that message, so its `afterSeq` alone would show it above them.
   */
  #belowSent(w: QueuedWrite): QueuedWrite {
    if (w.kind !== "send" || w.afterSeq === undefined || w.afterSeq === null) return w;
    let after = w.afterSeq;
    for (const m of this.#sent.values())
      if (m.conversationId === w.conversationId && m.seq > after) after = m.seq;
    return after === w.afterSeq ? w : { ...w, afterSeq: after };
  }

  /**
   * Places the sends of its conversation still queued below a send just stored, and saves
   * them: #belowSent only knows the sends stored this run, so a send queued
   * behind one stored before the app was killed would otherwise show above it once refused
   * after the restart.
   */
  async #placeBelow(sentId: string, result: Message) {
    // By id, not by index: a write may be added or removed while a save is awaited.
    for (const { id } of [...this.#queue]) {
      const w = this.#queue.find((q) => q.id === id);
      if (w?.kind !== "send" || w.id === sentId || w.state === "failed") continue;
      if (w.conversationId !== result.conversationId) continue;
      if (typeof w.afterSeq !== "number" || w.afterSeq >= result.seq) continue;
      const placed: QueuedWrite = { ...w, afterSeq: result.seq };
      this.#replace(placed);
      await this.#saveWrite(placed);
    }
  }

  /** The error that refuses `w` because the send it is about was refused, or null. */
  #refusedSend(w: QueuedWrite): WriteError | null {
    if (!isTargeted(w) || !("clientMessageId" in w.target)) return null;
    const id = w.target.clientMessageId;
    const send = this.#queue.find((q) => q.kind === "send" && q.id === id);
    if (send && send.state !== "failed") return null;
    return {
      code: "message_not_sent",
      message: "The message this write is about was not sent, so the write was not either.",
    };
  }

  /** Points the writes about a send at the message its reply stored. */
  async #resolveTargets(clientMessageId: string, result: Message) {
    const messageId = result.id;
    this.#sent.delete(clientMessageId);
    this.#sent.set(clientMessageId, result);
    for (const old of this.#sent.keys()) {
      if (this.#sent.size <= SENT_KEPT) break;
      this.#sent.delete(old);
    }
    // By id, not by index: a write may be added or removed while a save is awaited.
    for (const { id } of [...this.#queue]) {
      const w = this.#queue.find((q) => q.id === id);
      if (!w || !targets(w, clientMessageId)) continue;
      const resolved: QueuedWrite = { ...w, target: { messageId } };
      this.#replace(resolved);
      await this.#saveWrite(resolved);
    }
  }

  /**
   * Makes the edits queued after a send or an edit on the version its reply gave, with the
   * text and metadata the app shows from then on, so the queue's own edits do not refuse
   * each other: each edit ends on the reply of the send or edit before it.
   */
  async #followReply(result: Message) {
    // A later edit that names the send by its client_message_id is made on this reply too.
    for (const [clientMessageId, sent] of this.#sent)
      if (sent.id === result.id && result.version > sent.version)
        this.#sent.set(clientMessageId, result);
    // By id, not by index: a write may be added or removed while a save is awaited.
    for (const { id } of [...this.#queue]) {
      const w = this.#queue.find((q) => q.id === id);
      if (w?.kind !== "edit" || w.state !== "queued") continue;
      if (!("messageId" in w.target) || w.target.messageId !== result.id) continue;
      const followed: QueuedWrite = { ...w, version: result.version, base: contentOf(result) };
      this.#replace(followed);
      await this.#saveWrite(followed);
    }
  }

  async #move(
    w: QueuedWrite,
    event: WriteEvent,
    outcome: Outcome,
    error: WriteError | null,
    held?: boolean,
  ): Promise<QueuedWrite> {
    const state = kept(w.state, event);
    // A refusal means the server holds nothing of this write: a send's replay with its
    // client_message_id would have answered with the stored message instead. A deferral
    // keeps it dispatched only when the server may hold it.
    // A send with files to upload first reaches the server only once they are up (see
    // onWire()): killed while they upload, it is not one the server may hold.
    const dispatched =
      event === "dispatch"
        ? w.dispatched === true || !(w.kind === "send" && w.attachments.some(isLocal))
        : event === "refused"
          ? false
          : event === "deferred" && held !== undefined
            ? held
            : w.dispatched;
    const next: QueuedWrite = { ...w, state, error, dispatched };
    this.#replace(next);
    await this.#saveWrite(next);
    this.#host.changed(next, outcome);
    this.#checkSettled();
    return next;
  }

  async #remove(w: QueuedWrite, outcome: Outcome) {
    this.#queue = this.#queue.filter((q) => q.id !== w.id);
    if (!this.#forgotten)
      try {
        await this.#host.store.deleteWrite(w.id);
      } catch (e) {
        this.#host.reportStoreError(e);
      }
    this.#host.changed(w, outcome);
    this.#checkSettled();
  }

  #replace(w: QueuedWrite) {
    const i = this.#queue.findIndex((q) => q.id === w.id);
    if (i >= 0) this.#queue[i] = w;
  }

  async #saveWrite(w: QueuedWrite) {
    // After sign-out the store belongs to the next user: nothing of this one lands there.
    if (this.#forgotten) return;
    try {
      await this.#host.store.saveWrite(w);
    } catch (e) {
      this.#host.reportStoreError(e);
    }
  }
}

/** How many answered sends a write may still name by client_message_id. */
const SENT_KEPT = 500;

/** The state after `event`, for an event that keeps the write; #remove takes the others. */
function kept(state: WriteState, event: WriteEvent): WriteState {
  const next = transition(state, event);
  if (next === "removed") throw new WriteTransitionError(state, event);
  return next;
}

/**
 * Whether the app shows `w` from the queue as already applied, so a refusal drops it: a
 * reaction, a delete, or a change of your own members.
 */
const shownFromQueue = (w: QueuedWrite): boolean =>
  w.kind === "reaction" || w.kind === "delete" || w.kind === "readAll" || isMark(w);

/** A write shown from the queue that the server refused, which the queue no longer keeps. */
const refusedShown = (w: QueuedWrite): boolean => shownFromQueue(w) && w.state === "failed";

/** A message's text and metadata, the base of an edit made on it. */
const contentOf = (m: Message): EditBase => ({ text: m.text, metadata: m.metadata });
