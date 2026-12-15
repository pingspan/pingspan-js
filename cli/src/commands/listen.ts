import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ChatError, type ChatServer, type WebhookListener } from "@pingspan/sdk/server";
import { z } from "zod";
import { CliError, usageError } from "../errors.js";
import { clock } from "../format.js";
import type { Output } from "../output.js";
import type { Session } from "../session.js";
import { VERSION } from "../version.js";

/** The part of a WebSocket the listener uses: the WHATWG one Node has built in. */
export interface ListenerSocket {
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  addEventListener(type: "close", fn: (e: { code: number; reason: string }) => void): void;
  close(code?: number): void;
}

export type OpenSocket = (url: string, protocols: string[]) => ListenerSocket;

export const openWebSocket: OpenSocket = (url, protocols) => new WebSocket(url, protocols);

// The listener socket's frames (listen.v1, ADR-0057).
const Frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), expires_in: z.number().int().positive() }),
  z.object({
    type: z.literal("event"),
    id: z.string(),
    event_type: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.string(),
  }),
]);
type EventFrame = Extract<z.infer<typeof Frame>, { type: "event" }>;

const Envelope = z.object({ created_at: z.string(), data: z.unknown() });

/** Endpoints get 10 seconds to answer; the app on this computer gets the same. */
const FORWARD_TIMEOUT_MS = 10_000;
/** How long before a socket's end the next one opens, so no event falls between them. */
const RENEW_AHEAD_MS = 60_000;
/** Ids of recent events, so one sent on both sockets while they overlap prints once. */
const SEEN = 1_000;
/**
 * How long a copy of an event on another socket counts as the overlap's duplicate. A
 * replay sends the same id again on one socket, and that copy is forwarded.
 */
const OVERLAP_MS = 30_000;
/** How long after a socket closes its copies still arrive beside its successor's. */
const CLOSED_GRACE_MS = 5_000;
const MAX_BACKOFF_MS = 30_000;
/** An answer's body, as much of it as a line shows. */
const ANSWER_CHARS = 200;

/** localhost:3000/hooks, 3000/hooks or a full URL, as Stripe's --forward-to takes. */
function forwardUrl(value: string): URL {
  const withHost = /^\d+(\/|$)/.test(value) ? `localhost:${value}` : value;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(withHost) ? withHost : `http://${withHost}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw usageError(
      `--forward-to takes your app's webhook address, such as localhost:3000/api/pingspan, not "${value}".`,
      "invalid_flag",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw usageError(
      `--forward-to takes an http or https address, not ${url.protocol}.`,
      "invalid_flag",
    );
  return url;
}

const parseEvents = (value: string | undefined): Set<string> | null => {
  if (value === undefined) return null;
  const types = value
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
  const bad = types.find((t) => !/^[a-z_]+\.[a-z_]+$/.test(t));
  if (bad !== undefined || types.length === 0)
    throw usageError(
      `--events takes event types separated by commas, such as message.created,reaction.added${bad ? `, not "${bad}"` : ""}.`,
      "invalid_flag",
    );
  return new Set(types);
};

type Forwarded =
  | { status: number; ms: number; body: string }
  | { error: "connection_refused" | "timeout" | "failed"; ms: number; message: string };

/**
 * The frame's headers signed again now, with the listener's secret (Standard Webhooks):
 * an event that waited behind a slow app still passes the app's timestamp tolerance.
 */
function signedNow(secret: string, frame: EventFrame): Record<string, string> {
  const id = frame.headers["webhook-id"] ?? frame.id;
  const timestamp = Math.floor(Date.now() / 1000);
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const mac = createHmac("sha256", key).update(`${id}.${timestamp}.${frame.body}`).digest("base64");
  return {
    ...frame.headers,
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${mac}`,
  };
}

async function forward(to: URL, secret: string, frame: EventFrame): Promise<Forwarded> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    const res = await fetch(to, {
      method: "POST",
      headers: {
        ...signedNow(secret, frame),
        "content-type": "application/json",
        "user-agent": `PingSpan-CLI/${VERSION}`,
      },
      body: frame.body,
      redirect: "manual",
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
    const body = await res.text().catch(() => "");
    return { status: res.status, ms: ms(), body };
  } catch (e) {
    if (e instanceof DOMException && e.name === "TimeoutError")
      return { error: "timeout", ms: ms(), message: "no answer in 10 s" };
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause : null;
    if (cause && "code" in cause && cause.code === "ECONNREFUSED")
      return { error: "connection_refused", ms: ms(), message: "connection refused" };
    return { error: "failed", ms: ms(), message: (cause ?? (e as Error)).message };
  }
}

const oneLine = (s: string) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > ANSWER_CHARS ? `${flat.slice(0, ANSWER_CHARS)}…` : flat;
};

/** JSON from the network, or null when it is not JSON, which the schemas then refuse. */
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Prints one event and what the app answered, or the event as JSON lines. */
function report(out: Output, frame: EventFrame, result: Forwarded | null): boolean {
  const envelope = Envelope.safeParse(parseJson(frame.body));
  const createdAt = envelope.success ? envelope.data.created_at : new Date().toISOString();
  const ok = result !== null && "status" in result && result.status >= 200 && result.status < 300;
  if (out.json) {
    out.ndjson({
      id: frame.id,
      type: frame.event_type,
      created_at: createdAt,
      data: envelope.success ? envelope.data.data : null,
      forwarded:
        result === null
          ? null
          : "status" in result
            ? { status: result.status, duration_ms: result.ms, error: null }
            : { status: null, duration_ms: result.ms, error: result.error },
    });
    return ok;
  }
  const head = `${out.dim(clock(createdAt))}  ${frame.event_type.padEnd(22)}${out.dim(frame.id)}`;
  if (result === null) out.line(head);
  else if ("status" in result) {
    const status = ok ? out.green(String(result.status)) : out.red(String(result.status));
    out.line(`${head}  → ${status}  ${out.dim(`${result.ms} ms`)}`);
    if (!ok && result.body.trim() !== "")
      out.line(out.dim(`          your app answered: ${oneLine(result.body)}`));
  } else {
    const hint = result.error === "connection_refused" ? "is your server running?" : "";
    out.line(`${head}  → ${out.red(`✗ ${result.message}`)}  ${out.dim(hint)}`.trimEnd());
  }
  return ok;
}

/** Why a socket closed, from its close code (ADR-0057). */
const closeReason = (code: number) =>
  code === 4001
    ? ("expired" as const)
    : code === 4029
      ? ("too_many" as const)
      : code === 4008
        ? ("too_slow" as const)
        : ("lost" as const);

/**
 * `pingspan listen`: gets the environment's events over PingSpan's own connection, like
 * Stripe's listen, and posts each to `--forward-to` with its signed headers, one at a
 * time in the order they come. Runs until Ctrl+C, or until `signal` aborts in tests.
 */
export async function listen(
  s: Session,
  o: { forwardTo?: string; events?: string },
  deps: { open: OpenSocket; signal?: AbortSignal },
): Promise<void> {
  const to = o.forwardTo === undefined ? null : forwardUrl(o.forwardTo);
  const only = parseEvents(o.events);
  const { chat } = await s.connect();
  const out = s.out;
  const first = await chat.webhookListeners.create();

  const what = only ? [...only].join(", ") : "every event";
  if (out.json)
    out.ndjson({
      listening: true,
      secret: first.secret,
      forward_to: to?.href ?? null,
      events: only ? [...only] : null,
    });
  out.ok(
    to
      ? `Listening for ${what} · forwarding to ${out.bold(to.href)}`
      : `Listening for ${what} · printing them here`,
  );
  out.line(
    `  Signing secret  ${out.bold(first.secret)}  ${out.dim("same every run; set PINGSPAN_WEBHOOK_SECRET to it")}`,
  );
  out.note(out.dim("  Your other endpoints still get every event. Ctrl+C stops."));
  out.line();

  // Per event id, how many copies each socket carried. While two sockets overlap each
  // carries one copy of a broadcast, so a copy is new only when its socket has carried
  // more than any other: a replay, which comes again on the same socket, goes through.
  // A socket closed more than CLOSED_GRACE_MS ago overlaps nothing any more, so its
  // copies do not count: a replay that reaches only its successor goes through too.
  const seen = new Map<string, { at: number; copies: Map<number, number> }>();
  const closedAt = new Map<number, number>();
  let hinted = false;
  // Events go to the app one at a time, in the order they came.
  let queue = Promise.resolve();
  const event = (frame: EventFrame, socket: number) => {
    const now = Date.now();
    const before = seen.get(frame.id);
    const entry =
      before !== undefined && now - before.at <= OVERLAP_MS
        ? before
        : { at: now, copies: new Map<number, number>() };
    seen.delete(frame.id);
    seen.set(frame.id, entry);
    if (seen.size > SEEN) seen.delete(seen.keys().next().value ?? "");
    entry.at = now;
    const mine = (entry.copies.get(socket) ?? 0) + 1;
    entry.copies.set(socket, mine);
    const overlapping = (s: number) => now - (closedAt.get(s) ?? now) <= CLOSED_GRACE_MS;
    const others = [...entry.copies]
      .filter(([s]) => s !== socket && overlapping(s))
      .map(([, n]) => n);
    if (mine <= Math.max(0, ...others)) return;
    if (only && !only.has(frame.event_type)) return;
    queue = queue.then(async () => {
      const result = to ? await forward(to, first.secret, frame) : null;
      const ok = report(out, frame, result);
      if (to && !ok && !hinted) {
        hinted = true;
        out.note(
          out.dim(
            `Fixed it? pingspan events replay ${frame.id} sends it to this listener and your endpoints.`,
          ),
        );
      }
    });
  };

  const inbox: Inbox = { event, closed: (socket) => closedAt.set(socket, Date.now()) };

  await relay(chat, out, first, inbox, deps);
  await queue;
}

/** Where the sockets report: each event frame, and when each socket closed. */
interface Inbox {
  event(frame: EventFrame, socket: number): void;
  closed(socket: number): void;
}

type Ended = "stopped" | "expired" | "too_many" | "too_slow" | "lost";

/** One listener socket: `ready` with its lifetime in seconds once Core accepts it. */
interface Listener {
  ready: Promise<number>;
  closed: Promise<Ended | "replaced">;
  /** Closes it once the next socket took over. */
  replace(): void;
}

/** Opens socket `number`, which tells apart the copies of an event each socket carries. */
function connect(
  open: OpenSocket,
  ticket: WebhookListener,
  number: number,
  inbox: Inbox,
  signal: AbortSignal | undefined,
): Listener {
  const socket = open(ticket.url, ["listen.v1", `ticket.${ticket.ticket}`]);
  let replaced = false;
  let markReady: (expiresIn: number) => void = () => undefined;
  const ready = new Promise<number>((resolve) => {
    markReady = resolve;
  });
  const stop = () => socket.close(1000);
  // A stop that came while the ticket was being made closes the socket at once; an
  // aborted signal never fires its abort event again.
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  socket.addEventListener("message", (e) => {
    const parsed = typeof e.data === "string" ? Frame.safeParse(parseJson(e.data)) : null;
    if (!parsed?.success) return;
    if (parsed.data.type === "ready") markReady(parsed.data.expires_in);
    else inbox.event(parsed.data, number);
  });
  const closed = new Promise<Ended | "replaced">((resolve) => {
    socket.addEventListener("close", (e) => {
      signal?.removeEventListener("abort", stop);
      inbox.closed(number);
      resolve(signal?.aborted ? "stopped" : replaced ? "replaced" : closeReason(e.code));
    });
  });
  return {
    ready,
    closed,
    replace: () => {
      replaced = true;
      socket.close(1000);
    },
  };
}

/** The socket's lifetime once it is ready, or why it closed before. */
const opened = (l: Listener) =>
  Promise.race([
    l.ready.then((expiresIn) => ({ expiresIn })),
    l.closed.then((ended) => ({ ended })),
  ]);

/**
 * The connection's one lifecycle (ARCH-10): `starting` until the first socket is ready,
 * `live` while one is, `reconnecting` after one dropped.
 */
type Phase = "starting" | "live" | "reconnecting";
type PhaseEvent = "ready" | "dropped";

const PHASES: { [P in Phase]: { [E in PhaseEvent]?: Phase } } = {
  starting: { ready: "live" },
  live: { ready: "live", dropped: "reconnecting" },
  reconnecting: { ready: "live", dropped: "reconnecting" },
};

/**
 * The phase after `event`. The first socket dropping before it was ready has no
 * transition: a wrong address, or a refused handshake, which a browser-style WebSocket
 * cannot tell apart, so reconnecting would only loop.
 */
function transition(phase: Phase, event: PhaseEvent, url: string): Phase {
  const next = PHASES[phase][event];
  if (next === undefined)
    throw new CliError(`Couldn't open the listener's connection to PingSpan at ${url}.`, {
      code: "listener_unreachable",
      fix: "pingspan doctor",
    });
  return next;
}

/**
 * Keeps a listener open until `signal` aborts: the next socket opens a minute before the
 * current one's end and takes over once ready, so no event falls between them; a dropped
 * socket reconnects with growing pauses.
 */
async function relay(
  chat: ChatServer,
  out: Output,
  first: WebhookListener,
  inbox: Inbox,
  deps: { open: OpenSocket; signal?: AbortSignal },
): Promise<void> {
  const { signal } = deps;
  let ticket: WebhookListener | null = first;
  let current: Listener | null = null;
  let backoff = 1_000;
  let phase: Phase = "starting";
  let sockets = 0;

  while (!signal?.aborted) {
    if (current === null) {
      try {
        ticket ??= await chat.webhookListeners.create();
      } catch (e) {
        // A network failure, an outage or a rate limit is worth waiting out; a refusal
        // ends it.
        const retryable =
          e instanceof ChatError &&
          (e.code === "network_error" || e.status >= 500 || e.status === 429);
        if (!retryable) throw e;
        await pause(Math.max(backoff, e.retryAfterMs ?? 0), signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        continue;
      }
      current = connect(deps.open, ticket, ++sockets, inbox, signal);
      ticket = null;
    }
    const start = await opened(current);
    let ended: Ended | "replaced";
    if (phase === "starting" && "ended" in start && start.ended === "lost")
      phase = transition(phase, "dropped", first.url);
    if ("expiresIn" in start) {
      if (phase === "reconnecting") out.progress("Reconnected.");
      phase = transition(phase, "ready", first.url);
      backoff = 1_000;
      const renewal = new AbortController();
      const renewAt = pause(
        Math.max(0, start.expiresIn * 1_000 - RENEW_AHEAD_MS),
        AbortSignal.any([renewal.signal, ...(signal ? [signal] : [])]),
      ).then(() => "renew" as const);
      const next = await Promise.race([current.closed, renewAt]);
      renewal.abort();
      if (next === "renew") {
        if (signal?.aborted) continue;
        const successor = await chat.webhookListeners
          .create()
          .then((t) => connect(deps.open, t, ++sockets, inbox, signal))
          .catch(() => null);
        if (successor && "expiresIn" in (await opened(successor))) {
          current.replace();
          current = successor;
          continue;
        }
        // No successor: the current socket serves until it ends, then the loop reconnects.
        ended = await current.closed;
      } else ended = next;
    } else ended = start.ended;
    current = null;
    if (ended === "stopped") return;
    if (ended === "too_many")
      throw new CliError(
        "This environment already has 10 listeners open. Stop one, then run listen again.",
        { code: "too_many_listeners" },
      );
    if (ended === "too_slow")
      out.warn(
        "The connection to PingSpan fell behind, so PingSpan closed it; events sent meanwhile may be missed. pingspan events lists the ones your endpoints got.",
      );
    if (ended === "expired" || ended === "replaced") continue;
    if (phase === "live") out.progress("Lost the connection to PingSpan. Reconnecting…");
    phase = transition(phase, "dropped", first.url);
    await pause(backoff, signal);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}

const pause = (ms: number, signal?: AbortSignal) =>
  sleep(ms, undefined, { signal }).catch(() => undefined);
