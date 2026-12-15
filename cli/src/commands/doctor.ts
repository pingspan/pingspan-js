import { ChatError, ChatServer } from "@pingspan/sdk/server";
import { readSavedKey, readSignIn } from "../credentials.js";
import { CliError } from "../errors.js";
import { day, since } from "../format.js";
import { maskKey } from "../output.js";
import { type Credential, findApp, type Session } from "../session.js";
import { VERSION } from "../version.js";

type Status = "pass" | "warn" | "fail";
interface Check {
  name: string;
  status: Status;
  detail: string;
}

const MIN_NODE = [22, 12] as const;

/** Every check a support ticket needs, each pass, warn or fail. Never prints a secret. */
export async function doctor(s: Session): Promise<void> {
  const checks: Check[] = [{ name: "cli", status: "pass", detail: `CLI ${VERSION}` }];
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeOk = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  checks.push({
    name: "node",
    status: nodeOk ? "pass" : "fail",
    detail: `Node ${process.versions.node}${nodeOk ? "" : `; the CLI needs ${MIN_NODE.join(".")} or later`}`,
  });

  // The keychain is read on its own, so it is checked even when PINGSPAN_API_KEY wins.
  let keychainOk = false;
  try {
    const key = await readSavedKey(s.vault);
    const signIn = key ? null : await readSignIn(s.vault);
    keychainOk = true;
    checks.push({
      name: "keychain",
      status: "pass",
      detail: signIn
        ? `The sign-in is saved in ${s.vault.name}`
        : key
          ? `A key is saved in ${s.vault.name}`
          : `${s.vault.name.replace(/^the/, "The")} works; nothing saved`,
    });
  } catch (e) {
    checks.push({
      name: "keychain",
      status: s.config.envKey ? "warn" : "fail",
      detail: e instanceof Error ? e.message : String(e),
    });
  }

  let saved: Credential | null = null;
  let credentialError: string | null = null;
  try {
    saved = await s.credential();
  } catch (e) {
    // A keychain failure is reported above; other refusals (a sign-in for another API) here.
    if (keychainOk) credentialError = e instanceof Error ? e.message : String(e);
  }

  if (credentialError !== null)
    checks.push({ name: "credential", status: "fail", detail: credentialError });
  else if (!saved)
    checks.push({
      name: "credential",
      status: "fail",
      detail: "Not signed in: run pingspan login, or set PINGSPAN_API_KEY",
    });
  else {
    const host = new URL(s.config.apiUrl).host;
    const started = performance.now();
    const failure = (e: unknown) =>
      e instanceof CliError
        ? e.message
        : e instanceof ChatError
          ? `${host}: ${e.code}${e.requestId ? ` (request ${e.requestId})` : ""}`
          : String(e);
    let chat: ChatServer | null = null;
    let reached = false;
    if (saved.kind === "key") {
      const { key } = saved;
      checks.push({
        name: "credential",
        status: "pass",
        detail: `${maskKey(key)} ${saved.source === "env" ? "from PINGSPAN_API_KEY" : "saved on this computer"}${key.startsWith("sk_live_") ? "; commands use it only with --live" : ""}`,
      });
      chat = new ChatServer({ apiKey: key, baseUrl: s.config.apiUrl, maxRetries: 0 });
      try {
        const env = await chat.environment.get();
        reached = true;
        checks.push({
          name: "api",
          status: "pass",
          detail: `Reached ${host} in ${Math.round(performance.now() - started)} ms · ${env.mode} ${env.id}`,
        });
      } catch (e) {
        checks.push({ name: "api", status: "fail", detail: failure(e) });
      }
    } else {
      const { signIn } = saved;
      try {
        const account = await s.account(signIn);
        reached = true;
        checks.push({
          name: "credential",
          status: "pass",
          detail: `Signed in as ${account.email} on ${account.session.computerName} · until ${day(account.session.expiresAt)}`,
        });
        checks.push({
          name: "api",
          status: "pass",
          detail: `Reached ${host} in ${Math.round(performance.now() - started)} ms`,
        });
        const app = signIn.app_id === null ? null : findApp(account, signIn.app_id);
        const environment = app?.app.environments.find((e) => e.mode === "test");
        if (app && environment)
          chat = new ChatServer({
            apiKey: async () =>
              (await s.signIn.environmentToken(signIn.token, environment.id)).token,
            baseUrl: s.config.apiUrl,
            maxRetries: 0,
          });
        else
          checks.push({
            name: "app",
            status: "fail",
            detail: "No app chosen for commands: run pingspan switch",
          });
      } catch (e) {
        checks.push({ name: "credential", status: "fail", detail: failure(e) });
      }
    }
    if (reached && chat)
      try {
        const endpoints = await chat.webhookEndpoints.list();
        const failing = endpoints.filter((e) => e.enabled && e.failingSince);
        const first = failing[0];
        checks.push({
          name: "webhooks",
          status: endpoints.length === 0 || first ? "warn" : "pass",
          detail:
            endpoints.length === 0
              ? "No webhook endpoints"
              : first?.failingSince
                ? `${first.id} failing since ${since(first.failingSince)}`
                : `${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"}, none failing`,
        });
      } catch (e) {
        // A send_only or mcp_test key may not list endpoints; that is not a broken setup.
        const forbidden = e instanceof ChatError && e.code === "forbidden";
        checks.push({
          name: "webhooks",
          status: forbidden ? "warn" : "fail",
          detail: forbidden
            ? saved.kind === "key"
              ? "This key's scope can't list webhook endpoints"
              : "Your role in the organization can't list webhook endpoints"
            : failure(e),
        });
      }
  }

  const out = s.out;
  out.data({ checks });
  const mark = { pass: out.green("✓"), warn: out.amber("!"), fail: out.red("✗") };
  for (const c of checks) out.line(`${mark[c.status]} ${c.detail}`);
  const failed = checks.filter((c) => c.status === "fail").length;
  if (failed > 0)
    throw new CliError(`${failed} check${failed === 1 ? "" : "s"} failed.`, {
      code: "doctor_failed",
    });
}
