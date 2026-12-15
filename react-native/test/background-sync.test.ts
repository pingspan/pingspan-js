// Background sync (#1113) against a stand-in client: a run connects, catches the inbox,
// the unread totals and a pushed conversation up, waits for the queued writes and
// disconnects, within its time; a client someone else connected is left as it is; the
// scheduled run goes through the task port, and the Expo adapter maps it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient } from "@pingspan/sdk";
import {
  type BackgroundTaskPort,
  defineBackgroundSync,
  type SyncClient,
  syncFromPush,
  syncInBackground,
} from "../src/background-sync.ts";
import { expoBackgroundTask } from "../src/expo-background-task.ts";

interface Stand {
  calls: string[];
  state: "connecting" | "connected" | "offline";
  appState: "foreground" | "background";
  /** Called once connect() starts, as the app coming on screen meanwhile would. */
  onConnect?: () => void;
  /** How long connect() takes; never resolves when null. */
  connectMs: number | null;
  failInbox: boolean;
  settled: boolean;
}

function standIn(over: Partial<Stand> = {}) {
  const s: Stand = {
    calls: [],
    state: "offline",
    appState: "foreground",
    connectMs: 0,
    failInbox: false,
    settled: true,
    ...over,
  };
  const client: SyncClient = {
    get state() {
      return s.state;
    },
    get appState() {
      return s.appState;
    },
    connect: async () => {
      s.calls.push("connect");
      // As ChatClient does, before its first await.
      s.state = "connecting";
      s.onConnect?.();
      if (s.connectMs === null) await new Promise(() => undefined);
      await new Promise((r) => setTimeout(r, s.connectMs ?? 0));
      s.state = "connected";
    },
    disconnect: async () => {
      s.calls.push("disconnect");
      s.state = "offline";
    },
    setAppState: (state) => {
      s.calls.push(`app ${state}`);
      s.appState = state;
    },
    inbox: {
      sync: async () => {
        s.calls.push("inbox");
        if (s.failInbox) throw new Error("down");
      },
      unread: {
        refresh: async () => {
          s.calls.push("unread");
        },
      },
    },
    conversation: (id: string) => ({
      load: async () => {
        s.calls.push(`load ${id}`);
        return [];
      },
    }),
    writesSettled: async (ms: number) => {
      s.calls.push(`writes ${ms > 0 ? "timed" : "none"}`);
      return s.settled;
    },
  };
  return { s, client };
}

const message = {
  pingspan: JSON.stringify({ conversation_id: "cnv_1", message_id: "msg_1", seq: 4 }),
};

test("a run connects, catches up, waits for the writes and disconnects", async () => {
  const { s, client } = standIn();
  const r = await syncInBackground(client, { conversationId: "cnv_1" });
  assert.deepEqual(r, { inbox: true, conversation: true, writesSettled: true });
  assert.deepEqual(s.calls, [
    "app background",
    "connect",
    "inbox",
    "unread",
    "load cnv_1",
    "writes timed",
    "disconnect",
    "app foreground",
  ]);
  assert.equal(s.state, "offline");
});

test("a part that fails is false, and the run still disconnects", async () => {
  const { s, client } = standIn({ failInbox: true, settled: false });
  const r = await syncInBackground(client);
  assert.deepEqual(r, { inbox: false, conversation: null, writesSettled: false });
  assert.deepEqual(s.calls.slice(-2), ["disconnect", "app foreground"]);
});

test("a connection that does not come in time ends the run, disconnected", async () => {
  const { s, client } = standIn({ connectMs: null });
  const r = await syncInBackground(client, { conversationId: "cnv_1", timeoutMs: 20 });
  assert.deepEqual(r, { inbox: false, conversation: false, writesSettled: false });
  assert.deepEqual(s.calls, ["app background", "connect", "disconnect", "app foreground"]);
});

test("a client connected or connecting already is caught up and left as it is", async () => {
  for (const state of ["connected", "connecting"] as const) {
    const { s, client } = standIn({ state });
    const r = await syncInBackground(client, { conversationId: "cnv_1" });
    assert.deepEqual(r, { inbox: true, conversation: true, writesSettled: true });
    assert.deepEqual(s.calls, ["inbox", "unread", "load cnv_1", "writes timed"]);
    assert.equal(s.state, state);
  }
});

test("a run leaves the socket to the app when it came on screen during the run", async () => {
  const { s, client } = standIn();
  s.onConnect = () => {
    // As followAppLifecycle does on foreground, before its own connect().
    s.appState = "foreground";
  };
  await syncInBackground(client);
  assert.ok(!s.calls.includes("disconnect"));
  assert.equal(s.state, "connected");
});

test("a run in the background leaves the app state as it found it", async () => {
  const { s, client } = standIn({ appState: "background" });
  await syncInBackground(client);
  assert.equal(s.calls.at(-1), "disconnect");
  assert.equal(s.appState, "background");
});

test("runs that overlap share the connection, which the last of them closes", async () => {
  const { s, client } = standIn({ connectMs: 10 });
  const first = syncInBackground(client, { conversationId: "cnv_1" });
  const second = syncInBackground(client, { conversationId: "cnv_2" });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { inbox: true, conversation: true, writesSettled: true });
  assert.deepEqual(b, { inbox: true, conversation: true, writesSettled: true });
  assert.equal(s.calls.filter((c) => c === "connect").length, 1);
  assert.equal(s.calls.filter((c) => c === "disconnect").length, 1);
  assert.deepEqual(s.calls.slice(-2), ["disconnect", "app foreground"]);
  assert.equal(s.state, "offline");
});

test("a message push catches its conversation up; any other push does nothing", async () => {
  const { s, client } = standIn();
  assert.notEqual(await syncFromPush(message, client), null);
  assert.ok(s.calls.includes("load cnv_1"));
  const read = {
    pingspan: { type: "read", conversation_id: "cnv_1", read_seq: 4, badge: 0, unread: null },
  };
  const other = standIn();
  assert.equal(await syncFromPush(read, other.client), null);
  assert.equal(await syncFromPush({ title: "promo" }, other.client), null);
  assert.deepEqual(other.s.calls, []);
});

function port() {
  const tasks = new Map<string, () => Promise<boolean>>();
  const registered: string[] = [];
  const p: BackgroundTaskPort = {
    define: (name, run) => {
      tasks.set(name, run);
    },
    register: async (name, { minimumIntervalMinutes }) => {
      registered.push(`${name} ${minimumIntervalMinutes}`);
    },
    unregister: async (name) => {
      registered.push(`- ${name}`);
    },
  };
  return { p, tasks, registered };
}

test("the scheduled run syncs with the client the app builds, and skips with none", async () => {
  const { p, tasks, registered } = port();
  let signedIn = true;
  const { s, client } = standIn();
  const sync = defineBackgroundSync(p, { client: () => (signedIn ? client : null) });
  const run = tasks.get("pingspan-background-sync");
  assert.ok(run);
  assert.equal(await run(), true);
  assert.deepEqual(s.calls, [
    "app background",
    "connect",
    "inbox",
    "unread",
    "writes timed",
    "disconnect",
    "app foreground",
  ]);
  signedIn = false;
  assert.equal(await run(), true);
  assert.equal(s.calls.length, 7, "nothing ran without a user");
  await sync.register();
  await sync.register({ minimumIntervalMinutes: 5 });
  await sync.unregister();
  assert.deepEqual(registered, [
    "pingspan-background-sync 720",
    "pingspan-background-sync 15",
    "- pingspan-background-sync",
  ]);
});

test("a scheduled run that fails, or whose client throws, answers false", async () => {
  const { p, tasks } = port();
  const { client } = standIn({ settled: false });
  defineBackgroundSync(p, { name: "a", client: () => client });
  defineBackgroundSync(p, {
    name: "b",
    client: () => {
      throw new Error("no token");
    },
  });
  assert.equal(await tasks.get("a")?.(), false);
  assert.equal(await tasks.get("b")?.(), false);
});

test("the Expo adapter defines the task and maps the result and the interval", async () => {
  const defined = new Map<string, () => Promise<unknown>>();
  const calls: string[] = [];
  const adapter = expoBackgroundTask(
    { defineTask: (name, task) => defined.set(name, task) },
    {
      registerTaskAsync: async (name, o) => {
        calls.push(`register ${name} ${o?.minimumInterval}`);
      },
      unregisterTaskAsync: async (name) => {
        calls.push(`unregister ${name}`);
      },
      BackgroundTaskResult: { Success: 1, Failed: 2 },
    },
  );
  let ok = true;
  adapter.define("t", async () => ok);
  assert.equal(await defined.get("t")?.(), 1);
  ok = false;
  assert.equal(await defined.get("t")?.(), 2);
  await adapter.register("t", { minimumIntervalMinutes: 30 });
  await adapter.unregister("t");
  assert.deepEqual(calls, ["register t 30", "unregister t"]);
});

test("a ChatClient is a SyncClient", () => {
  const take = (_c: SyncClient) => undefined;
  take(new ChatClient({ token: "t", apiUrl: "http://127.0.0.1:9" }));
});
