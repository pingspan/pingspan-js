// Background sync (ADR-0030, #1113): the work an app does when the system wakes it in the
// background, from a push or on a schedule. It catches the inbox, the unread totals and a
// pushed conversation up into the store, and sends the writes the user queued offline,
// within the few seconds the platform allows, so the app opens current and what the user
// sent while offline reaches the other members without opening it. Nothing here imports
// a task library: `BackgroundTaskPort` is the seam, and expo-background-task.ts adapts it.

import { parsePush } from "./push.ts";

/** The client calls background sync makes, as a `ChatClient` has them. */
export interface SyncClient {
  readonly state: "connecting" | "connected" | "offline";
  readonly appState: "foreground" | "background";
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  setAppState(state: "foreground" | "background"): void;
  writesSettled(timeoutMs: number): Promise<boolean>;
  conversation(id: string): { load(): Promise<unknown> };
  readonly inbox: { sync(): Promise<void>; readonly unread: { refresh(): Promise<void> } };
}

export interface SyncOptions {
  /** A conversation to catch up too: its latest messages go to the store. */
  conversationId?: string;
  /**
   * How long the whole run may take, 25 s unless given: iOS gives a woken app about 30 s,
   * and Android's background handler about 60 s.
   */
  timeoutMs?: number;
}

/** What a run did; a part that failed or ran out of time is false. */
export interface SyncResult {
  /** The inbox and unread totals were read and saved. */
  inbox: boolean;
  /** The pushed conversation was read and saved; null when none was asked for. */
  conversation: boolean | null;
  /** Every queued write was answered (failed writes wait for the user and do not count). */
  writesSettled: boolean;
}

const DEFAULT_TIMEOUT_MS = 25_000;

/** Whether `p` settled fulfilled within `ms`; never rejects. */
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    p.then(
      () => resolve(true),
      () => resolve(false),
    ).finally(() => clearTimeout(timer));
  });
}

/**
 * The runs on one client at a time: whether they opened its connection, the app state it
 * had before, and how many are still running. Runs overlap when pushes come in a burst or
 * a push comes during a scheduled run; the last one to end closes what the first opened.
 */
interface Session {
  owned: boolean;
  before: "foreground" | "background";
  runs: number;
}

const sessions = new WeakMap<SyncClient, Session>();

/**
 * Connects, catches the inbox, the unread totals and `conversationId` up into the store,
 * waits for the queued writes to be answered, and disconnects, all within `timeoutMs`.
 * A client already connected or connecting, as when the app is on screen, is caught up
 * the same way and left as it is; so is one the app brought to the foreground during the
 * run (`setAppState("foreground")`, as `followAppLifecycle` does). Runs that overlap on
 * one client share its connection, which the last of them closes, and the client's app
 * state is restored once it is closed. Never rejects: a part that failed or ran out of
 * time is false in the result.
 */
export async function syncInBackground(
  client: SyncClient,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const left = () => Math.max(0, deadline - Date.now());
  const asked = opts.conversationId ?? null;
  let session = sessions.get(client);
  if (session === undefined) {
    // Someone else's connection: the runs read alongside it and leave it as it is.
    session = { owned: client.state === "offline", before: client.appState, runs: 0 };
    sessions.set(client, session);
    if (session.owned) {
      // Not on screen: a message that comes while the run is connected is still pushed,
      // as a new connection would otherwise count as in the foreground and skip it.
      client.setAppState("background");
    }
  }
  session.runs++;
  try {
    // Connecting replays the queue; the reads go out once the socket is up. A run that
    // joins one still connecting reads alongside it.
    if (session.owned && client.state === "offline" && !(await within(client.connect(), left())))
      return { inbox: false, conversation: asked === null ? null : false, writesSettled: false };
    const [inbox, unread, conversation] = await Promise.all([
      within(client.inbox.sync(), left()),
      within(client.inbox.unread.refresh(), left()),
      asked === null ? Promise.resolve(null) : within(client.conversation(asked).load(), left()),
    ]);
    const writesSettled = await client.writesSettled(left()).catch(() => false);
    return { inbox: inbox && unread, conversation, writesSettled };
  } finally {
    if (--session.runs === 0) {
      sessions.delete(client);
      // The app came on screen meanwhile and connected for itself: the socket is its now.
      if (session.owned && client.appState === "background") {
        await client.disconnect().catch(() => undefined);
        // The app's next connection says what the app said before the runs, not background.
        if (session.before !== "background") client.setAppState(session.before);
      }
    }
  }
}

/**
 * Runs background sync for a PingSpan message push, catching its conversation up: call it
 * from the push library's background message handler, with the client the app builds
 * there. On iOS the handler runs only for a device registered with `backgroundSync`
 * (`managePushDevice`). Resolves with null, doing nothing, for any other push.
 */
export async function syncFromPush(
  data: Record<string, unknown> | undefined,
  client: SyncClient,
  opts: Omit<SyncOptions, "conversationId"> = {},
): Promise<SyncResult | null> {
  const push = parsePush(data);
  if (push?.type !== "message") return null;
  return syncInBackground(client, { ...opts, conversationId: push.conversationId });
}

/**
 * The platform's scheduled background work: expo-background-task, or the app's own over
 * WorkManager and BGTaskScheduler. `define` runs at startup, outside any component, since
 * the system may start the app for the task alone; `run` resolves with whether it worked.
 */
export interface BackgroundTaskPort {
  define(name: string, run: () => Promise<boolean>): void;
  register(name: string, opts: { minimumIntervalMinutes: number }): Promise<void>;
  unregister(name: string): Promise<void>;
}

export interface BackgroundSyncOptions {
  /** The task's name, `pingspan-background-sync` unless given. */
  name?: string;
  /**
   * The client to sync with, built as the app builds it (token, store), or null when no
   * user is signed in, which skips the run. The system may start the app for the task
   * alone, with no screen and no client yet.
   */
  client: () => SyncClient | null | Promise<SyncClient | null>;
  /** How long a run may take, 25 s unless given. */
  timeoutMs?: number;
}

export interface BackgroundSync {
  /**
   * Asks the system to run the sync about every `minimumIntervalMinutes` (15 at least;
   * 12 hours unless given). The system picks the times: Android waits at least the
   * interval, and iOS runs it when it sees fit, often overnight.
   */
  register(opts?: { minimumIntervalMinutes?: number }): Promise<void>;
  /** Stops the scheduled runs, as at sign-out. */
  unregister(): Promise<void>;
}

/**
 * Defines scheduled background sync on `port`: each run builds the client, sends the
 * writes queued offline and catches the inbox and unread totals up. Call it once at
 * startup, outside any component, then `register()` once a user is signed in. Best effort:
 * the system decides when, and runs nothing after the user force-quits the app on iOS.
 */
export function defineBackgroundSync(
  port: BackgroundTaskPort,
  opts: BackgroundSyncOptions,
): BackgroundSync {
  const name = opts.name ?? "pingspan-background-sync";
  port.define(name, async () => {
    try {
      const client = await opts.client();
      if (client === null) return true;
      const r = await syncInBackground(
        client,
        opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs },
      );
      return r.inbox && r.writesSettled;
    } catch {
      return false;
    }
  });
  return {
    register: ({ minimumIntervalMinutes = 12 * 60 } = {}) =>
      port.register(name, { minimumIntervalMinutes: Math.max(15, minimumIntervalMinutes) }),
    unregister: () => port.unregister(name),
  };
}
