import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type LifecycleClient,
  type LifecyclePhase,
  LifecycleTransitionError,
  type NetworkState,
  trackLifecycle,
  transition,
} from "../src/lifecycle.ts";

/** A client that records the lifecycle's calls; writesSettled waits for settle(). */
function fakeClient() {
  const calls: string[] = [];
  const waits: ((settled: boolean) => void)[] = [];
  let connectFails: Error | null = null;
  const client: LifecycleClient = {
    connect: async () => {
      calls.push("connect");
      if (connectFails) throw connectFails;
    },
    disconnect: async () => {
      calls.push("disconnect");
    },
    setAppState: (s) => {
      calls.push(`app_state ${s}`);
    },
    reconnectNow: () => {
      calls.push("reconnectNow");
    },
    writesSettled: (ms) => {
      calls.push(`writesSettled ${ms}`);
      return new Promise<boolean>((r) => {
        waits.push(r);
      });
    },
  };
  return {
    client,
    calls,
    /** Answers wait `n` (the latest unless given). */
    settle: async (settled = true, n = waits.length - 1) => {
      waits[n]?.(settled);
      // Lets the lifecycle's then() run.
      await new Promise((r) => setImmediate(r));
    },
    failConnect: (e: Error) => {
      connectFails = e;
    },
  };
}

/** AppState and NetInfo stand-ins the test drives. */
function sources(start: string) {
  let onState: ((s: string) => void) | null = null;
  let onNetwork: ((s: NetworkState) => void) | null = null;
  const removed = { appState: false, network: false };
  return {
    sources: {
      appState: {
        currentState: start,
        addEventListener: (_: "change", fn: (s: string) => void) => {
          onState = fn;
          return {
            remove: () => {
              removed.appState = true;
            },
          };
        },
      },
      network: {
        addEventListener: (fn: (s: NetworkState) => void) => {
          onNetwork = fn;
          return () => {
            removed.network = true;
          };
        },
      },
    },
    app: (s: string) => onState?.(s),
    network: (s: NetworkState) => onNetwork?.(s),
    removed,
  };
}

function start(state = "active", drainMs = 5000) {
  const c = fakeClient();
  const s = sources(state);
  const lifecycle = trackLifecycle(c.client, s.sources, { drainMs });
  return { ...c, ...s, lifecycle };
}

test("every allowed transition, and a forbidden one", () => {
  const allowed: [LifecyclePhase, Parameters<typeof transition>[1], LifecyclePhase][] = [
    ["foreground", "active", "foreground"],
    ["foreground", "inactive", "covered"],
    ["foreground", "background", "draining"],
    ["foreground", "stop", "stopped"],
    ["covered", "active", "foreground"],
    ["covered", "inactive", "covered"],
    ["covered", "background", "draining"],
    ["covered", "stop", "stopped"],
    ["draining", "active", "foreground"],
    ["draining", "inactive", "draining"],
    ["draining", "background", "draining"],
    ["draining", "settled", "background"],
    ["draining", "stop", "stopped"],
    ["background", "active", "foreground"],
    ["background", "inactive", "background"],
    ["background", "background", "background"],
    ["background", "stop", "stopped"],
  ];
  for (const [from, event, to] of allowed) assert.equal(transition(from, event), to);
  assert.throws(() => transition("foreground", "settled"), LifecycleTransitionError);
  assert.throws(() => transition("stopped", "active"), LifecycleTransitionError);
});

test("background waits for the writes, then closes the socket", async () => {
  const t = start("active", 3000);
  t.app("background");
  assert.equal(t.lifecycle.phase(), "draining");
  assert.deepEqual(t.calls, ["app_state background", "writesSettled 3000"]);
  await t.settle();
  assert.equal(t.lifecycle.phase(), "background");
  assert.deepEqual(t.calls.slice(2), ["disconnect"]);
});

test("a wait that ran out closes the socket too", async () => {
  const t = start();
  t.app("background");
  await t.settle(false);
  assert.equal(t.lifecycle.phase(), "background");
  assert.equal(t.calls.at(-1), "disconnect");
});

test("starting on screen after a background sync run set background says foreground", () => {
  const c = fakeClient();
  const client = { ...c.client, appState: "background" as const };
  trackLifecycle(client, sources("active").sources, { drainMs: 5000 });
  assert.deepEqual(c.calls, ["app_state foreground"]);
  const d = fakeClient();
  trackLifecycle({ ...d.client, appState: "foreground" as const }, sources("active").sources, {
    drainMs: 5000,
  });
  assert.deepEqual(d.calls, [], "nothing to say when the client is in the foreground already");
});

test("foreground reopens the socket after a close, and says so first", async () => {
  const t = start();
  t.app("background");
  await t.settle();
  t.calls.length = 0;
  t.app("active");
  assert.equal(t.lifecycle.phase(), "foreground");
  assert.deepEqual(t.calls, ["app_state foreground", "connect"]);
});

test("coming back while the writes drain keeps the socket and ends the wait", async () => {
  const t = start();
  t.app("background");
  t.app("active");
  assert.equal(t.lifecycle.phase(), "foreground");
  await t.settle();
  assert.equal(t.lifecycle.phase(), "foreground");
  assert.deepEqual(t.calls, ["app_state background", "writesSettled 5000", "app_state foreground"]);
});

test("a wait cut short ends nothing after a later background", async () => {
  const t = start();
  t.app("background");
  t.app("active");
  t.app("background");
  // The first wait's answer arrives late and moves nothing; the second one closes.
  await t.settle(true, 0);
  assert.equal(t.lifecycle.phase(), "draining");
  await t.settle(true, 1);
  assert.equal(t.lifecycle.phase(), "background");
  assert.equal(t.calls.filter((c) => c === "disconnect").length, 1);
});

test("iOS inactive keeps the socket but tells the server", () => {
  const t = start();
  t.app("inactive");
  assert.equal(t.lifecycle.phase(), "covered");
  t.app("active");
  assert.deepEqual(t.calls, ["app_state background", "app_state foreground"]);
});

test("inactive then background drains without saying background twice", () => {
  const t = start();
  t.app("inactive");
  t.app("background");
  assert.equal(t.lifecycle.phase(), "draining");
  assert.deepEqual(t.calls, ["app_state background", "writesSettled 5000"]);
});

test("unknown and extension states are ignored", () => {
  const t = start();
  t.app("unknown");
  t.app("extension");
  assert.equal(t.lifecycle.phase(), "foreground");
  assert.deepEqual(t.calls, []);
});

test("starts in the phase the app is in", () => {
  const covered = start("inactive");
  assert.equal(covered.lifecycle.phase(), "covered");
  assert.deepEqual(covered.calls, ["app_state background"]);
  const unknown = start("unknown");
  assert.equal(unknown.lifecycle.phase(), "foreground");
  assert.deepEqual(unknown.calls, []);
});

test("started in the background, it tells the server and closes the socket connect() opened", async () => {
  const t = start("background");
  assert.equal(t.lifecycle.phase(), "draining");
  assert.deepEqual(t.calls, ["app_state background", "writesSettled 5000"]);
  await t.settle();
  assert.equal(t.lifecycle.phase(), "background");
  assert.deepEqual(t.calls.slice(2), ["disconnect"]);
});

test("the network coming back reconnects at once only while on screen", async () => {
  const t = start();
  t.network({ isConnected: true, isInternetReachable: true });
  t.network({ isConnected: true, isInternetReachable: false });
  t.network({ isConnected: false });
  assert.deepEqual(t.calls, ["reconnectNow"]);
  t.app("background");
  await t.settle();
  t.calls.length = 0;
  t.network({ isConnected: true, isInternetReachable: null });
  assert.deepEqual(t.calls, []);
});

test("a failed reopen goes to onError", async () => {
  const c = fakeClient();
  const s = sources("background");
  const errors: unknown[] = [];
  trackLifecycle(c.client, s.sources, { onError: (e) => errors.push(e) });
  await c.settle();
  const e = new Error("offline");
  c.failConnect(e);
  s.app("active");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(errors, [e]);
});

test("stop removes the listeners and ignores a wait still running", async () => {
  const t = start();
  t.app("background");
  t.lifecycle.stop();
  assert.equal(t.lifecycle.phase(), "stopped");
  assert.deepEqual(t.removed, { appState: true, network: true });
  await t.settle();
  t.lifecycle.stop();
  assert.equal(t.lifecycle.phase(), "stopped");
  assert.equal(t.calls.includes("disconnect"), false);
});
