// Presence: whether the users the app shows are online. The app follows the
// users on screen; the client sends Core the whole list in one `presence_sub` frame,
// again after every reconnect, and keeps each followed user's presence from the reply and
// the `presence` frames that follow.
//
// Core follows at most 100 users per socket and only users who share an active
// conversation with the signed-in user; it leaves the others out of its reply, so they
// have no presence here.

import { ChatError } from "./errors.js";
import type { components } from "./gen/openapi.js";
import { backoffMs } from "./http.js";
import { notify } from "./listeners.js";

type S = components["schemas"];

/** The most users a socket follows (openapi.yaml `SocketPresenceSub`). */
const MAX_FOLLOWED = 100;

/**
 * Whether a user is online: an app of theirs has a socket open in the foreground. A user
 * shows offline only 15 seconds after their last such socket closed or went to the
 * background, so a reconnect shows no change. `lastActiveAt` is when they were last
 * online, while offline; null while online, and always for a user who chose to be
 * invisible, who always shows offline.
 */
export interface UserPresence {
  userId: string;
  online: boolean;
  lastActiveAt: string | null;
}

/** The signed-in user's presence settings. */
export interface PresenceSettings {
  /** Others see the user offline, with no last active time; the user still sees them. */
  invisible: boolean;
}

function toPresence(p: S["Presence"]): UserPresence {
  return { userId: p.user_id, online: p.online, lastActiveAt: p.last_active_at };
}

/** @internal */
export function toPresenceSettings(s: S["PresenceSettings"]): PresenceSettings {
  return { invisible: s.invisible };
}

type PresenceClient = {
  readonly state: "connecting" | "connected" | "offline";
  sendFrame(op: string, d: unknown): Promise<unknown>;
};

type Listener = (presence: UserPresence) => void;
type ClearedListener = (userId: string) => void;
type SwitchListener = (enabled: boolean) => void;

/**
 * The presence of the users the app follows. Follow the users a screen shows when it
 * opens and stop when it closes; `ConversationHandle.followPresence()` and
 * `Inbox.followPresence()` do it for a conversation's members and for the inbox's newest
 * rows.
 */
export class Presence {
  readonly #client: PresenceClient;
  /** How many follows want each user, in the order they were first wanted. */
  readonly #wanted = new Map<string, number>();
  readonly #presence = new Map<string, UserPresence>();
  readonly #listeners = new Set<Listener>();
  readonly #clearedListeners = new Set<ClearedListener>();
  readonly #switchListeners = new Set<SwitchListener>();
  /** The list sent last, so a change that leaves it the same sends nothing. */
  #sent: string | null = null;
  /** Bumped for each frame sent; only the newest one's reply is applied. */
  #generation = 0;
  #scheduled = false;
  /** Set once Core refused presence as switched off in the environment, until the next connect. */
  #disabled = false;
  /** Failed sends in a row, which space out the next try. */
  #failures = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;

  /** @internal Created by ChatClient.presence. */
  constructor(client: PresenceClient) {
    this.#client = client;
  }

  /**
   * Follows `userIds` until the returned function is called. Follows add up: a user stays
   * followed while any follow wants them. Core follows the 100 users wanted most
   * recently, and only those who share an active conversation with you; the rest have no
   * presence. Ids may repeat across follows.
   */
  follow(userIds: readonly string[]): () => void {
    const ids = [...new Set(userIds)];
    for (const id of ids) {
      // Wanted again, it moves to the end: the newest follows are what the app shows now.
      const n = this.#wanted.get(id) ?? 0;
      this.#wanted.delete(id);
      this.#wanted.set(id, n + 1);
      // The last unfollow dropped what was heard, but an unfollow and a follow before the
      // list goes out (one view unmounted, another mounted) leave the list as sent, so
      // nothing would ask Core again: send it anyway.
      if (n === 0 && !this.#presence.has(id)) this.#sent = null;
    }
    this.#changed();
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      for (const id of ids) {
        const n = this.#wanted.get(id) ?? 0;
        if (n > 1) this.#wanted.set(id, n - 1);
        else {
          this.#wanted.delete(id);
          this.#presence.delete(id);
        }
      }
      this.#changed();
    };
  }

  /**
   * A followed user's presence as last heard, or undefined before Core answered, for a
   * user it does not follow for you, and when presence is switched off. While the client
   * is offline it is the last state heard; it is refreshed after the next connect.
   */
  get(userId: string): UserPresence | undefined {
    return this.#presence.get(userId);
  }

  /**
   * Whether presence is on in the environment, as last heard: false once Core refused
   * presence or said the environment switched it off (updateEnvironment's
   * `presenceEnabled`), until it says it is on again or the next connect.
   */
  get enabled(): boolean {
    return !this.#disabled;
  }

  /**
   * `changed` reports each followed user's presence when Core first answers for them and
   * each time it changes. `cleared` reports a user id dropped from Core's `presence_sub`
   * reply (for instance, past the 100-user limit or no longer sharing an active
   * conversation). `switched` reports the environment switching presence off or on: off,
   * `get()` answers undefined for everyone, so drop what the screen shows; on, the client
   * follows again by itself and `changed` follows. Returns a function that stops the
   * listener.
   */
  on(event: "changed", fn: Listener): () => void;
  on(event: "cleared", fn: ClearedListener): () => void;
  on(event: "switched", fn: SwitchListener): () => void;
  on(
    event: "changed" | "cleared" | "switched",
    fn: Listener | ClearedListener | SwitchListener,
  ): () => void {
    const listeners = (
      event === "changed"
        ? this.#listeners
        : event === "cleared"
          ? this.#clearedListeners
          : this.#switchListeners
    ) as Set<Listener | ClearedListener | SwitchListener>;
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /**
   * @internal After every welcome: the new socket follows no one until told. The
   * environment may have switched presence back on meanwhile, so it is asked again.
   */
  resubscribe() {
    this.#disabled = false;
    // A new connection starts the backoff over.
    this.#failures = 0;
    // The new socket follows no one: a client that follows no one has nothing to tell it,
    // unless the old socket followed someone and a frame naming them is resent with the
    // frames still unanswered.
    this.#sent = this.#wanted.size === 0 && (this.#sent ?? "[]") === "[]" ? "[]" : null;
    this.#send();
  }

  /** @internal On disconnect(): a retry would only find the client offline. */
  pause() {
    clearTimeout(this.#retry);
    this.#retry = undefined;
  }

  /** @internal Called for every `presence_switched` frame. */
  switched(enabled: boolean) {
    if (enabled) {
      // The socket follows no one yet: send the list again.
      this.#sent = null;
      this.#setDisabled(false);
      this.#send();
    } else {
      this.pause();
      // An answer on its way is about the list Core dropped.
      this.#generation++;
      // The socket follows no one now.
      this.#sent = "[]";
      this.#setDisabled(true);
    }
  }

  /** @internal Called for every `presence` frame. */
  receive(p: S["Presence"]) {
    if (!this.#wanted.has(p.user_id)) return;
    this.#set(toPresence(p));
  }

  #changed() {
    // A burst of follows, as when a screen opens, goes out as one frame.
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#send();
    });
  }

  #send() {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    if (this.#disabled || this.#client.state !== "connected") return;
    const ids = [...this.#wanted.keys()].slice(-MAX_FOLLOWED);
    const list = JSON.stringify(ids);
    if (list === this.#sent) return;
    this.#sent = list;
    const generation = ++this.#generation;
    this.#client.sendFrame("presence_sub", { user_ids: ids }).then(
      (d) => {
        // A late answer, after presence was switched off, fills nothing in again.
        if (generation !== this.#generation || this.#disabled) return;
        this.#failures = 0;
        const data = (d as S["PresenceList"]).data;
        // Core follows only the users it answered for: the others, such as a user who no
        // longer shares a conversation or one past the 100 sent, have no presence now.
        const followed = new Set(data.map((p) => p.user_id));
        for (const id of [...this.#presence.keys()]) {
          if (!followed.has(id)) {
            this.#presence.delete(id);
            notify(this.#clearedListeners, id);
          }
        }
        for (const p of data) this.receive(p);
      },
      (e: unknown) => {
        if (e instanceof ChatError && e.code === "presence_disabled") {
          this.#setDisabled(true);
        } else if (generation === this.#generation && e instanceof ChatError && e.retryable) {
          // Core could not answer now (503 unavailable): try the newest list again after
          // a backoff. A reconnect sends it anyway. A refused list is not sent again until
          // it changes.
          this.#sent = null;
          this.#retry = setTimeout(() => this.#send(), backoffMs(this.#failures++));
        }
      },
    );
  }

  #setDisabled(disabled: boolean) {
    if (disabled) this.#presence.clear();
    if (disabled === this.#disabled) return;
    this.#disabled = disabled;
    notify(this.#switchListeners, !disabled);
  }

  #set(p: UserPresence) {
    const held = this.#presence.get(p.userId);
    if (held && held.online === p.online && held.lastActiveAt === p.lastActiveAt) return;
    this.#presence.set(p.userId, p);
    notify(this.#listeners, p);
  }
}
