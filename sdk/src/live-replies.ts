// The text and status of the AI replies streaming in one conversation, as the
// device has them: Core sends a reply's text as `message.delta` frames with offsets in
// Unicode code points and what its agent is doing as `agent_status`, both live only. This
// joins the deltas without overlap, finds the gaps a dropped frame leaves, and forgets a
// reply once it ended. Pure: the handle sends the syncs a gap asks for.

import type { AgentState, AgentStatus, MessageDelta } from "./types.js";

/**
 * One streaming reply: its text so far, the text's length in code points, its agent (the
 * message's sender, null until its message or a status names it) and its status.
 */
interface Live {
  text: string;
  length: number;
  agentId: string | null;
  status: AgentStatus | null;
}

/** What a delta did: grew the text, showed a gap to sync over, or nothing (already held). */
export type DeltaResult =
  | { kind: "grew"; delta: MessageDelta }
  | { kind: "gap" }
  | { kind: "held" };

/** How many ended replies are remembered, to drop their late frames. */
const ENDED_KEPT = 200;

/** The number of Unicode code points in `s`. */
const points = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

/** `s` without its first `n` code points. */
const dropPoints = (s: string, n: number): string => {
  let i = 0;
  for (const c of s) {
    if (n-- <= 0) break;
    i += c.length;
  }
  return s.slice(i);
};

export class LiveReplies {
  readonly #live = new Map<string, Live>();
  /** Replies that ended, oldest first: a delta or status sent before the end may come after it. */
  readonly #ended = new Set<string>();
  /** The statuses now, oldest reply first; a new array at each change, so a UI compares by identity. */
  #statuses: readonly AgentStatus[] = [];

  /** Whether `messageId` is a reply held as streaming. */
  has(messageId: string): boolean {
    return this.#live.has(messageId);
  }

  /** The ids of the replies held as streaming. */
  ids(): string[] {
    return [...this.#live.keys()];
  }

  /** The text so far of a reply held as streaming, or undefined. */
  text(messageId: string): string | undefined {
    return this.#live.get(messageId)?.text;
  }

  /** What each streaming reply's agent is doing, oldest reply first. */
  statuses(): readonly AgentStatus[] {
    return this.#statuses;
  }

  /**
   * Holds a streaming reply from its start, with no text yet: its deltas follow from offset
   * 0. False when it is already held or already ended.
   */
  start(messageId: string, agentId: string | null): boolean {
    if (this.#ended.has(messageId)) return false;
    const known = this.#live.get(messageId);
    if (known !== undefined) {
      known.agentId ??= agentId;
      return false;
    }
    this.#held(messageId).agentId = agentId;
    return true;
  }

  /**
   * Applies a `message.delta`. A delta that starts behind the text held is trimmed to what
   * is new; one that starts past it is a gap, which a sync repairs. A reply not held yet
   * (its message came from history, or before this device heard its start) is held from
   * here, so a first delta past offset 0 is a gap too.
   */
  delta(d: MessageDelta): DeltaResult {
    if (this.#ended.has(d.messageId)) return { kind: "held" };
    const live = this.#held(d.messageId);
    if (d.offset > live.length) return { kind: "gap" };
    const text = dropPoints(d.text, live.length - d.offset);
    if (text === "") return { kind: "held" };
    const offset = live.length;
    live.text += text;
    live.length += points(text);
    return { kind: "grew", delta: { ...d, offset, text } };
  }

  /**
   * Takes a sync's answer for a streaming reply: its text so far and its last status. The
   * text replaces what is held unless what is held is longer, from deltas that came after
   * the answer was made. Returns the delta from offset 0 when the text changed. A status
   * of a reply whose agent is not known yet waits for its next `agent_status`.
   */
  synced(
    conversationId: string,
    messageId: string,
    text: string,
    length: number,
    status: { state: AgentState; label: string | null } | null,
  ): { delta: MessageDelta | null; statusChanged: boolean } {
    if (this.#ended.has(messageId)) return { delta: null, statusChanged: false };
    const live = this.#held(messageId);
    let delta: MessageDelta | null = null;
    if (length > live.length) {
      live.text = text;
      live.length = length;
      delta = { conversationId, messageId, offset: 0, text };
    }
    if (status !== null && live.agentId === null) return { delta, statusChanged: false };
    const full =
      status === null
        ? null
        : { conversationId, messageId, userId: live.agentId as string, ...status };
    return { delta, statusChanged: this.#setStatus(messageId, live, full) };
  }

  /**
   * Takes an `agent_status` frame: `state` null means the reply ended. Returns whether the
   * statuses changed.
   */
  status(s: AgentStatus | { messageId: string; state: null }): boolean {
    if (this.#ended.has(s.messageId)) return false;
    if (s.state === null) {
      const live = this.#live.get(s.messageId);
      return live !== undefined && this.#setStatus(s.messageId, live, null);
    }
    const live = this.#held(s.messageId);
    live.agentId = s.userId;
    return this.#setStatus(s.messageId, live, s);
  }

  /** The reply held for `messageId`, held from now on with no text when it was not. */
  #held(messageId: string): Live {
    let live = this.#live.get(messageId);
    if (live === undefined) {
      live = { text: "", length: 0, agentId: null, status: null };
      this.#live.set(messageId, live);
    }
    return live;
  }

  /**
   * Forgets a reply that ended, and drops its late frames from now on. Returns whether its
   * status was showing.
   */
  end(messageId: string): boolean {
    this.#ended.delete(messageId);
    this.#ended.add(messageId);
    if (this.#ended.size > ENDED_KEPT)
      this.#ended.delete(this.#ended.values().next().value as string);
    const live = this.#live.get(messageId);
    if (live === undefined) return false;
    this.#live.delete(messageId);
    return live.status !== null && this.#rebuildStatuses();
  }

  /**
   * Forgets every reply without taking it for ended, as when the conversation's history was
   * reset: one still streaming is held again once its message is. Returns the ids of the
   * replies whose status was showing.
   */
  clear(): string[] {
    const showing: string[] = [];
    for (const [id, live] of this.#live) if (live.status !== null) showing.push(id);
    this.#live.clear();
    if (showing.length > 0) this.#rebuildStatuses();
    return showing;
  }

  #setStatus(messageId: string, live: Live, status: AgentStatus | null): boolean {
    const before = live.status;
    if (
      before === status ||
      (before !== null &&
        status !== null &&
        before.state === status.state &&
        before.label === status.label &&
        before.userId === status.userId)
    )
      return false;
    live.status = status && { ...status, messageId };
    return this.#rebuildStatuses();
  }

  #rebuildStatuses(): true {
    const next: AgentStatus[] = [];
    for (const live of this.#live.values()) if (live.status !== null) next.push(live.status);
    this.#statuses = next;
    return true;
  }
}
