// The React Native parts as plugins of @pingspan/react's provider (ADR-0059), which starts
// a plugin right after connect(), stops it before the disconnect, and calls its signOut()
// before the client signs out. This package needs no React to offer them: a plugin is a
// function of the client.

import type { ChatClient } from "@pingspan/sdk";
import { followAppLifecycle } from "./app-lifecycle.ts";
import type { LifecycleOptions } from "./lifecycle.ts";
import { type PushDeviceOptions, pushDevice } from "./push.ts";

/** What `PingSpanProvider`'s `plugins` take. */
export type ClientPlugin = (client: ChatClient) => {
  stop(): void;
  signOut?(): Promise<void>;
};

/**
 * The app lifecycle (`followAppLifecycle`) as a provider plugin: the socket closes in the
 * background and opens again in the foreground, and reconnects when the network returns.
 */
export function appLifecyclePlugin(opts: LifecycleOptions = {}): ClientPlugin {
  return (client) => followAppLifecycle(client, opts);
}

/**
 * The push device (`managePushDevice`) as a provider plugin: registered while the
 * provider runs, and removed at sign-out before the client deletes what it held. A removal
 * that fails, offline for one, rejects the provider's sign-out; signing out again removes
 * the device then (the token is invalidated either way).
 */
export function pushDevicePlugin(opts: PushDeviceOptions): ClientPlugin {
  return (client) => pushDevice(client, opts, true);
}
