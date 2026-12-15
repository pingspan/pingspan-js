import { ChatError } from "@pingspan/sdk/server";
import { CliError } from "../errors.js";
import { day, since } from "../format.js";
import { maskKey } from "../output.js";
import type { Session } from "../session.js";
import { VERSION } from "../version.js";

const COMMON: [string, string][] = [
  ["send", "Send a test message"],
  ["listen", "Get webhooks on this computer, no tunnel"],
  ["trigger", "Cause an event in test"],
  ["events", "See, replay and wait for webhook events"],
  ["webhooks", "Your endpoints, and a signed test send"],
  ["keys", "Create, rotate and revoke API keys"],
];

/**
 * Bare `pingspan`: where commands act, with which key or sign-in, and what needs
 * attention.
 */
export async function status(s: Session): Promise<void> {
  const out = s.out;
  const cred = await s.credential();
  out.line(`${out.bold("PingSpan CLI")} ${out.dim(VERSION)}`);
  if (!cred) {
    out.data({ signed_in: false });
    out.line();
    out.line("Build and test chat in your app from the terminal.");
    out.line("You're not signed in on this computer.");
    out.line();
    out.line(`  Sign in           ${out.bold("pingspan login")}`);
    out.line(`  Keep a key here   ${out.bold("pbpaste | pingspan login --with-key")}`);
    out.line(`  Or per command    ${out.bold("PINGSPAN_API_KEY=sk_test_… pingspan send")}`);
    if (!out.interactive)
      throw new CliError("You're not signed in on this computer.", {
        code: "not_signed_in",
        fix: "pingspan login   or set PINGSPAN_API_KEY",
      });
    return;
  }
  const { chat, place } = await s.connect();
  let scope: string | null = null;
  if (cred.kind === "key")
    try {
      const { key } = cred;
      scope =
        (await chat.apiKeys.list()).find((k) => k.status === "active" && key.endsWith(k.last4))
          ?.scope ?? null;
    } catch (e) {
      // A send_only or read_only key may not list keys; its scope is then unknown.
      if (!(e instanceof ChatError && e.code === "forbidden")) throw e;
    }
  const endpoints = await chat.webhookEndpoints.list().catch((e: unknown) => {
    if (e instanceof ChatError && e.code === "forbidden") return null;
    throw e;
  });
  const failing = (endpoints ?? []).filter((e) => e.enabled && e.failingSince);
  const webhooks = endpoints && {
    count: endpoints.length,
    failing: failing.map((e) => ({ id: e.id, failing_since: e.failingSince })),
  };
  if (cred.kind === "key") {
    const source = cred.source === "env" ? "from PINGSPAN_API_KEY" : "saved on this computer";
    out.data({
      signed_in: true,
      mode: place.mode,
      environment_id: place.environmentId,
      credential: { key: maskKey(cred.key), scope, source: cred.source },
      webhook_endpoints: webhooks,
    });
    out.line(
      `  Key          ${out.bold(maskKey(cred.key))}${scope ? ` ${scope}` : ""} ${out.dim(source)}`,
    );
  } else {
    const { signIn } = cred;
    out.data({
      signed_in: true,
      mode: place.mode,
      environment_id: place.environmentId,
      app: place.label,
      credential: {
        email: signIn.email,
        computer: signIn.computer,
        live_allowed: signIn.live_allowed,
        expires_at: signIn.expires_at,
        source: "sign-in",
      },
      webhook_endpoints: webhooks,
    });
    out.line(`  Account      ${signIn.email}`);
    out.line(
      `  Signed in    ${signIn.computer} until ${day(signIn.expires_at)} ${out.dim(
        `· ${signIn.live_allowed ? "live allowed" : "test only"}`,
      )}`,
    );
  }
  if (endpoints) {
    const first = failing[0];
    out.line(
      `  Webhooks     ${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"}` +
        (first?.failingSince
          ? ` ${out.dim("·")} ${out.red(`${failing.length} failing since ${since(first.failingSince)}`)}  ${out.dim("pingspan events")}`
          : ""),
    );
  }
  out.note();
  out.note(out.bold("Common commands"));
  for (const [c, what] of COMMON) out.note(`  ${c.padEnd(9)} ${what}`);
  out.note(out.dim("Every command: pingspan help"));
}
