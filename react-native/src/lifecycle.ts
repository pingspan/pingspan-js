// The app's lifecycle drives the client's socket (ADR-0030): it closes in the background,
// once the user's writes are answered or a few seconds have passed, and opens again in the
// foreground. iOS's `inactive` (the notification center, an incoming call) keeps it open
// but tells the server the app is not on screen, so pushes still reach the device. While
// the app is on screen, the network coming back reconnects at once instead of after the
// rest of the backoff.
//
// The phases, one closed set with every move in TRANSITIONS (ARCH-10):
//
//   foreground --inactive--> covered --active--> foreground
//   foreground | covered --background--> draining --settled--> background
//   draining | background --active--> foreground
//   any --stop--> stopped
//
// It starts in foreground, the state connect() opens the socket in, and takes the app
// state at the start as its first event: an app the OS started in the background, for a
// push or a background fetch, drains and closes the socket connect() opened.
//
// This file takes the app state and network sources as arguments, so it runs in Node
// tests; app-lifecycle.ts binds React Native's AppState and NetInfo.

import { type ChatClient, ChatError } from "@pingspan/sdk";

/** The client calls the lifecycle makes; `appState` is read at the start, when given. */
export type LifecycleClient = Pick<
  ChatClient,
  "connect" | "disconnect" | "setAppState" | "reconnectNow" | "writesSettled"
> &
  Partial<Pick<ChatClient, "appState">>;

/** React Native's `AppState`, as far as the lifecycle reads it. */
export interface AppStateSource {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
}

/** NetInfo's state, as far as the lifecycle reads it. */
export interface NetworkState {
  isConnected: boolean | null;
  isInternetReachable?: boolean | null;
}

/** NetInfo, as far as the lifecycle reads it: `addEventListener` returns the unsubscribe. */
export interface NetworkSource {
  addEventListener(listener: (state: NetworkState) => void): () => void;
}

export interface LifecycleOptions {
  /**
   * How long the app waits in the background for the user's writes to be answered before
   * the socket closes: 5000 ms unless given. iOS suspends an app about five seconds after
   * it leaves the screen, so a longer wait does not run.
   */
  drainMs?: number;
  /** Called with an error from reopening the socket in the foreground. */
  onError?: (error: unknown) => void;
}

export type LifecyclePhase = "foreground" | "covered" | "draining" | "background" | "stopped";

type LifecycleEvent = "active" | "inactive" | "background" | "settled" | "stop";

const TRANSITIONS: Record<LifecyclePhase, Partial<Record<LifecycleEvent, LifecyclePhase>>> = {
  foreground: {
    active: "foreground",
    inactive: "covered",
    background: "draining",
    stop: "stopped",
  },
  covered: { active: "foreground", inactive: "covered", background: "draining", stop: "stopped" },
  draining: {
    active: "foreground",
    inactive: "draining",
    background: "draining",
    settled: "background",
    stop: "stopped",
  },
  background: {
    active: "foreground",
    inactive: "background",
    background: "background",
    stop: "stopped",
  },
  stopped: {},
};

/** The lifecycle was given an event its phase does not take: a bug in the lifecycle. */
export class LifecycleTransitionError extends Error {
  readonly phase: LifecyclePhase;
  readonly event: string;

  constructor(phase: LifecyclePhase, event: string) {
    super(`The app lifecycle in phase ${phase} does not take ${event}.`);
    this.name = "LifecycleTransitionError";
    this.phase = phase;
    this.event = event;
  }
}

/** The phase after `event`; throws when `phase` does not take it. */
export function transition(phase: LifecyclePhase, event: LifecycleEvent): LifecyclePhase {
  const next = TRANSITIONS[phase][event];
  if (next === undefined) throw new LifecycleTransitionError(phase, event);
  return next;
}

/** The lifecycle event of an AppState value; null for the ones it ignores. */
function eventOf(state: string | null | undefined): LifecycleEvent | null {
  if (state === "active" || state === "inactive" || state === "background") return state;
  // "unknown", "extension" (an iOS app extension) and no state yet say nothing about the
  // screen.
  return null;
}

const DRAIN_MS = 5000;

/**
 * Follows the app's state and network with `client`'s socket until the returned function
 * is called, as at sign-out. Start it after `client.connect()`. Takes the sources as
 * arguments; apps call `followAppLifecycle`, which passes React Native's.
 */
export function trackLifecycle(
  client: LifecycleClient,
  sources: { appState: AppStateSource; network: NetworkSource },
  opts: LifecycleOptions = {},
): { phase(): LifecyclePhase; stop(): void } {
  const drainMs = opts.drainMs ?? DRAIN_MS;
  let phase: LifecyclePhase = "foreground";
  // Each wait for the writes gets a number, so one a later move cut short ends nothing.
  let drain = 0;

  const move = (event: LifecycleEvent) => {
    const from = phase;
    phase = transition(from, event);
    enter(from, phase);
  };

  const enter = (from: LifecyclePhase, to: LifecyclePhase) => {
    if (from === to) return;
    switch (to) {
      case "covered":
        client.setAppState("background");
        return;
      case "draining": {
        if (from === "foreground") client.setAppState("background");
        const run = ++drain;
        void client.writesSettled(drainMs).then(() => {
          if (run === drain && phase === "draining") move("settled");
        });
        return;
      }
      case "background":
        void client.disconnect();
        return;
      case "foreground":
        drain++;
        // Before connect(), so the state is right whichever socket reaches the server.
        client.setAppState("foreground");
        // A connect cancelled by the next background is not a failure.
        if (from === "background")
          client.connect().catch((e: unknown) => {
            if (!(e instanceof ChatError && e.code === "connect_cancelled")) opts.onError?.(e);
          });
        return;
      case "stopped":
        drain++;
        return;
    }
  };

  const first = eventOf(sources.appState.currentState);
  if (first !== null) move(first);
  // A background sync run (background-sync.ts) may have set the client to background
  // before the app came on screen: a lifecycle that starts there says it is not.
  if (phase === "foreground" && client.appState === "background") client.setAppState("foreground");

  const appState = sources.appState.addEventListener("change", (state) => {
    const event = eventOf(state);
    if (event !== null && phase !== "stopped") move(event);
  });
  const network = sources.network.addEventListener((state) => {
    const up = state.isConnected === true && state.isInternetReachable !== false;
    if (up && (phase === "foreground" || phase === "covered")) client.reconnectNow();
  });

  return {
    phase: () => phase,
    stop() {
      if (phase === "stopped") return;
      appState.remove();
      network();
      move("stop");
    },
  };
}
