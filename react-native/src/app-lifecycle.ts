// Binds the lifecycle to React Native's AppState and NetInfo; lifecycle.ts holds the logic.

import type { ChatClient } from "@pingspan/sdk";
import NetInfo from "@react-native-community/netinfo";
import { AppState } from "react-native";
import { type LifecycleOptions, type LifecyclePhase, trackLifecycle } from "./lifecycle.ts";

/**
 * Closes `client`'s socket when the app goes to the background and opens it again when
 * the app comes back, and reconnects as soon as the network returns (ADR-0030). Call it
 * after `client.connect()`, and call the returned `stop()` before `client.signOut()`.
 */
export function followAppLifecycle(
  client: ChatClient,
  opts: LifecycleOptions = {},
): { phase(): LifecyclePhase; stop(): void } {
  return trackLifecycle(client, { appState: AppState, network: NetInfo }, opts);
}
