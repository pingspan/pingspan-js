// The connection under ChatClient: a WebSocket, or a long-poll session of the same chat.v1
// frames where a network blocks WebSockets. Both look like a WebSocket to the
// client, so it runs one protocol whichever carries it.
import { ChatError } from "./errors.js";
import type { components } from "./gen/openapi.js";
import { type HttpOptions, request } from "./http.js";
import { notify } from "./listeners.js";

type S = components["schemas"];

/** The part of a WebSocket the client uses; a long-poll session offers the same. */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

/** How the client's connection travels, as `ChatClient.transport` reports it. */
export type Transport = "websocket" | "long_poll";

/**
 * Where the client stands in choosing its transport. It starts on WebSockets and
 * counts the sockets in a row that failed to open; it moves to long-polling only when a
 * long-poll session opened, which shows the API host is reachable when sockets are not,
 * and back once a WebSocket opens again.
 */
export type TransportState = { mode: "websocket"; failedOpens: number } | { mode: "long_poll" };

export type TransportEvent =
  | "websocket_opened"
  | "websocket_failed"
  | "long_poll_opened"
  | "long_poll_failed";

export const INITIAL_TRANSPORT: TransportState = { mode: "websocket", failedOpens: 0 };

/**
 * The state after `event`. A socket that fails while on long-polling changes nothing; a
 * long-poll session that fails to open sends the client back to sockets, one failure short
 * of falling back, so its next attempt tries a socket and then a session again.
 */
export function nextTransport(state: TransportState, event: TransportEvent): TransportState {
  switch (event) {
    case "websocket_opened":
      return INITIAL_TRANSPORT;
    case "websocket_failed":
      return state.mode === "websocket"
        ? { mode: "websocket", failedOpens: state.failedOpens + 1 }
        : state;
    case "long_poll_opened":
      return { mode: "long_poll" };
    case "long_poll_failed":
      return state.mode === "long_poll"
        ? { mode: "websocket", failedOpens: FAILED_OPENS_BEFORE_FALLBACK - 1 }
        : state;
  }
}

/** Sockets that fail to open in a row before the client tries long-polling. */
export const FAILED_OPENS_BEFORE_FALLBACK = 2;
/** How long a socket may take to open before the client tries long-polling anyway. */
export const OPEN_TIMEOUT_MS = 5_000;
/** How often a client on long-polling tries a WebSocket again. */
export const PROBE_INTERVAL_MS = 10 * 60_000;

/** A WebSocket, seen through SocketLike. */
export function webSocket(url: string, protocols: string[]): SocketLike {
  const ws = new WebSocket(url, protocols);
  const s: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    send: (data) => ws.send(data),
    close: (code) => ws.close(code),
  };
  ws.onopen = () => s.onopen?.();
  ws.onmessage = (ev) => s.onmessage?.({ data: String(ev.data) });
  ws.onclose = (ev) => s.onclose?.({ code: ev.code, reason: ev.reason });
  ws.onerror = () => {
    /* onclose follows and handles it */
  };
  return s;
}

/**
 * A WebSocket that, when it fails to open, is replaced by a long-poll session before the
 * client hears of it: when `fallBack` says this failure is the last one allowed, or when
 * it has not worked after OPEN_TIMEOUT_MS. A socket works once its first frame, the
 * server's welcome, comes through: a proxy may complete the upgrade and then hold every
 * frame. The client hears a close only when the long-poll session fails to open too, and
 * hears `onopen` again from the session, so it says hello there. `report` hears which
 * transport worked or failed.
 */
export class FallbackSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  #current: SocketLike;
  #working = false;
  #closing = false;
  readonly #timer: ReturnType<typeof setTimeout>;

  constructor(
    ws: () => SocketLike,
    readonly longPoll: () => SocketLike,
    readonly fallBack: boolean,
    readonly report: (event: TransportEvent) => void,
  ) {
    this.#current = this.#use(ws(), "websocket");
    this.#timer = setTimeout(() => {
      if (this.#working || this.#closing) return;
      const slow = this.#current;
      this.report("websocket_failed");
      this.#use(this.longPoll(), "long_poll");
      slow.close(1000);
    }, OPEN_TIMEOUT_MS);
  }

  #use(s: SocketLike, transport: Transport): SocketLike {
    this.#current = s;
    // A session works once it opened: its POST showed the API host answers.
    const works = () => {
      this.#working = true;
      clearTimeout(this.#timer);
      this.report(transport === "websocket" ? "websocket_opened" : "long_poll_opened");
    };
    s.onopen = () => {
      if (s !== this.#current) return;
      if (transport === "long_poll") works();
      this.onopen?.();
    };
    s.onmessage = (ev) => {
      if (s !== this.#current) return;
      if (!this.#working) works();
      this.onmessage?.(ev);
    };
    s.onclose = (ev) => {
      if (s !== this.#current) return;
      if (!this.#working && transport === "websocket" && !this.#closing) {
        clearTimeout(this.#timer);
        this.report("websocket_failed");
        if (this.fallBack) {
          this.#use(this.longPoll(), "long_poll");
          return;
        }
      }
      this.onclose?.(ev);
    };
    return s;
  }

  send(data: string): void {
    this.#current.send(data);
  }

  close(code?: number): void {
    this.#closing = true;
    clearTimeout(this.#timer);
    this.#current.close(code);
  }
}

/** The most frames, and bytes, one request may carry (openapi.yaml `RealtimeFrames`). */
const MAX_FRAMES = 100;
const MAX_BYTES = 128 * 1024;

/** Frames the client asked to send before the session opened, or while a send is out. */
interface Outbox {
  frames: string[];
  sending: boolean;
}

/**
 * A long-poll session of chat.v1 at `url`, the API host's `/v1/realtime`. It
 * opens with a POST, sends frames in order in batches, one batch at a time, and keeps one
 * poll waiting for the server's frames. Each poll acknowledges the frames the one before
 * it got, so an answer lost on the way comes again, and frames already seen are skipped.
 * Every request carries `token`, the one the session opened with: once it expires, the
 * session closes with 4001 as a socket does.
 */
export class LongPollSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  readonly #http: HttpOptions;
  #id: string | null = null;
  #holdMs = 20_000;
  #position = 0;
  #closed = false;
  // Ends the poll in flight, and its retries, when the socket closes.
  readonly #stop = new AbortController();
  readonly #outbox: Outbox = { frames: [], sending: false };

  /** `failed`, when given, hears that the session did not open. */
  constructor(
    url: string,
    token: string,
    readonly failed?: () => void,
  ) {
    this.#http = { baseUrl: url, credential: async () => token, maxRetries: 2 };
    void this.#open();
  }

  async #open(): Promise<void> {
    let session: S["RealtimeSession"];
    try {
      // Not retried: a session whose answer was lost ends on its own once no one polls.
      ({ data: session } = await request<S["RealtimeSession"]>(this.#http, "POST", "", undefined, {
        retry: "never",
      }));
    } catch (e) {
      if (!this.#closed) this.failed?.();
      this.#end(closeFor(e));
      return;
    }
    if (this.#closed) {
      this.#delete(session.session_id);
      return;
    }
    this.#id = session.session_id;
    this.#holdMs = session.hold_ms;
    dispatch(this.onopen);
    void this.#flush();
    void this.#poll();
  }

  async #poll(): Promise<void> {
    while (!this.#closed && this.#id !== null) {
      let answer: S["RealtimePoll"];
      try {
        // A poll is safe to repeat: frames it does not acknowledge come again.
        ({ data: answer } = await request<S["RealtimePoll"]>(
          this.#http,
          "GET",
          `/${encodeURIComponent(this.#id)}?after=${this.#position}`,
          undefined,
          { minTimeoutMs: this.#holdMs + 10_000, signal: this.#stop.signal },
        ));
      } catch (e) {
        this.#end(closeFor(e));
        return;
      }
      // The answer holds every frame not yet acknowledged; the first ones may be known.
      const first = answer.position - answer.frames.length;
      for (const [i, frame] of answer.frames.entries()) {
        if (this.#closed) return;
        if (first + i + 1 <= this.#position) continue;
        this.#position = first + i + 1;
        dispatch(this.onmessage, { data: JSON.stringify(frame) });
      }
      if (answer.close) {
        this.#end(answer.close);
        return;
      }
    }
  }

  send(data: string): void {
    if (this.#closed) return;
    this.#outbox.frames.push(data);
    void this.#flush();
  }

  /** Sends what waits, in batches within the request's limits, one batch at a time. */
  async #flush(): Promise<void> {
    const outbox = this.#outbox;
    if (outbox.sending || this.#id === null || this.#closed || outbox.frames.length === 0) return;
    outbox.sending = true;
    const batch: unknown[] = [];
    let bytes = 0;
    while (outbox.frames.length > 0 && batch.length < MAX_FRAMES) {
      const next = outbox.frames[0] ?? "";
      // The frames, commas and the {"frames":[]} around them.
      const size = utf8Length(next) + 1;
      if (batch.length > 0 && bytes + size + 16 > MAX_BYTES) break;
      batch.push(JSON.parse(next));
      bytes += size;
      outbox.frames.shift();
    }
    try {
      // Not retried: a repeated batch would repeat its frames; the client resends what
      // matters after it reconnects, as after a socket closed.
      await request(
        this.#http,
        "POST",
        `/${encodeURIComponent(this.#id)}`,
        { frames: batch },
        {
          retry: "never",
        },
      );
    } catch (e) {
      // The session may still be open on the server, shown online and taking fan-out,
      // while the client opens another: end it, as a socket's close would.
      if (this.#id !== null && !this.#closed) this.#delete(this.#id);
      this.#end(closeFor(e));
      return;
    }
    outbox.sending = false;
    void this.#flush();
  }

  close(code = 1000): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stop.abort();
    if (this.#id !== null) this.#delete(this.#id);
    // As a WebSocket's close, heard after the call returns.
    setTimeout(() => dispatch(this.onclose, { code, reason: "" }), 0);
  }

  #delete(id: string): void {
    void request(this.#http, "DELETE", `/${encodeURIComponent(id)}`, undefined, {
      retry: "never",
    }).catch(() => undefined);
  }

  #end(ev: { code: number; reason: string }): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stop.abort();
    dispatch(this.onclose, ev);
  }
}

/**
 * The socket close a failed request stands for: a refused token as an expired one (4001),
 * which a token function renews, and the environment lockouts (4003) as the socket would
 * close with them; anything else as a dropped connection. A revoked key and a deactivated
 * user reach the session's handler first, which closes with their own reasons.
 */
function closeFor(e: unknown): { code: number; reason: string } {
  if (!(e instanceof ChatError)) return { code: 1006, reason: "" };
  if (e.status === 401) return { code: 4001, reason: "token_expired" };
  if (e.code === "environment_deleted" || e.code === "environment_clearing")
    return { code: 4003, reason: e.code };
  return { code: 1006, reason: "" };
}

/** The bytes `s` takes in UTF-8. */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    // A surrogate pair: 4 bytes for its two halves.
    else if (c >= 0xd800 && c <= 0xdbff) n += 2;
    else if (c >= 0xdc00 && c <= 0xdfff) n += 2;
    else n += 3;
  }
  return n;
}

/**
 * Calls a socket handler the way a browser calls a WebSocket's: what the handler throws is
 * reported as uncaught and never reaches the poll loop that called it, which would stop
 * the session without a close.
 */
function dispatch<A extends unknown[]>(handler: ((...args: A) => void) | null, ...args: A) {
  if (handler) notify([handler], ...args);
}
