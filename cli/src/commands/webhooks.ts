import type { WebhookEndpoint, WebhookEventType } from "@pingspan/sdk/server";
import { CliError } from "../errors.js";
import { since } from "../format.js";
import type { Output } from "../output.js";
import type { Session } from "../session.js";

const endpointJson = (e: WebhookEndpoint) => ({
  id: e.id,
  url: e.url,
  events: e.events,
  enabled: e.enabled,
  disabled_reason: e.disabledReason,
  failing_since: e.failingSince,
  created_at: e.createdAt,
  updated_at: e.updatedAt,
});

const endpointState = (out: Output, e: WebhookEndpoint): string =>
  !e.enabled
    ? out.dim(e.disabledReason === "failing" ? "turned off after failing" : "off")
    : e.failingSince
      ? out.red(`failing since ${since(e.failingSince)}`)
      : out.green("ok");

export async function listWebhooks(s: Session): Promise<void> {
  const { chat } = await s.connect();
  const out = s.out;
  const endpoints = await chat.webhookEndpoints.list();
  out.data({ data: endpoints.map(endpointJson) });
  if (endpoints.length === 0) {
    out.line(out.dim("  No endpoints. Add one in the dashboard, under Webhooks."));
    return;
  }
  out.table(
    ["ID", "URL", "EVENTS", "STATE"],
    endpoints.map((e) => [
      e.id,
      e.url,
      e.events.length === 0
        ? "all"
        : e.events.length === 1
          ? (e.events[0] ?? "")
          : `${e.events.length} types`,
      endpointState(out, e),
    ]),
  );
}

export async function testWebhook(s: Session, id: string, o: { event: string }): Promise<void> {
  const { chat } = await s.connect();
  const out = s.out;
  const endpoint = (await chat.webhookEndpoints.list()).find((e) => e.id === id);
  if (!endpoint)
    throw new CliError(`No endpoint has the id ${id}.`, {
      code: "not_found",
      fix: "pingspan webhooks",
    });
  // The API checks the type, and answers with its own list when it is not one.
  const r = await chat.webhookEndpoints.test(id, o.event as WebhookEventType);
  out.data({
    ok: r.ok,
    event_id: r.eventId,
    status: r.status,
    error: r.error,
    latency_ms: r.latencyMs,
  });
  out.line(`Sent a signed sample ${out.bold(o.event)} to ${endpoint.url}`);
  const took = r.latencyMs >= 1000 ? `${(r.latencyMs / 1000).toFixed(1)} s` : `${r.latencyMs} ms`;
  const answer = (status: string) =>
    r.status !== null ? `answered ${status} in ${took}` : `gave no answer: ${r.error ?? "unknown"}`;
  if (r.ok) {
    out.ok(`It ${answer(out.bold(String(r.status)))}`);
    out.note(out.dim("  Samples aren't stored or retried."));
    return;
  }
  out.note(out.dim("  Samples aren't stored or retried."));
  throw new CliError(`It ${answer(String(r.status))}. Fix it, then run this again.`, {
    code: "endpoint_failed",
  });
}
