// The push device and the read push (ADR-0030, ADR-0018). The app hands over a token
// source and, to clear shown notifications, a notifications adapter; the SDK registers the
// device, keeps the registration current, removes it at sign-out and applies the read
// push. No push library is imported here: the adapters in firebase.ts, notifee.ts and
// expo-notifications.ts wrap them, and any app can write its own.
//
// The device's registration, one closed set with every move in TRANSITIONS (ARCH-10):
//
//   unregistered --register--> registering --registered--> registered
//   registering --failed--> unregistered   (tried again on the next connection)
//   registered | unregistered --register--> registering   (a new token, a reconnect)
//   any --stop--> stopped

import type { ChatClient } from "@pingspan/sdk";

/** Where the device's push token comes from: React Native Firebase, Expo, or the app's own. */
export interface PushTokenSource {
  /** The token, or the Firebase Installation ID, that the push provider sends to. */
  getToken(): Promise<string>;
  /** Calls `listener` with each new token; returns the unsubscribe. */
  onTokenRefresh(listener: (token: string) => void): () => void;
  /**
   * Makes the current token useless to the push provider, as at sign-out: works without a
   * connection to PingSpan, and the provider refuses pushes to it from then on, so Core
   * drops the device on its `invalid_token` answer.
   */
  invalidate(): Promise<void>;
}

/** A notification on screen, as a notifications adapter reports it. */
export interface ShownNotification {
  id: string;
  /** The notification's data, where the push's `pingspan` block is. */
  data: Record<string, unknown>;
}

/** Notifee, expo-notifications or the app's own: reads and removes shown notifications. */
export interface NotificationsAdapter {
  shown(): Promise<ShownNotification[]>;
  remove(ids: string[]): Promise<void>;
  setBadge(count: number): Promise<void>;
}

/** The user's unread totals a read push carries (ADR-0071). */
export interface PushUnread {
  messages: number;
  conversations: number;
  mentions: number;
}

/**
 * PingSpan's block of a push, as Core sends it (ADR-0018). A read push's `badge` is the
 * total the environment puts on the icon; `unread` holds every total, or null from a
 * server that does not send them.
 */
export type PingspanPush =
  | { type: "message"; conversationId: string; messageId: string; seq: number }
  | {
      type: "read";
      conversationId: string;
      readSeq: number;
      badge: number;
      unread: PushUnread | null;
    };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The `pingspan` block of a push's data, or null for a push PingSpan did not send. FCM
 * data carries it as a JSON string; an APNs payload as an object.
 */
export function parsePush(data: Record<string, unknown> | undefined): PingspanPush | null {
  let block: unknown = data?.pingspan;
  if (typeof block === "string") {
    try {
      block = JSON.parse(block);
    } catch {
      return null;
    }
  }
  if (!isRecord(block) || typeof block.conversation_id !== "string") return null;
  const conversationId = block.conversation_id;
  if (block.type === "read") {
    const { read_seq: readSeq, badge } = block;
    if (typeof readSeq !== "number" || typeof badge !== "number") return null;
    return { type: "read", conversationId, readSeq, badge, unread: pushUnread(block.unread) };
  }
  // A message's block has no type (API-2: a type this SDK does not know is not a message).
  if (block.type !== undefined) return null;
  const { message_id: messageId, seq } = block;
  if (typeof messageId !== "string" || typeof seq !== "number") return null;
  return { type: "message", conversationId, messageId, seq };
}

function pushUnread(u: unknown): PushUnread | null {
  if (!isRecord(u)) return null;
  const { messages, conversations, mentions } = u;
  if (
    typeof messages !== "number" ||
    typeof conversations !== "number" ||
    typeof mentions !== "number"
  )
    return null;
  return { messages, conversations, mentions };
}

/**
 * Applies a read push: removes the shown notifications of the conversation whose `seq`
 * the read covers, and sets the badge unless a newer message of that conversation is
 * still shown, since a read push can arrive after a later message's push, whose badge
 * is newer (ADR-0018). Call it from the push library's foreground and background message
 * handlers; it needs no client, so it runs in a background task before the app starts.
 * Resolves with whether the push was a PingSpan read push.
 */
export async function applyReadPush(
  data: Record<string, unknown> | undefined,
  notifications: NotificationsAdapter,
): Promise<boolean> {
  const push = parsePush(data);
  if (push?.type !== "read") return false;
  const covered: string[] = [];
  let newer = false;
  for (const n of await notifications.shown()) {
    const shown = parsePush(n.data);
    if (shown?.type !== "message" || shown.conversationId !== push.conversationId) continue;
    if (shown.seq <= push.readSeq) covered.push(n.id);
    else newer = true;
  }
  if (covered.length > 0) await notifications.remove(covered);
  if (!newer) await notifications.setBadge(push.badge);
  return true;
}

export type RegistrationState = "unregistered" | "registering" | "registered" | "stopped";

type RegistrationEvent = "register" | "registered" | "failed" | "stop";

const TRANSITIONS: Record<
  RegistrationState,
  Partial<Record<RegistrationEvent, RegistrationState>>
> = {
  unregistered: { register: "registering", stop: "stopped" },
  registering: { registered: "registered", failed: "unregistered", stop: "stopped" },
  registered: { register: "registering", stop: "stopped" },
  stopped: {},
};

/** The registration was given an event its state does not take: a bug in it. */
export class RegistrationTransitionError extends Error {
  readonly state: RegistrationState;
  readonly event: string;

  constructor(state: RegistrationState, event: string) {
    super(`A push registration in state ${state} does not take ${event}.`);
    this.name = "RegistrationTransitionError";
    this.state = state;
    this.event = event;
  }
}

/** The state after `event`; throws when `state` does not take it. */
export function registration(
  state: RegistrationState,
  event: RegistrationEvent,
): RegistrationState {
  const next = TRANSITIONS[state][event];
  if (next === undefined) throw new RegistrationTransitionError(state, event);
  return next;
}

/** The client calls the push device makes. */
export type PushClient = Pick<ChatClient, "registerDevice" | "removeDevice" | "on"> &
  Partial<Pick<ChatClient, "deviceId">>;

export interface PushDeviceOptions {
  source: PushTokenSource;
  /** The push provider's name, as configured for the environment (ADR-0018). */
  provider: string;
  /**
   * The install's id. Defaults to the client's (`client.deviceId()`): its `deviceId` option,
   * or the store's `deviceId()`, so the socket and the push registration name one install.
   */
  deviceId?: string;
  /**
   * Registers the device for background sync: its message pushes then wake the app on iOS
   * too, so the push library's background handler runs and `syncFromPush` can catch the
   * conversation up (#1113). The app needs Background Modes > Remote notifications. Off
   * unless given; Android runs the handler for every message push anyway.
   */
  backgroundSync?: boolean;
  /** Called with an error from registering or removing the device. */
  onError?: (error: unknown) => void;
}

export interface PushDevice {
  state(): RegistrationState;
  /**
   * Stops, makes the token useless and removes the device, after any registration
   * request still on its way: call it before `client.signOut()`. Offline, the removal fails but the token is invalidated anyway,
   * so the next user of the phone gets none of this user's pushes. Called again, it removes
   * the same device again, and invalidates the token again only if that failed before.
   */
  signOut(): Promise<void>;
  /** Stops following the token and the connection, leaving the device registered. */
  stop(): void;
}

/**
 * Registers the device now and keeps the registration current: again when the token
 * changes, and on the next connection after a registration that failed. Call it after
 * sign-in and at every app start while signed in, which keeps the device's `last_seen_at`
 * fresh (a device unseen for 60 days is removed).
 */
export function managePushDevice(client: PushClient, opts: PushDeviceOptions): PushDevice {
  return pushDevice(client, opts, false);
}

/**
 * `managePushDevice`, whose `signOut` rejects when the removal fails if `rejectRemoval` is
 * set, rather than passing that error to `onError`: the provider's plugin then keeps the
 * device for a sign-out tried again (ADR-0080).
 */
export function pushDevice(
  client: PushClient,
  opts: PushDeviceOptions,
  rejectRemoval: boolean,
): PushDevice {
  let state: RegistrationState = "unregistered";
  // The latest attempt; an answer to an older one is ignored.
  let attempt = 0;
  // A token that arrived while another registered; null asks the source again.
  let again: string | null | undefined;
  // The token the latest registration that succeeded sent, so the same one is not sent twice.
  let sent: string | undefined;
  // Set by signOut: a registration still getting its token then sends nothing.
  let signingOut = false;
  // The registration request on its way, which signOut waits for before the removal.
  let put: Promise<unknown> = Promise.resolve();
  // A connection came up while a registration ran: if that one fails, no later connection
  // event may come to try again, so the failure tries again at once.
  let reconnected = false;
  // The device id the first sign-out read: one tried again after the client signed out
  // removes the same device, whatever the cleared store would answer now.
  let removing: string | undefined;
  // Set once a sign-out made the token useless: one tried again leaves alone a token the
  // source handed out since (FCM's deleteToken would delete the app's new one).
  let tokenInvalidated = false;
  const move = (event: RegistrationEvent) => {
    state = registration(state, event);
  };
  // Read through a call: the state changes across the awaits below, which narrowing misses.
  const current = (): RegistrationState => state;

  const register = (token?: string) => {
    if (state === "stopped" || state === "registering") {
      // A new token while one registers goes after it: the answer below sees `again`.
      if (state === "registering") again = token ?? again ?? null;
      return;
    }
    move("register");
    reconnected = false;
    const run = ++attempt;
    void (async () => {
      try {
        const t = token ?? (await opts.source.getToken());
        if (signingOut) return;
        put = client.registerDevice({
          provider: opts.provider,
          token: t,
          ...(opts.deviceId === undefined ? {} : { deviceId: opts.deviceId }),
          ...(opts.backgroundSync === undefined ? {} : { backgroundSync: opts.backgroundSync }),
        });
        await put;
        if (run !== attempt || current() !== "registering") return;
        move("registered");
        sent = t;
        // A source that reports the token it just handed out, as onRegistered does.
        if (again === t) again = undefined;
      } catch (e) {
        if (run !== attempt || current() !== "registering") return;
        move("failed");
        opts.onError?.(e);
        if (reconnected) again ??= null;
      }
      if (again !== undefined && current() !== "stopped") {
        const next = again ?? undefined;
        again = undefined;
        register(next);
      }
    })();
  };
  // Registers first, so a source that hands a new listener the current token at once
  // (onRegistered) finds the registration running and is not sent twice.
  register();
  const offToken = opts.source.onTokenRefresh((token) => {
    if (state !== "registered" || token !== sent) register(token);
  });
  const offConnection = client.on("connection.changed", (s) => {
    if (s !== "connected") return;
    if (state === "unregistered") register();
    else if (state === "registering") reconnected = true;
  });

  const stop = () => {
    if (state === "stopped") return;
    offToken();
    offConnection();
    move("stop");
  };

  return {
    state: () => state,
    stop,
    async signOut() {
      signingOut = true;
      stop();
      // The token goes first and needs no connection, so neither a slow removal below nor
      // the app ending during it leaves the next user of the phone this user's pushes.
      const invalidated = tokenInvalidated
        ? Promise.resolve()
        : opts.source.invalidate().then(
            () => {
              tokenInvalidated = true;
            },
            (e: unknown) => {
              opts.onError?.(e);
            },
          );
      // A registration request still on its way could reach Core after the removal and
      // leave the device registered to the user who signed out; one still getting its
      // token sends nothing, so a token source that never answers cannot hold sign-out.
      await Promise.allSettled([put]);
      let failure: { error: unknown } | undefined;
      try {
        removing ??= opts.deviceId ?? (await client.deviceId?.());
        if (removing === undefined) throw new Error("The push device has no deviceId to remove.");
        await client.removeDevice(removing);
      } catch (e) {
        if (rejectRemoval) failure = { error: e };
        else opts.onError?.(e);
      }
      await invalidated;
      if (failure !== undefined) throw failure.error;
    },
  };
}
