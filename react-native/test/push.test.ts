import assert from "node:assert/strict";
import { test } from "node:test";
import { expoNotifications } from "../src/expo-notifications.ts";
import { notifeeNotifications } from "../src/notifee.ts";
import {
  applyReadPush,
  managePushDevice,
  type NotificationsAdapter,
  type PushClient,
  type PushTokenSource,
  parsePush,
  pushDevice,
  RegistrationTransitionError,
  registration,
  type ShownNotification,
} from "../src/push.ts";

const tick = () => new Promise((r) => setImmediate(r));

const message = (seq: number, conversation = "c1") => ({
  pingspan: JSON.stringify({ conversation_id: conversation, message_id: `m${seq}`, seq }),
});
const read = (readSeq: number, badge = 0) => ({
  pingspan: JSON.stringify({ type: "read", conversation_id: "c1", read_seq: readSeq, badge }),
});

test("parsePush reads FCM's JSON string and APNs' object, and nothing else", () => {
  assert.deepEqual(parsePush(message(3)), {
    type: "message",
    conversationId: "c1",
    messageId: "m3",
    seq: 3,
  });
  assert.deepEqual(
    parsePush({ pingspan: { type: "read", conversation_id: "c1", read_seq: 4, badge: 2 } }),
    { type: "read", conversationId: "c1", readSeq: 4, badge: 2, unread: null },
  );
  assert.deepEqual(
    parsePush({
      pingspan: JSON.stringify({
        type: "read",
        conversation_id: "c1",
        read_seq: 4,
        badge: 2,
        unread: { messages: 2, conversations: 1, mentions: 0 },
      }),
    }),
    {
      type: "read",
      conversationId: "c1",
      readSeq: 4,
      badge: 2,
      unread: { messages: 2, conversations: 1, mentions: 0 },
    },
  );
  assert.equal(parsePush(undefined), null);
  assert.equal(parsePush({ other: "x" }), null);
  assert.equal(parsePush({ pingspan: "{not json" }), null);
  assert.equal(parsePush({ pingspan: { type: "future", conversation_id: "c1" } }), null);
  assert.equal(parsePush({ pingspan: { type: "read", conversation_id: "c1" } }), null);
});

function shownOn(list: ShownNotification[]) {
  const removed: string[][] = [];
  const badges: number[] = [];
  const adapter: NotificationsAdapter = {
    shown: async () => list,
    remove: async (ids) => {
      removed.push(ids);
    },
    setBadge: async (n) => {
      badges.push(n);
    },
  };
  return { adapter, removed, badges };
}

test("a read push removes the notifications it covers and sets the badge", async () => {
  const s = shownOn([
    { id: "a", data: message(1) },
    { id: "b", data: message(2) },
    { id: "other", data: message(1, "c2") },
    { id: "app", data: {} },
  ]);
  assert.equal(await applyReadPush(read(2, 5), s.adapter), true);
  assert.deepEqual(s.removed, [["a", "b"]]);
  assert.deepEqual(s.badges, [5]);
});

test("a read push older than a shown message keeps it and the newer badge", async () => {
  const s = shownOn([
    { id: "a", data: message(1) },
    { id: "b", data: message(3) },
  ]);
  await applyReadPush(read(2, 0), s.adapter);
  assert.deepEqual(s.removed, [["a"]]);
  assert.deepEqual(s.badges, [], "message 3's push carried a newer badge");
});

test("a push that is not a read push is left to the app", async () => {
  const s = shownOn([{ id: "a", data: message(1) }]);
  assert.equal(await applyReadPush(message(2), s.adapter), false);
  assert.equal(await applyReadPush({ title: "promo" }, s.adapter), false);
  assert.deepEqual(s.removed, []);
});

test("the Notifee and Expo adapters map their libraries' calls", async () => {
  const calls: unknown[] = [];
  const notifee = notifeeNotifications({
    getDisplayedNotifications: async () => [
      { id: "n1", notification: { data: message(1) } },
      { notification: { id: "n2" } },
      {},
    ],
    cancelDisplayedNotifications: async (ids) => {
      calls.push(["cancel", ids]);
    },
    setBadgeCount: async (n) => {
      calls.push(["badge", n]);
    },
  });
  assert.deepEqual(await notifee.shown(), [
    { id: "n1", data: message(1) },
    { id: "n2", data: {} },
  ]);
  await notifee.remove(["n1"]);
  await notifee.setBadge(3);

  const expo = expoNotifications({
    getPresentedNotificationsAsync: async () => [
      { request: { identifier: "e1", content: { data: message(1) } } },
      { request: { identifier: "e2", content: { data: null } } },
    ],
    dismissNotificationAsync: async (id) => {
      calls.push(["dismiss", id]);
    },
    setBadgeCountAsync: async (n) => {
      calls.push(["expo badge", n]);
      return true;
    },
  });
  assert.deepEqual(await expo.shown(), [
    { id: "e1", data: message(1) },
    { id: "e2", data: {} },
  ]);
  await expo.remove(["e1", "e2"]);
  await expo.setBadge(0);
  assert.deepEqual(calls, [
    ["cancel", ["n1"]],
    ["badge", 3],
    ["dismiss", "e1"],
    ["dismiss", "e2"],
    ["expo badge", 0],
  ]);
});

test("every allowed registration move, and forbidden ones", () => {
  assert.equal(registration("unregistered", "register"), "registering");
  assert.equal(registration("unregistered", "stop"), "stopped");
  assert.equal(registration("registering", "registered"), "registered");
  assert.equal(registration("registering", "failed"), "unregistered");
  assert.equal(registration("registering", "stop"), "stopped");
  assert.equal(registration("registered", "register"), "registering");
  assert.equal(registration("registered", "stop"), "stopped");
  assert.throws(() => registration("registered", "failed"), RegistrationTransitionError);
  assert.throws(() => registration("stopped", "register"), RegistrationTransitionError);
});

/** A client and token source that record calls; registerDevice fails while `offline`. */
function fakes(token = "t1") {
  const calls: string[] = [];
  let connectionListener: ((s: "connecting" | "connected" | "offline") => void) | null = null;
  let refresh: ((t: string) => void) | null = null;
  const state = { offline: false, token, backgroundSync: [] as (boolean | undefined)[] };
  const client: PushClient = {
    // As the client does: without a deviceId it names its own (the store's).
    registerDevice: async (d) => {
      const id = d.deviceId ?? "store-d";
      calls.push(`register ${d.provider} ${d.token} ${id}`);
      state.backgroundSync.push(d.backgroundSync);
      if (state.offline) throw new Error("offline");
      return {
        id,
        provider: d.provider,
        platform: "fcm",
        token: d.token,
        backgroundSync: d.backgroundSync ?? false,
        createdAt: "",
        lastSeenAt: "",
        created: true,
      };
    },
    removeDevice: async (id) => {
      calls.push(`remove ${id}`);
      if (state.offline) throw new Error("offline");
    },
    deviceId: async () => "store-d",
    on: ((event: string, fn: (s: "connecting" | "connected" | "offline") => void) => {
      assert.equal(event, "connection.changed");
      connectionListener = fn;
      return () => {
        connectionListener = null;
        return true;
      };
    }) as PushClient["on"],
  };
  const source: PushTokenSource = {
    getToken: async () => state.token,
    onTokenRefresh: (fn) => {
      refresh = fn;
      return () => {
        refresh = null;
      };
    },
    invalidate: async () => {
      calls.push("invalidate");
    },
  };
  return {
    client,
    source,
    calls,
    state,
    connected: () => connectionListener?.("connected"),
    refresh: (t: string) => refresh?.(t),
    listening: () => connectionListener !== null || refresh !== null,
  };
}

const options = (source: PushTokenSource) => ({ source, provider: "fcm-prod", deviceId: "d1" });

test("registers the device at once, and again when the token changes", async () => {
  const f = fakes();
  const device = managePushDevice(f.client, options(f.source));
  await tick();
  assert.equal(device.state(), "registered");
  f.refresh("t2");
  await tick();
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1", "register fcm-prod t2 d1"]);
});

test("a device asked for background sync registers with it every time", async () => {
  const f = fakes();
  managePushDevice(f.client, { ...options(f.source), backgroundSync: true });
  await tick();
  f.refresh("t2");
  await tick();
  assert.deepEqual(f.state.backgroundSync, [true, true]);
  const g = fakes();
  managePushDevice(g.client, options(g.source));
  await tick();
  assert.deepEqual(g.state.backgroundSync, [undefined], "left to the client's default, off");
});

test("without a deviceId the device registers and is removed under the client's", async () => {
  const f = fakes();
  const device = managePushDevice(f.client, { source: f.source, provider: "fcm-prod" });
  await tick();
  assert.equal(device.state(), "registered");
  await device.signOut();
  assert.deepEqual(f.calls, ["register fcm-prod t1 store-d", "invalidate", "remove store-d"]);
});

test("the plugin's sign-out rejects when the removal fails and removes the same device again", async () => {
  const f = fakes();
  const errors: unknown[] = [];
  const device = pushDevice(
    f.client,
    { source: f.source, provider: "fcm-prod", onError: (e) => errors.push(e) },
    true,
  );
  await tick();
  f.state.offline = true;
  await assert.rejects(device.signOut(), /offline/);
  // The removal's failure goes to the caller, not to onError as well.
  assert.deepEqual(errors, []);
  // After the client signed out, its cleared store names another device.
  f.client.deviceId = async () => "other";
  f.state.offline = false;
  await device.signOut();
  assert.deepEqual(f.calls, [
    "register fcm-prod t1 store-d",
    "invalidate",
    "remove store-d",
    "remove store-d",
  ]);
});

test("a failed registration is tried again on the next connection", async () => {
  const f = fakes();
  f.state.offline = true;
  const errors: unknown[] = [];
  const device = managePushDevice(f.client, {
    ...options(f.source),
    onError: (e) => errors.push(e),
  });
  await tick();
  assert.equal(device.state(), "unregistered");
  assert.equal(errors.length, 1);
  f.state.offline = false;
  f.connected();
  await tick();
  assert.equal(device.state(), "registered");
  f.connected();
  await tick();
  assert.equal(f.calls.length, 2, "a registered device is not registered on each connection");
});

test("a token that changes while one registers goes after it", async () => {
  const f = fakes();
  managePushDevice(f.client, options(f.source));
  f.refresh("t2");
  await tick();
  await tick();
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1", "register fcm-prod t2 d1"]);
});

test("sign-out removes the device and invalidates the token, even offline", async () => {
  const f = fakes();
  const device = managePushDevice(f.client, options(f.source));
  await tick();
  f.state.offline = true;
  await device.signOut();
  assert.equal(device.state(), "stopped");
  assert.equal(f.listening(), false);
  assert.deepEqual(f.calls.slice(1), ["invalidate", "remove d1"]);
});

test("stop leaves the device registered and stops following", async () => {
  const f = fakes();
  const device = managePushDevice(f.client, options(f.source));
  device.stop();
  await tick();
  assert.equal(device.state(), "stopped");
  f.refresh("t2");
  await tick();
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1"]);
});

test("the Expo adapter finds the pingspan block in a push trigger's own data", async () => {
  const triggers = {
    // iOS: the push's userInfo, with the block as an object.
    ios: {
      type: "push",
      payload: { aps: {}, pingspan: { conversation_id: "c1", message_id: "m1", seq: 1 } },
    },
    // Android: the FCM data map, with the block as a JSON string.
    android: { type: "push", remoteMessage: { data: message(1) } },
  };
  for (const [platform, trigger] of Object.entries(triggers)) {
    const expo = expoNotifications({
      getPresentedNotificationsAsync: async () => [
        { request: { identifier: platform, content: { data: null }, trigger } },
      ],
      dismissNotificationAsync: async () => {},
      setBadgeCountAsync: async () => true,
    });
    const [shown] = await expo.shown();
    assert.deepEqual(
      parsePush(shown?.data),
      { type: "message", conversationId: "c1", messageId: "m1", seq: 1 },
      platform,
    );
  }
});

test("sign-out during a registration's request removes the device after it", async () => {
  const f = fakes();
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const client: PushClient = {
    ...f.client,
    registerDevice: async (d) => {
      const device = await f.client.registerDevice(d);
      await held;
      f.calls.push("registered");
      return device;
    },
  };
  const device = managePushDevice(client, options(f.source));
  await tick();
  const out = device.signOut();
  release();
  await out;
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1", "invalidate", "registered", "remove d1"]);
});

test("sign-out while the token is pending sends no registration", async () => {
  const f = fakes();
  const source: PushTokenSource = { ...f.source, getToken: () => new Promise<string>(() => {}) };
  const device = managePushDevice(f.client, options(source));
  await device.signOut();
  assert.deepEqual(f.calls, ["invalidate", "remove d1"]);
});

test("sign-out invalidates the token without waiting for the removal", async () => {
  const f = fakes();
  const client: PushClient = { ...f.client, removeDevice: () => new Promise<void>(() => {}) };
  const device = managePushDevice(client, options(f.source));
  await tick();
  void device.signOut();
  await tick();
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1", "invalidate"]);
});

test("a registration that fails after a connection came up during it is tried again", async () => {
  const f = fakes();
  f.state.offline = true;
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  const client: PushClient = {
    ...f.client,
    registerDevice: async (d) => {
      const offline = f.state.offline;
      await held;
      if (offline) throw new Error("offline");
      return f.client.registerDevice(d);
    },
  };
  const device = managePushDevice(client, options(f.source));
  f.state.offline = false;
  f.connected();
  release();
  await tick();
  await tick();
  assert.equal(device.state(), "registered");
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1"]);
});

test("a source that reports the token it handed out registers it once", async () => {
  const f = fakes();
  let listener: ((t: string) => void) | null = null;
  const source: PushTokenSource = {
    // Like onRegistered: the registration's own event, and the current token at subscribe.
    getToken: async () => {
      listener?.("t1");
      return "t1";
    },
    onTokenRefresh: (fn) => {
      listener = fn;
      fn("t1");
      return () => {
        listener = null;
      };
    },
    invalidate: async () => {},
  };
  const device = managePushDevice(f.client, options(source));
  await tick();
  await tick();
  assert.equal(device.state(), "registered");
  assert.deepEqual(f.calls, ["register fcm-prod t1 d1"]);
});
