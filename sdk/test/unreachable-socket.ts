// A WebSocket whose server is unreachable, for client tests that need no server.
import { afterEach, beforeEach } from "node:test";

/**
 * Replaces the global WebSocket in each test of the file with one that closes before it
 * opens, and counts the sockets opened since the test started.
 */
export function useUnreachableSocket(): { readonly opened: number } {
  const counter = { opened: 0 };
  const realWebSocket = globalThis.WebSocket;

  class Unreachable {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    readyState = 0;
    constructor() {
      counter.opened++;
      setTimeout(() => this.onclose?.({ code: 1006, reason: "" }), 0);
    }
    send() {}
    close() {}
  }

  beforeEach(() => {
    counter.opened = 0;
    Object.assign(globalThis, { WebSocket: Unreachable });
  });
  afterEach(() => {
    Object.assign(globalThis, { WebSocket: realWebSocket });
  });
  return counter;
}
