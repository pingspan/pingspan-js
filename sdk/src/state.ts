// Reactive state the SDK keeps for a UI to read (ADR-0058): a value read with get() and a
// subscribe() that says when it changed. React reads it with useSyncExternalStore; any
// other UI can do the same with its own binding.

/**
 * A value the SDK keeps current. get() returns the same object until the value changes,
 * so a UI can compare snapshots by identity; a changed value is a new object, and the
 * parts of it that did not change keep their identity. subscribe() calls the listener
 * once after each batch of changes, never during one: a burst, such as a catch-up that
 * brings two hundred messages, is one call.
 */
export interface ReadableState<T> {
  get(): T;
  /** Calls `listener` after the value changed; returns a function that stops it. */
  subscribe(listener: () => void): () => void;
}

/**
 * @internal A ReadableState whose value `read` builds again, at most once per change, the
 * first time get() asks for it after changed(). Listeners are told in a timer task, as
 * TanStack Query's notifyManager does: a message's delivery spans many microtasks (store
 * writes, the change feed), so a microtask would tell them once per message of a burst.
 */
export class State<T> implements ReadableState<T> {
  readonly #read: () => T;
  #value: T | undefined;
  #stale = true;
  #told = true;
  readonly #listeners = new Set<() => void>();

  constructor(read: () => T) {
    this.#read = read;
  }

  get(): T {
    if (this.#stale) {
      this.#value = this.#read();
      this.#stale = false;
    }
    return this.#value as T;
  }

  subscribe(listener: () => void): () => void {
    // The same function twice is two subscriptions, as a UI that subscribes twice expects
    // two unsubscribes to work.
    const entry = () => listener();
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }

  /** The value changed: get() reads it again, and the listeners are told once. */
  changed() {
    this.#stale = true;
    if (!this.#told) return;
    this.#told = false;
    setTimeout(() => {
      this.#told = true;
      for (const listener of [...this.#listeners]) listener();
    }, 0);
  }
}

/**
 * Where a first read stands (ARCH-10): `idle` before it starts, `loading` while nothing is
 * shown, `ready` once something is, and `error` when it failed with nothing to show. A
 * failure while ready stays ready, with the error beside it.
 */
export type LoadStatus = "idle" | "loading" | "ready" | "error";

/** `read`: a read starts; `shown`: it has something to show; `failed`; `reset`: start over. */
export type LoadEvent = "read" | "shown" | "failed" | "reset";

/** Where a read of older messages stands: `idle` between reads. */
export type OlderStatus = "idle" | "loading" | "error";

/** `load`: a read starts; `loaded`; `failed`; `reset`: history started over. */
export type OlderEvent = "load" | "loaded" | "failed" | "reset";

const LOAD: Record<LoadStatus, Partial<Record<LoadEvent, LoadStatus>>> = {
  idle: { read: "loading", reset: "idle" },
  loading: { shown: "ready", failed: "error", reset: "idle" },
  ready: { read: "ready", shown: "ready", failed: "ready", reset: "idle" },
  error: { read: "loading", reset: "idle" },
};

const OLDER: Record<OlderStatus, Partial<Record<OlderEvent, OlderStatus>>> = {
  idle: { load: "loading", reset: "idle" },
  loading: { loaded: "idle", failed: "error", reset: "idle" },
  error: { load: "loading", reset: "idle" },
};

/** A status was given an event it does not take: a bug in the SDK. */
class StatusTransitionError extends Error {
  constructor(status: string, event: string) {
    super(`A ${status} read does not take ${event}.`);
    this.name = "StatusTransitionError";
  }
}

/** @internal The status after `event`; throws when `status` does not take it. */
export function loadTransition(status: LoadStatus, event: LoadEvent): LoadStatus {
  const next = LOAD[status][event];
  if (next === undefined) throw new StatusTransitionError(status, event);
  return next;
}

/** @internal The older-page status after `event`; throws when `status` does not take it. */
export function olderTransition(status: OlderStatus, event: OlderEvent): OlderStatus {
  const next = OLDER[status][event];
  if (next === undefined) throw new StatusTransitionError(status, event);
  return next;
}

/**
 * @internal One read that callers share, with its load status: a call while it runs asks
 * for one more pass and waits for it, so a change made during a read is read too. Each
 * status change calls `changed`; `starting` runs when a read moves the status to loading.
 */
export class RepeatedRead {
  status: LoadStatus = "idle";
  /** Why the latest read failed, or null. */
  error: unknown = null;
  #running: Promise<void> | null = null;
  #again = false;
  readonly #pass: () => Promise<void>;
  readonly #changed: () => void;
  readonly #starting: () => void;

  constructor(pass: () => Promise<void>, changed: () => void, starting: () => void = () => {}) {
    this.#pass = pass;
    this.#changed = changed;
    this.#starting = starting;
  }

  /** The read running now, or null. */
  get running(): Promise<void> | null {
    return this.#running;
  }

  /**
   * Something shows before the read running ends, such as what a store held: a loading
   * read is ready from now on, and a failure leaves it ready, with the error beside it.
   */
  show() {
    if (this.status !== "loading") return;
    this.status = loadTransition(this.status, "shown");
    this.#changed();
  }

  /** Starts a read, or asks the running one for another pass. Rejects when it fails. */
  run(): Promise<void> {
    if (this.#running !== null) {
      this.#again = true;
      return this.#running;
    }
    const next = loadTransition(this.status, "read");
    if (next === "loading") this.#starting();
    this.status = next;
    this.#changed();
    const run = this.#loop().then(
      () => {
        if (this.#running === run) this.#running = null;
        this.status = loadTransition(this.status, "shown");
        this.error = null;
        this.#changed();
      },
      (e: unknown) => {
        if (this.#running === run) this.#running = null;
        this.error = e;
        this.status = loadTransition(this.status, "failed");
        this.#changed();
        throw e;
      },
    );
    this.#running = run;
    return run;
  }

  async #loop() {
    do {
      this.#again = false;
      await this.#pass();
    } while (this.#again);
  }
}
