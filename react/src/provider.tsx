import { ChatClient, type ChatClientOptions, ChatError, type ChatStore } from "@pingspan/sdk";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { PingSpanContext, type PingSpanContextValue } from "./context.js";

/**
 * Something that runs beside the client while the provider is mounted, such as
 * `@pingspan/react-native`'s app lifecycle or push device. The provider starts it right
 * after it calls `connect()`, stops it before it disconnects, and calls its `signOut()`, if
 * it has one, before the client signs out.
 */
export type ClientPlugin = (client: ChatClient) => PluginInstance;

export interface PluginInstance {
  stop(): void;
  signOut?(): Promise<void>;
}

/** The provider runs a client it creates for `userId`. */
export interface OwnedClientProps extends Omit<ChatClientOptions, "userId" | "store"> {
  /**
   * The signed-in user, or null while there is none (before sign-in or onboarding): the
   * hooks are idle then and the suspense hooks wait. A new id signs nothing out: the
   * provider creates a new client for that user and keeps its children mounted; the hooks
   * move to the new client.
   */
  userId: string | null;
  /**
   * Where the client keeps what it delivered. A promise, such as `openSQLiteStore()`'s, is
   * waited for by the client, not by rendering: create it once, outside render, and pass
   * the same one every time. A new store or promise creates a new client, as after
   * opening again a store that would not open. Without a `deviceId`, the client names the
   * store's.
   */
  store?: ChatStore | Promise<ChatStore>;
  /** Started with the client, in order; read when the client is created. */
  plugins?: readonly ClientPlugin[];
  /**
   * A failure the client cannot recover from, such as a revoked token: it has stopped.
   * Also called when the first connect() fails; the client is still usable then.
   */
  onError?: (error: unknown) => void;
  children?: ReactNode;
}

/** The provider shares a client the app runs itself: it neither connects nor disconnects it. */
export interface ExternalClientProps {
  client: ChatClient;
  children?: ReactNode;
}

export type PingSpanProviderProps = OwnedClientProps | ExternalClientProps;

/**
 * Makes a PingSpan client available to the hooks below it. Given a `userId` and a `token`,
 * it creates the client, connects it while mounted and disconnects it when unmounted or
 * replaced. A new `userId`, `store`, fixed (string) `token`, `apiUrl`, `wsUrl`,
 * `transport`, `longPollUrl` or `deviceId` replaces the client (`plugins` are read when
 * the client is created); the children stay mounted. `userId={null}` runs no client. A token
 * function is read at each connect and is the better choice: the client keeps running.
 * Given a `client`, it only shares it.
 */
export function PingSpanProvider(props: PingSpanProviderProps): ReactNode {
  if ("client" in props && props.client !== undefined) return <ExternalClient {...props} />;
  if (!("userId" in props)) {
    throw new Error("<PingSpanProvider> requires either a client or userId and token.");
  }
  return <OwnedClient {...props} />;
}

function ExternalClient({ client, children }: ExternalClientProps) {
  const value = useMemo<PingSpanContextValue>(
    () => ({ client, signOut: () => client.signOut(), waitForUser: NEVER }),
    [client],
  );
  return <PingSpanContext value={value}>{children}</PingSpanContext>;
}

/** A number per store object, so a new store (a reopened one) makes a new client. */
const storeIds = new WeakMap<object, number>();
let lastStoreId = 0;
function storeId(store: OwnedClientProps["store"]): number | null {
  if (store === undefined) return null;
  let id = storeIds.get(store);
  if (id === undefined) {
    id = ++lastStoreId;
    storeIds.set(store, id);
  }
  return id;
}

/** What makes a new client: the options a running client cannot take on. */
function clientKey(props: OwnedClientProps): string | null {
  if (props.userId === null) return null;
  return JSON.stringify([
    storeId(props.store),
    props.userId,
    typeof props.token === "string" ? props.token : null,
    props.apiUrl ?? null,
    props.wsUrl ?? null,
    props.transport ?? null,
    props.longPollUrl ?? null,
    props.deviceId ?? null,
  ]);
}

/** One client the provider runs, with its plugins and sign-out. */
interface Run {
  key: string;
  userId: string;
  client: ChatClient;
  /** The latest `token` prop while this client is the provider's. */
  token: { current: OwnedClientProps["token"] };
  plugins: readonly ClientPlugin[];
  /** Where this client's life stands (ARCH-10); only `move` changes it. */
  phase: Phase;
  /** The provider this client belongs to, to tell whether a newer client runs there. */
  provider: { run: Run | null };
  /** Renders the provider again once the client signed out. */
  onSignedOut: () => void;
  /**
   * The terminal failure the error event reported. connect() rejects with it too, now
   * and in every later run of the effect (a remount, Fast Refresh): it is reported once.
   */
  reported: unknown;
}

/**
 * A provider client's life. `stopped` is a client the effect's cleanup ended (replaced,
 * unmounted, or StrictMode's first run), keeping the plugins it stopped so a later sign-out
 * still signs them out; StrictMode starts it again. A sign-out that failed can be tried
 * again; one that succeeded leaves the provider without a user until `userId` changes.
 */
type Phase =
  | { kind: "new" }
  | { kind: "running"; plugins: readonly PluginInstance[] }
  | { kind: "stopped"; plugins: readonly PluginInstance[] }
  | { kind: "signingOut"; done: Promise<void>; again: boolean }
  | { kind: "signOutFailed"; plugins: readonly PluginInstance[] }
  | { kind: "signedOut"; plugins: readonly PluginInstance[] };

type PhaseEvent =
  | { type: "start"; plugins: readonly PluginInstance[] }
  | { type: "stop" }
  | { type: "signOut"; done: Promise<void> }
  | { type: "signOutFailed"; plugins: readonly PluginInstance[] }
  | { type: "signedOut"; plugins: readonly PluginInstance[] };

/** The phase after `event`; throws for a move the table does not allow. */
function next(phase: Phase, event: PhaseEvent): Phase {
  switch (event.type) {
    case "start":
      if (phase.kind === "new" || phase.kind === "stopped")
        return { kind: "running", plugins: event.plugins };
      break;
    case "stop":
      if (phase.kind === "running") return { kind: "stopped", plugins: phase.plugins };
      break;
    case "signOut":
      if (phase.kind !== "signingOut")
        return { kind: "signingOut", done: event.done, again: phase.kind === "signedOut" };
      break;
    case "signOutFailed":
      if (phase.kind === "signingOut") return { kind: "signOutFailed", plugins: event.plugins };
      break;
    case "signedOut":
      if (phase.kind === "signingOut") return { kind: "signedOut", plugins: event.plugins };
      break;
  }
  throw new Error(`PingSpanProvider: no move ${phase.kind} -> ${event.type}.`);
}

function move(run: Run, event: PhaseEvent): void {
  run.phase = next(run.phase, event);
}

/**
 * Whether the client signed out, also while a sign-out tried again for its plugins runs:
 * the provider then has no user.
 */
function signedOut(run: Run): boolean {
  const p = run.phase;
  return p.kind === "signedOut" || (p.kind === "signingOut" && p.again);
}

/** Whether the client is signing out or signed out (or failed to): it runs no more. */
function leaving(run: Run): boolean {
  const k = run.phase.kind;
  return k === "signingOut" || k === "signOutFailed" || k === "signedOut";
}

/** A promise the suspense hooks wait on while there is no user; never settles. */
const NEVER: Promise<void> = new Promise(() => {});

/** What the provider keeps across renders. */
interface Held {
  key: string | null;
  run: Run | null;
  /**
   * The user a sign-out left the provider without, kept while `userId` stays the same, so
   * another option changing makes no client for them; null otherwise.
   */
  signedOutUser: string | null;
  /**
   * The client that signed out (or is signing out, or failed to) when `userId` or another
   * option changed, kept until the provider makes a new client: a sign-out tried again from
   * a render with no user still reaches the plugins whose sign-out failed.
   */
  gone: Run | null;
}

interface Waiter {
  promise: Promise<void>;
  resolve: () => void;
}

function waiter(): Waiter {
  let resolve = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function OwnedClient(props: OwnedClientProps) {
  const { store, plugins, onError, children, token, userId, ...options } = props;
  const latestOnError = useRef(onError);

  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The client this provider runs now, for a sign-out of one it replaced.
  const [provider] = useState<{ run: Run | null }>(() => ({ run: null }));
  const key = clientKey(props);
  const create = (): Held => {
    if (key === null || userId === null)
      return { key: null, run: null, signedOutUser: null, gone: null };
    // Each client reads its own latest token: one the provider replaced must never ask the
    // next user's token function, which an in-flight request or a stale write would use.
    const latestToken: Run["token"] = { current: token };
    // Creating a client touches neither the store nor the network (#633), so one a
    // discarded render made is only garbage.
    const client = new ChatClient({
      ...options,
      userId,
      ...(store === undefined ? {} : { store }),
      // A new fixed token is a new client (clientKey); a function is read at each call, so
      // an inline one works.
      token:
        typeof token === "string"
          ? token
          : () => (typeof latestToken.current === "function" ? latestToken.current : token)(),
    });
    return {
      key,
      signedOutUser: null,
      gone: null,
      run: {
        key,
        userId,
        client,
        token: latestToken,
        plugins: plugins ?? [],
        phase: { kind: "new" },
        provider,
        onSignedOut: rerender,
        reported: undefined,
      },
    };
  };
  const [held, setHeld] = useState(create);
  // A new user, or an option only a new client takes, replaces the client during render,
  // as React's "storing information from previous renders" does: the children keep their
  // place in the tree, so nothing below remounts. The old client ends in its effect's
  // cleanup, after the new one committed; the new one takes the store over (#652).
  let current = held;
  if (held.key !== key) {
    // A sign-out lasts until `userId` changes: a new token, store or URL for the user who
    // left makes no client for them.
    const left = held.run && signedOut(held.run) ? held.run.userId : held.signedOutUser;
    // Setting `userId` to null after a sign-out, as the docs say, keeps that client for a
    // sign-out tried again; a new client takes the provider over instead.
    const gone = held.run !== null && leaving(held.run) ? held.run : held.gone;
    if (left !== null && left === userId) current = { key, run: null, signedOutUser: left, gone };
    else {
      current = create();
      if (current.run === null) current = { ...current, gone };
    }
    setHeld(current);
  }
  // A client that signed out leaves the provider without a user, as `userId={null}` does,
  // until `userId` changes: its hooks show nothing of the user who left.
  const run = current.run !== null && !signedOut(current.run) ? current.run : null;
  // Keeps the latest token and onError for the client the provider runs now, and which
  // client that is; a replaced client keeps the token it had (see create). Only writes refs.
  useLayoutEffect(() => {
    if (run !== null) run.token.current = token;
    latestOnError.current = onError;
    provider.run = run;
  }, [provider, run, token, onError]);

  // While there is no user, the suspense hooks wait on one promise, which the next user
  // settles so they render again (a lazily set ref, as React allows).
  const waiting = useRef<Waiter | null>(null);
  if (run === null && waiting.current === null) waiting.current = waiter();
  const waitForUser = run === null && waiting.current !== null ? waiting.current.promise : NEVER;
  // Only settles that promise and clears the ref (RH-5): the suspended hooks are not
  // subscribed to anything a render could notify, so the commit that gives a user wakes them.
  useLayoutEffect(() => {
    if (run === null || waiting.current === null) return;
    waiting.current.resolve();
    waiting.current = null;
  }, [run]);

  useEffect(() => {
    if (run === null) return;
    const { client } = run;
    if (leaving(run) || client.signedOut) return;
    let active = true;
    const offError = client.on("error", (e) => {
      run.reported = e;
      latestOnError.current?.(e);
    });
    // A connect that this effect's cleanup, StrictMode's remount, signOut or disconnect()
    // cut short is not a failure to report.
    client.connect().catch((e: unknown) => {
      if (
        active &&
        e !== run.reported &&
        !leaving(run) &&
        !(e instanceof ChatError && e.code === "connect_cancelled")
      ) {
        latestOnError.current?.(e);
      }
    });
    const end = () => {
      active = false;
      // A sign-out already took the plugins over; otherwise they stop here and wait, as
      // `stopped`, for a sign-out that may still come.
      const phase = run.phase;
      try {
        if (phase.kind === "running") {
          move(run, { type: "stop" });
          stopList(phase.plugins);
        }
      } finally {
        offError();
        // A connect() still reading its token or waiting for welcome cancels cleanly.
        void client.disconnect();
      }
    };
    const started: PluginInstance[] = [];
    try {
      for (const start of run.plugins) started.push(start(client));
    } catch (e) {
      // React runs no cleanup for an effect that threw: end the client here without
      // letting a plugin stop error mask the startup failure.
      active = false;
      offError();
      void client.disconnect();
      try {
        stopList(started);
      } catch {
        // Preserve the plugin startup error `e`.
      }
      throw e;
    }
    // StrictMode's second run starts the plugins again: the ones its cleanup stopped are
    // gone, not waiting for a sign-out.
    move(run, { type: "start", plugins: started });
    return end;
  }, [run]);

  // With no user, a sign-out still reaches the client that signed out, so a retry signs out
  // the plugins whose sign-out failed.
  const gone = current.run ?? current.gone;
  const value = useMemo<PingSpanContextValue>(
    () =>
      run === null
        ? {
            client: null,
            signOut: () => (gone === null ? Promise.resolve() : signOut(gone)),
            waitForUser,
          }
        : { client: run.client, signOut: () => signOut(run), waitForUser },
    [run, gone, waitForUser],
  );
  return <PingSpanContext value={value}>{children}</PingSpanContext>;
}

/**
 * Signs `run`'s user out: the plugins' sign-outs first (the push device needs the client
 * still signed in), then the client's. A second call while one runs returns the same. A
 * call after one that failed signs out again the plugins whose sign-out failed, then the
 * client if its own failed; the client is signed out by then, so such a plugin must sign
 * out without it, as the push device's removal over REST does.
 */
function signOut(run: Run): Promise<void> {
  const before = run.phase;
  if (before.kind === "signingOut") return before.done;
  if (before.kind === "signedOut" && before.plugins.length === 0) return Promise.resolve();
  let finish: () => void = () => {};
  let fail: (e: unknown) => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  // Takes the plugins over before any await, so a concurrent unmount neither stops them
  // while sign-out runs nor stops them twice.
  move(run, { type: "signOut", done });
  const active = before.kind === "running" ? before.plugins : [];
  // Plugins a replacement stopped are signed out only while no newer user runs in the
  // provider: that user's push registration already moved the device's token to them, and
  // the old push device's sign-out would invalidate it.
  const noNewerRun = () => run.provider.run === null || run.provider.run === run;
  const stopped = before.kind === "stopped" && noNewerRun() ? before.plugins : [];
  // A sign-out tried again signs out again the plugins whose sign-out failed before; as
  // above, only while no newer client runs in the provider.
  const retried =
    (before.kind === "signOutFailed" || before.kind === "signedOut") && noNewerRun()
      ? before.plugins
      : [];
  void (async () => {
    // One plugin that fails, offline for one, must not keep the client's data on the
    // device.
    let failure: unknown = null;
    const unsigned: PluginInstance[] = [];
    for (const plugin of [...active, ...stopped, ...retried]) {
      // A newer client that came while an earlier plugin's sign-out ran took the device's
      // push token over: the stopped and retried plugins are left alone from then on.
      if (!active.includes(plugin) && !noNewerRun()) continue;
      try {
        await plugin.signOut?.();
      } catch (e) {
        failure ??= e;
        unsigned.push(plugin);
      }
    }
    // The plugins stop before the client disconnects, as they do on unmount.
    try {
      stopList(active);
    } catch (e) {
      failure ??= e;
    }
    try {
      // A client that signed out already is not signed out twice.
      if (before.kind !== "signedOut") await run.client.signOut();
    } catch (e) {
      // The client's own sign-out failed, as when its store could not be cleared: the
      // user's data is still on the device, so a later call must try it again.
      move(run, { type: "signOutFailed", plugins: unsigned });
      fail(e);
      return;
    }
    move(run, { type: "signedOut", plugins: unsigned });
    if (before.kind !== "signedOut") run.onSignedOut();
    if (failure !== null) fail(failure);
    else finish();
  })().catch(fail);
  return done;
}

/** Stops `plugins`, newest first; one that throws does not keep the rest running. */
function stopList(plugins: readonly PluginInstance[]) {
  let failure: unknown = null;
  for (const p of [...plugins].reverse()) {
    try {
      p.stop();
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure !== null) throw failure;
}
