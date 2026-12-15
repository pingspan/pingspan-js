import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type {
  ChatServer,
  WebhookEndpoint,
  WebhookEventRecord,
  WebhookEventType,
} from "@pingspan/sdk/server";
import { CliError } from "../errors.js";
import { clock, parseDuration, parseSince, until } from "../format.js";
import type { Output } from "../output.js";
import type { Session } from "../session.js";

/** An event as the API sends it, for --json. */
export const eventJson = (e: WebhookEventRecord) => ({
  id: e.id,
  type: e.type,
  created_at: e.createdAt,
  data: e.data,
  deliveries: e.deliveries.map((d) => ({
    endpoint_id: d.endpointId,
    state: d.state,
    attempts: d.attempts,
    next_attempt_at: d.nextAttemptAt,
    last_status: d.lastStatus,
    last_error: d.lastError,
    delivered_at: d.deliveredAt,
  })),
});

const host = (url: string | undefined) => (url ? new URL(url).host + new URL(url).pathname : "");

/** One word for an event's deliveries, the worst first, and why. */
export function deliverySummary(
  out: Output,
  e: WebhookEventRecord,
  endpoints: Map<string, WebhookEndpoint>,
): string {
  const failed = e.deliveries.find((d) => d.state === "failed");
  if (failed) {
    const why = failed.lastStatus ? `${failed.lastStatus}` : (failed.lastError ?? "no answer");
    return `${out.red("failed")} ${out.dim(`· ${why} from ${host(endpoints.get(failed.endpointId)?.url)}`)}`;
  }
  const pending = e.deliveries.find((d) => d.state === "pending");
  if (pending) {
    const parts = [`${pending.attempts} ${pending.attempts === 1 ? "try" : "tries"}`];
    if (pending.nextAttemptAt) parts.push(`next ${until(pending.nextAttemptAt)}`);
    if (pending.lastError) parts.push(pending.lastError);
    else if (pending.lastStatus) parts.push(String(pending.lastStatus));
    return `${out.amber("pending")} ${out.dim(`· ${parts.join(", ")}`)}`;
  }
  return out.green("delivered");
}

const endpointMap = async (chat: ChatServer) =>
  new Map((await chat.webhookEndpoints.list()).map((e) => [e.id, e]));

export async function listEvents(
  s: Session,
  o: { limit?: string; before?: string; follow?: boolean },
): Promise<void> {
  const { chat } = await s.connect();
  const out = s.out;
  const endpoints = await endpointMap(chat);
  const limit = o.limit === undefined ? 20 : Number(o.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new CliError("--limit takes a whole number from 1 to 100.", {
      code: "invalid_flag",
      exit: 2,
    });
  // Following starts from the newest event, whatever --before names.
  if (o.follow) return follow(s, chat, endpoints);
  const page = await chat.webhookEvents.list({ before: o.before, limit });
  out.data({ data: page.data.map(eventJson), has_more: page.hasMore });
  if (page.data.length === 0) {
    out.line(out.dim("  No events yet. Events are kept for your webhook endpoints only."));
    return;
  }
  out.table(
    ["TIME", "EVENT", "ID", "DELIVERY"],
    page.data.map((e) => [
      clock(e.createdAt),
      e.type,
      out.dim(e.id),
      deliverySummary(out, e, endpoints),
    ]),
  );
  const last = page.data.at(-1);
  if (page.hasMore && last) out.note(out.dim(`  More: pingspan events --before ${last.id}`));
}

/** Prints each new event as it arrives, until Ctrl+C: NDJSON in JSON mode. */
async function follow(
  s: Session,
  chat: ChatServer,
  endpoints: Map<string, WebhookEndpoint>,
): Promise<void> {
  const out = s.out;
  let newest = (await chat.webhookEvents.list({ limit: 1 })).data[0]?.id;
  out.progress("Following new events. Ctrl+C stops.");
  for (;;) {
    await sleep(2000);
    const { data } = await chat.webhookEvents.list({ limit: 100 });
    const fresh = [];
    for (const e of data) {
      if (e.id === newest) break;
      fresh.push(e);
    }
    if (data[0]) newest = data[0].id;
    for (const e of fresh.reverse()) {
      if (out.json) out.ndjson(eventJson(e));
      else
        out.line(
          `${out.dim(clock(e.createdAt))}  ${e.type.padEnd(22)} ${out.dim(e.id)}  ${deliverySummary(out, e, endpoints)}`,
        );
    }
  }
}

export async function replayEvent(s: Session, id: string): Promise<void> {
  const { chat } = await s.connect();
  const out = s.out;
  const e = await chat.webhookEvents.replay(id);
  const endpoints = await endpointMap(chat);
  const urls = e.deliveries.map((d) => endpoints.get(d.endpointId)?.url ?? d.endpointId);
  out.data(eventJson(e));
  out.ok(`Queued ${out.bold(e.type)} for ${urls.join(", ")}  ${out.dim(e.id)}`);
  out.note(out.dim("  Watch it: pingspan events --follow"));
}

/** What `events wait` and `trigger` look for. */
export interface Matcher {
  type?: WebhookEventType | string;
  since: Date;
  /** Dotted paths into the event's data and the value each must have, as text. */
  match: [path: string, value: string][];
}

const at = (data: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (v, k) => (v !== null && typeof v === "object" ? Reflect.get(v, k) : undefined),
      data,
    );

const matches = (e: WebhookEventRecord, m: Matcher) =>
  (m.type === undefined || e.type === m.type) &&
  new Date(e.createdAt) >= m.since &&
  m.match.every(([path, value]) => String(at(e.data, path)) === value);

/**
 * Waits for the newest event that matches, and with `delivered`, for every endpoint to
 * take it. Resolves with it, or at the timeout with the match whose deliveries are still
 * pending, or null when none matched.
 */
export async function waitForEvent(
  chat: ChatServer,
  m: Matcher,
  o: { timeoutMs: number; delivered: boolean },
): Promise<WebhookEventRecord | null> {
  const deadline = Date.now() + o.timeoutMs;
  for (;;) {
    const { data } = await chat.webhookEvents.list({ limit: 100 });
    const hit = data.find((e) => matches(e, m));
    if (hit) {
      const settled = hit.deliveries.every((d) => d.state !== "pending");
      if (!o.delivered || settled || hit.deliveries.some((d) => d.state === "failed")) return hit;
    }
    if (Date.now() >= deadline) return hit ?? null;
    await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
}

const parseMatch = (pairs: string[]): Matcher["match"] =>
  pairs.map((p) => {
    const i = p.indexOf("=");
    if (i < 1)
      throw new CliError(`--match takes path=value, such as message.id=msg_01…, not "${p}".`, {
        code: "invalid_flag",
        exit: 2,
      });
    return [p.slice(0, i), p.slice(i + 1)];
  });

export async function waitCommand(
  s: Session,
  o: { type?: string; match: string[]; since: string; timeout: string; delivered?: boolean },
): Promise<void> {
  const { chat } = await s.connect();
  const out = s.out;
  const timeoutMs = parseDuration("--timeout", o.timeout);
  const m: Matcher = { type: o.type, since: parseSince(o.since), match: parseMatch(o.match) };
  if ((await chat.webhookEndpoints.list()).length === 0)
    throw new CliError(
      "This environment has no webhook endpoint, and events are kept only for endpoints.",
      { code: "no_endpoints", fix: "Add an endpoint in the dashboard, under Webhooks." },
    );
  out.progress(`Waiting for ${o.type ?? "an event"}…`);
  const e = await waitForEvent(chat, m, { timeoutMs, delivered: o.delivered === true });
  if (!e)
    throw new CliError(`No matching event within ${o.timeout}.`, {
      code: "timeout",
      fix: "pingspan events",
    });
  out.data(eventJson(e));
  // A failed delivery ends the wait at once, even while another endpoint's is pending.
  const failed = e.deliveries.filter((d) => d.state === "failed");
  if (failed.length > 0)
    throw new CliError(
      `${e.type} ${e.id} reached the endpoints, and ${failed.length} of ${e.deliveries.length} failed it.`,
      { code: "delivery_failed", fix: "pingspan events" },
    );
  const pending = e.deliveries.filter((d) => d.state === "pending");
  if (o.delivered && pending.length > 0) {
    const endpoints = await endpointMap(chat);
    throw new CliError(
      `${e.type} ${e.id} matched, and ${pending.length} of ${e.deliveries.length} endpoints hadn't taken it within ${o.timeout}: ${stripVTControlCharacters(deliverySummary(out, e, endpoints))}.`,
      { code: "timeout", fix: "pingspan events" },
    );
  }
  const endpoints = await endpointMap(chat);
  out.ok(`${out.bold(e.type)}  ${out.dim(e.id)}  ${deliverySummary(out, e, endpoints)}`);
}
