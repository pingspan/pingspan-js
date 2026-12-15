import type { ChatClient } from "@pingspan/sdk";
import { createContext, use } from "react";

/**
 * What the provider shares: the client, or null while there is no user, and how to sign
 * its user out. Changes only when the provider replaces its client.
 */
export interface PingSpanContextValue {
  client: ChatClient | null;
  signOut(): Promise<void>;
  /** Settles when a user arrives, for the suspense hooks to wait on while there is none. */
  waitForUser: Promise<void>;
}

export const PingSpanContext = createContext<PingSpanContextValue | null>(null);

/** @internal The nearest provider's value; throws outside one. */
export function usePingSpanContext(): PingSpanContextValue {
  const value = use(PingSpanContext);
  if (value === null) throw new Error("PingSpan hooks must be used inside <PingSpanProvider>.");
  return value;
}

/** @internal The provider's client, or null while there is no user (`userId={null}`). */
export function useClientOrNull(): ChatClient | null {
  return usePingSpanContext().client;
}

/**
 * The ChatClient the nearest `<PingSpanProvider>` runs, for what no hook covers. While the
 * provider has no user (`userId={null}`, or after a sign-out) the component suspends until
 * one arrives. The client changes when the provider's user does.
 */
export function useChatClient(): ChatClient {
  const { client, waitForUser } = usePingSpanContext();
  if (client !== null) return client;
  use(waitForUser);
  // A settled wait means a user arrived, so this render's value is already stale.
  throw new Error("PingSpan: the provider has no user.");
}
