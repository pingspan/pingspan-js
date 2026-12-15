import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { autocomplete, cancel, isCancel, spinner } from "@clack/prompts";
import {
  ChatError,
  ChatServer,
  type CliAccount,
  type CliPlatform,
  CommandLineSignIn,
} from "@pingspan/sdk/server";
import { z } from "zod";
import { SecretKey } from "../config.js";
import {
  forgetAll,
  forgetWaiting,
  readSignIn,
  readWaiting,
  type SignIn,
  saveKey,
  saveSignIn,
  saveWaiting,
  type Waiting,
} from "../credentials.js";
import { CliError, EXIT, usageError } from "../errors.js";
import { day } from "../format.js";
import { maskKey } from "../output.js";
import {
  type AppChoice,
  appLabel,
  appNeedsSignIn,
  appsOf,
  findApp,
  type Session,
} from "../session.js";

const PIPE = "pbpaste | pingspan login --with-key";

/** Opens `url` in the person's browser; false when it could not. Tests replace it. */
export type OpenUrl = (url: string) => Promise<boolean>;

/**
 * Signs this computer in. With no flag, through the browser: RFC 8628's device code, which
 * the person compares on the dashboard and allows (ADR-0052). With `--with-key`, a key read
 * from stdin, never a flag value, which would stay in shell history (gh auth login
 * --with-token). In JSON mode the sign-in starts and the command ends at once, so agents
 * and scripts never wait on a prompt; `--wait` then finishes it.
 */
export async function login(
  s: Session,
  value: string | undefined,
  o: { withKey?: boolean; wait?: boolean },
  openUrl: OpenUrl,
): Promise<void> {
  if (value !== undefined)
    throw usageError(
      value.startsWith("sk_")
        ? "A key can't be passed as a flag value: it would stay in your shell history."
        : `pingspan login takes no argument, and got "${value}".`,
      "key_in_argument",
      `Pipe it in instead:  ${PIPE}`,
    );
  if (o.withKey) return loginWithKey(s);
  if (o.wait) {
    const waiting = await readWaiting(s.vault);
    if (!waiting || waiting.api_url !== s.config.apiUrl)
      throw usageError(
        "No sign-in is waiting on this computer.",
        "nothing_waiting",
        "pingspan login --json",
      );
    return finish(s, waiting);
  }
  const started = await s.signIn.start({ name: computerName(), platform: platformOf() });
  const waiting: Waiting = {
    version: 1,
    api_url: s.config.apiUrl,
    device_code: started.deviceCode,
    expires_at: Date.now() + started.expiresIn * 1000,
    interval: started.interval,
  };
  const out = s.out;
  if (out.json) {
    await saveWaiting(s.vault, waiting);
    out.data({
      verification_url: started.verificationUriComplete,
      user_code: started.userCode,
      expires_in: started.expiresIn,
      next_step: "pingspan login --wait --json",
    });
    return;
  }
  out.line(`Your one-time code:  ${out.bold(started.userCode)}`);
  if (canOpenBrowser(s.env) && (await openUrl(started.verificationUriComplete))) {
    out.line(`Opening ${out.link(started.verificationUri)} in your browser…`);
    out.note(out.dim("Check that the page shows the same code, then choose Allow."));
  } else {
    out.line("This terminal can't open a browser. On any device:");
    out.line(`  1. Go to          ${out.link(started.verificationUri)}`);
    out.line(`  2. Enter the code ${out.bold(started.userCode)}`);
  }
  out.note();
  return finish(s, waiting);
}

/** Polls until the person answers, then saves the sign-in and the app commands use. */
async function finish(s: Session, waiting: Waiting): Promise<void> {
  const out = s.out;
  const ended = async (error: CliError) => {
    await forgetWaiting(s.vault);
    return error;
  };
  const expired = () =>
    new CliError("The code expired before it was allowed. Nothing was signed in.", {
      code: "expired_token",
      fix: "pingspan login",
    });
  let interval = waiting.interval * 1000;
  const remaining = () => {
    const left = Math.max(0, Math.round((waiting.expires_at - Date.now()) / 1000));
    return `expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  };
  // The spinner listens for Ctrl+C, which then no longer ends the process: it aborts here.
  const cancelled = new AbortController();
  const spin = out.interactive
    ? spinner({ output: process.stderr, onCancel: () => cancelled.abort() })
    : null;
  const waitingText = "Waiting for you to allow this computer…";
  if (spin) spin.start(`${waitingText}  ${out.dim(remaining())}`);
  else out.progress(`${waitingText}  ${remaining()}. Ctrl+C cancels.`);
  const poll = async () => {
    for (;;) {
      if (Date.now() >= waiting.expires_at) throw await ended(expired());
      // The countdown moves each second; the API is asked once per interval.
      const next = Date.now() + interval;
      while (spin && Date.now() < next) {
        spin.message(`${waitingText}  ${out.dim(remaining())}`);
        // Never negative: the clock may pass `next` after the loop's check.
        const wait = Math.max(0, Math.min(1000, next - Date.now()));
        await sleep(wait, undefined, { signal: cancelled.signal });
      }
      if (!spin) await sleep(interval);
      try {
        return await s.signIn.createSession(waiting.device_code);
      } catch (e) {
        if (!(e instanceof ChatError)) throw e;
        if (e.code === "authorization_pending") continue;
        if (e.code === "slow_down") {
          interval += 5000;
          continue;
        }
        if (e.code === "access_denied")
          throw await ended(
            new CliError("The sign-in was refused in the browser. Nothing was signed in.", {
              code: "access_denied",
              fix: "pingspan login",
            }),
          );
        if (e.code === "expired_token") throw await ended(expired());
        throw e;
      }
    }
  };
  let session: Awaited<ReturnType<typeof poll>>;
  try {
    session = await poll();
  } catch (e) {
    if (cancelled.signal.aborted)
      throw new CliError("Cancelled. Nothing was signed in.", {
        code: "cancelled",
        exit: EXIT.cancelled,
      });
    spin?.error("Not signed in.");
    throw e;
  }
  // Ctrl+C while the last poll was in flight still cancels, though the poll was allowed.
  if (cancelled.signal.aborted) {
    await s.signIn.signOut(session.token).catch(() => undefined);
    await forgetWaiting(s.vault).catch(() => undefined);
    throw new CliError("Cancelled. Nothing was signed in.", {
      code: "cancelled",
      exit: EXIT.cancelled,
    });
  }
  spin?.stop("Allowed.");
  let previous: SignIn | null = null;
  let account: CliAccount;
  let app: AppChoice | null;
  try {
    // In the try: a keychain that fails here would otherwise leave the new session
    // valid on PingSpan, with nothing on this computer keeping its token.
    await forgetWaiting(s.vault);
    previous = await readSignIn(s.vault).catch(() => null);
    account = await s.signIn.account(session.token);
    app = await chooseApp(s, account, previous?.app_id ?? null, "Which app should commands use?");
    await saveSignIn(s.vault, {
      version: 1,
      api_url: s.config.apiUrl,
      token: session.token,
      email: account.email,
      computer: account.session.computerName,
      live_allowed: session.liveAllowed,
      expires_at: session.expiresAt,
      app_id: app?.app.id ?? null,
    });
  } catch (e) {
    // Nothing keeps the new session's token, so it ends at once.
    await s.signIn.signOut(session.token).catch(() => undefined);
    throw e;
  }
  // The sign-in it replaces ends too, so no token stays valid that nothing keeps.
  if (previous) await signOutOf(previous);
  out.data({
    signed_in: true,
    email: account.email,
    computer: account.session.computerName,
    live_allowed: session.liveAllowed,
    expires_at: session.expiresAt,
    app: app && { id: app.app.id, name: app.app.name, organization: app.organization.name },
  });
  out.ok(
    `Signed in as ${out.bold(account.email)} on ${account.session.computerName} ${out.dim(
      `· until ${day(session.expiresAt)} · ${session.liveAllowed ? "live allowed" : "test only"}`,
    )}`,
  );
  if (!app) {
    out.warn("You don't belong to an organization with an app yet.");
    out.note(out.dim("  Create one in the dashboard, then run pingspan switch."));
    return;
  }
  out.ok(`Using ${out.bold(appLabel(app))} · test  ${out.dim("change it with pingspan switch")}`);
  if (s.config.envKey)
    out.warn("PINGSPAN_API_KEY is set in this shell, and wins over the sign-in.");
  out.next([
    ['pingspan send "Hello"', "send your first message"],
    ["pingspan listen --forward-to localhost:3000", "get webhooks on this computer"],
    ["pingspan keys", "your environment's API keys"],
  ]);
}

/**
 * The app commands use: the one asked for on a terminal, else `current` while it still
 * exists, else the first. Apps of organizations that keep the command line off live, or
 * when this computer's sign-in doesn't allow live, say so.
 */
async function chooseApp(
  s: Session,
  account: CliAccount,
  current: string | null,
  message: string,
): Promise<AppChoice | null> {
  const apps = appsOf(account);
  const kept = current === null ? null : findApp(account, current);
  if (apps.length <= 1 || !s.out.interactive) return kept ?? apps[0] ?? null;
  const answer = await autocomplete({
    message: `${message} ${s.out.dim("type to filter")}`,
    initialValue: kept?.app.id,
    options: apps.map((a) => ({
      value: a.app.id,
      label: a.app.name,
      hint: [
        a.organization.name,
        a.organization.role,
        a.app.id === current ? "current" : null,
        account.session.liveAllowed && a.organization.cliLive
          ? null
          : "live not allowed on this computer",
      ]
        .filter((x) => x !== null)
        .join(" · "),
    })),
  });
  if (isCancel(answer)) {
    cancel("Nothing changed.");
    throw new CliError("Cancelled. Nothing changed.", { code: "cancelled", exit: EXIT.cancelled });
  }
  return apps.find((a) => a.app.id === answer) ?? null;
}

async function loginWithKey(s: Session): Promise<void> {
  if (process.stdin.isTTY)
    throw usageError("--with-key reads the key from a pipe.", "no_stdin", PIPE);
  const key = (await text(process.stdin)).trim();
  if (!SecretKey.safeParse(key).success)
    throw usageError(
      "That isn't a secret key: it starts with sk_test_ or sk_live_.",
      "invalid_key",
      "Copy it from the dashboard, under API keys.",
    );
  const env = await new ChatServer({ apiKey: key, baseUrl: s.config.apiUrl }).environment.get();
  const previous = await readSignIn(s.vault).catch(() => null);
  await saveKey(s.vault, key);
  if (previous) await signOutOf(previous);
  const out = s.out;
  out.data({ saved: true, key: maskKey(key), mode: env.mode, environment_id: env.id });
  out.ok(`Saved ${out.bold(maskKey(key))} for ${env.id} · ${env.mode} in ${s.vault.name}`);
  if (previous) out.note(out.dim(`  It replaces the browser sign-in of ${previous.email}.`));
  if (s.config.envKey)
    out.warn("PINGSPAN_API_KEY is set in this shell, and wins over the saved key.");
  if (env.mode === "live") out.note(out.dim("  Commands use it only with --live."));
}

/** Signs this computer out: its browser sign-in ends on PingSpan too, and nothing stays. */
export async function logout(s: Session): Promise<void> {
  const removed = await forgetAll(s.vault);
  const out = s.out;
  // An unreadable sign-in has no token to end it with, so it ends from the dashboard.
  let endedOnline = !removed.unreadable;
  if (removed.signIn)
    try {
      await signOutOf(removed.signIn, { throws: true });
    } catch (e) {
      // Already ended is signed out all the same.
      endedOnline = e instanceof ChatError && e.code === "unauthenticated";
    }
  out.data({
    removed: removed.key || removed.signIn !== null || removed.unreadable,
    signed_out: endedOnline,
  });
  if (removed.signIn) out.ok(`Signed out ${removed.signIn.email} on this computer.`);
  else if (removed.unreadable) out.ok("Removed the sign-in saved on this computer.");
  else if (removed.key) out.ok("Removed the key saved on this computer.");
  else out.line("Nothing was saved on this computer.");
  if (!endedOnline)
    out.warn(
      `${removed.unreadable ? "The sign-in couldn't be read" : "PingSpan couldn't be reached"} to end it there too: sign it out in the dashboard, under Account › Security.`,
    );
  if (s.config.envKey) out.note(out.dim("  PINGSPAN_API_KEY is still set in this shell."));
}

/** Changes the app commands use, for a browser sign-in (`--app` changes it for one command). */
export async function switchApp(s: Session, ref: string | undefined): Promise<void> {
  const credential = await s.credential();
  if (!credential)
    throw new CliError("You're not signed in on this computer.", {
      code: "not_signed_in",
      fix: "pingspan login",
    });
  if (credential.kind === "key") throw appNeedsSignIn("switch", credential.source);
  const signIn: SignIn = credential.signIn;
  const account = await s.account(signIn);
  let app: AppChoice | null;
  if (ref !== undefined) {
    app = findApp(account, ref);
    if (!app) throw usageError(`No app "${ref}" in your organizations.`, "app_not_found");
  } else {
    if (!s.out.interactive)
      throw usageError(
        "Name the app to use.",
        "missing_argument",
        `pingspan switch <app>   one of: ${appsOf(account)
          .map((a) => a.app.name)
          .join(", ")}`,
      );
    app = await chooseApp(s, account, signIn.app_id, "Use which app?");
  }
  if (!app)
    throw new CliError("You don't belong to an organization with an app yet.", {
      code: "no_app",
      fix: "Create one in the dashboard, then run pingspan switch.",
    });
  await saveSignIn(s.vault, { ...signIn, app_id: app.app.id });
  const out = s.out;
  out.data({ app: { id: app.app.id, name: app.app.name, organization: app.organization.name } });
  out.ok(`Now using ${out.bold(appLabel(app))} · test`);
}

/**
 * Ends a saved sign-in on the API that issued it, never on another (CLI-5): the keychain
 * may hold one made with another PINGSPAN_API_URL. Unless `throws`, a failure is ignored.
 */
async function signOutOf(signIn: SignIn, o: { throws?: boolean } = {}): Promise<void> {
  try {
    await new CommandLineSignIn({ baseUrl: signIn.api_url }).signOut(signIn.token);
  } catch (e) {
    if (o.throws) throw e;
  }
}

/** The computer's name, as the Allow page shows it (64 characters at most). */
const computerName = (): string => hostname().slice(0, 64) || "computer";

const platformOf = (): CliPlatform => {
  switch (process.platform) {
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return "other";
  }
};

/** Whether a browser can open here: not over SSH, and on Linux only with a display. */
const BrowserEnv = z.object({
  SSH_CONNECTION: z.string().optional(),
  SSH_TTY: z.string().optional(),
  DISPLAY: z.string().optional(),
  WAYLAND_DISPLAY: z.string().optional(),
});
const canOpenBrowser = (processEnv: NodeJS.ProcessEnv): boolean => {
  const env = BrowserEnv.parse(processEnv);
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
};

/** The system's way to open a link: open, xdg-open, or the URL handler on Windows. */
export const openInBrowser: OpenUrl = (url) =>
  new Promise((resolve) => {
    const [command, args] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
