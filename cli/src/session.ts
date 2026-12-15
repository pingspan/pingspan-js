import { cancel, isCancel, text } from "@clack/prompts";
import {
  ChatError,
  ChatServer,
  type CliAccount,
  type CliOrganization,
  CommandLineSignIn,
} from "@pingspan/sdk/server";
import type { Config } from "./config.js";
import { readSavedKey, readSignIn, type SignIn, type Vault } from "./credentials.js";
import { CliError, EXIT, usageError } from "./errors.js";
import { maskKey, type Output, type Place } from "./output.js";

/** The flags every command takes. */
export interface Globals {
  live: boolean;
  yes: boolean;
  /** Another app than the chosen one, for this command only (signed in with the browser). */
  app: string | undefined;
}

/** What commands act with: a secret key, or this computer's browser sign-in. */
export type Credential =
  | { kind: "key"; key: string; source: "env" | "keychain" }
  | { kind: "sign-in"; signIn: SignIn };

export interface Connected {
  credential: Credential;
  chat: ChatServer;
  place: Place;
}

/** An app the signed-in person may use, with its organization. */
export interface AppChoice {
  organization: CliOrganization;
  app: CliOrganization["apps"][number];
}

const modeOf = (key: string): Place["mode"] => (key.startsWith("sk_live_") ? "live" : "test");

const NOT_SIGNED_IN = () =>
  new CliError("You're not signed in on this computer.", {
    code: "not_signed_in",
    fix: "pingspan login   or set PINGSPAN_API_KEY",
  });

/** The sign-in ended under the CLI: signed out from the dashboard, expired, or reset. */
const signInEnded = (): CliError =>
  new CliError("Your sign-in on this computer ended: it was signed out, or it expired.", {
    code: "sign_in_ended",
    fix: "pingspan login",
  });

/** Every app of active organizations, in the account's order. */
export const appsOf = (account: CliAccount): AppChoice[] =>
  account.organizations
    .filter((o) => o.state === "active")
    .flatMap((organization) => organization.apps.map((app) => ({ organization, app })));

/**
 * The app `ref` names, by id or by name without case; null when none does. A name that
 * apps of several organizations share is refused, so a command never acts on the wrong one.
 */
export const findApp = (account: CliAccount, ref: string): AppChoice | null => {
  const apps = appsOf(account);
  const byId = apps.find((a) => a.app.id === ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const named = apps.filter((a) => a.app.name.toLowerCase() === lower);
  if (named.length > 1)
    throw usageError(
      `${named.length} apps are named "${ref}": ${named.map((a) => `${appLabel(a)} (${a.app.id})`).join(", ")}.`,
      "app_ambiguous",
      `Name it by id:  pingspan switch ${named[0]?.app.id ?? "<id>"}`,
    );
  return named[0] ?? null;
};

/** `what` (`--app`, `switch`) chooses an app, which only a browser sign-in has. */
export const appNeedsSignIn = (what: string, source: "env" | "keychain"): CliError =>
  source === "env"
    ? usageError(
        `${what} works with a browser sign-in, and PINGSPAN_API_KEY is set: it wins over the sign-in.`,
        "app_needs_sign_in",
        "Unset PINGSPAN_API_KEY to use the sign-in.",
      )
    : usageError(
        `${what} works with a browser sign-in; a key belongs to one environment.`,
        "app_needs_sign_in",
        "pingspan login",
      );

/** "Matchbox Labs › Matchbox": where an app sits, as the context line names it. */
export const appLabel = (a: AppChoice): string => `${a.organization.name} › ${a.app.name}`;

/** One run of the CLI: its output, settings, flags and the keychain. */
export class Session {
  constructor(
    readonly out: Output,
    readonly config: Config,
    readonly flags: Globals,
    readonly vault: Vault,
    readonly env: NodeJS.ProcessEnv,
  ) {}

  /** The command line's sign-in operations on the configured API. */
  get signIn(): CommandLineSignIn {
    return new CommandLineSignIn({ baseUrl: this.config.apiUrl });
  }

  /**
   * What commands use: PINGSPAN_API_KEY, else what is saved on this computer, a key or a
   * browser sign-in. A sign-in made against another API is not used here: its token
   * never goes to another host.
   */
  async credential(): Promise<Credential | null> {
    if (this.config.envKey) return { kind: "key", key: this.config.envKey, source: "env" };
    const saved = await readSavedKey(this.vault);
    if (saved) return { kind: "key", key: saved, source: "keychain" };
    const signIn = await readSignIn(this.vault);
    if (signIn && signIn.api_url !== this.config.apiUrl)
      throw new CliError(
        `This computer is signed in to ${signIn.api_url}, and PINGSPAN_API_URL is ${this.config.apiUrl}.`,
        { code: "other_api", fix: "pingspan login" },
      );
    return signIn ? { kind: "sign-in", signIn } : null;
  }

  /** The signed-in person's account, or the error that says their sign-in ended. */
  async account(signIn: SignIn): Promise<CliAccount> {
    try {
      return await this.signIn.account(signIn.token);
    } catch (e) {
      if (e instanceof ChatError && e.code === "unauthenticated") throw signInEnded();
      throw e;
    }
  }

  /**
   * The SDK client for the credential, after the live check, so nobody reaches live by
   * accident (ADR-0051): a live key acts only with --live, and a browser sign-in reaches
   * live only with --live, when its sign-in and the organization allow it (ADR-0052).
   * With `testOnly`, the command's name, live is refused outright. Prints the context line.
   */
  async connect(o: { testOnly?: string } = {}): Promise<Connected> {
    const credential = await this.credential();
    if (!credential) throw NOT_SIGNED_IN();
    if (credential.kind === "sign-in") return this.#connectSignIn(credential, o);
    if (this.flags.app !== undefined) throw appNeedsSignIn("--app", credential.source);
    const { key } = credential;
    const mode = modeOf(key);
    // Checked before the live flag, so the fix never points back at --live.
    if (o.testOnly && mode === "live")
      throw usageError(
        `${o.testOnly} works on test only: it makes test users and data, and ${maskKey(key)} is a live key.`,
        "test_only",
        `PINGSPAN_API_KEY=sk_test_… pingspan ${o.testOnly}`,
      );
    if (mode === "live" && !this.flags.live)
      throw usageError(
        `${maskKey(key)} is a live key, and this ran on test.`,
        "live_needs_flag",
        "Add --live to act on live.",
      );
    if (mode === "test" && this.flags.live)
      throw usageError(
        `--live needs a live key, and ${maskKey(key)} is a test key.`,
        "not_a_live_key",
        'printf %s "$LIVE_KEY" | pingspan login --with-key',
      );
    const chat = new ChatServer({ apiKey: key, baseUrl: this.config.apiUrl });
    const env = await chat.environment.get();
    const place: Place = { mode, environmentId: env.id };
    this.out.context(place);
    return { credential, chat, place };
  }

  async #connectSignIn(
    credential: Extract<Credential, { kind: "sign-in" }>,
    o: { testOnly?: string },
  ): Promise<Connected> {
    const { signIn } = credential;
    const mode: Place["mode"] = this.flags.live ? "live" : "test";
    if (o.testOnly && mode === "live")
      throw usageError(
        `${o.testOnly} works on test only: it makes test users and data.`,
        "test_only",
        `pingspan ${o.testOnly}`,
      );
    const account = await this.account(signIn);
    const ref = this.flags.app ?? signIn.app_id;
    if (ref === null)
      throw new CliError("No app is chosen for commands on this computer.", {
        code: "no_app",
        fix: "pingspan switch",
      });
    const choice = findApp(account, ref);
    if (!choice)
      throw this.flags.app === undefined
        ? new CliError("The app commands used is gone, or you left its organization.", {
            code: "app_not_found",
            fix: "pingspan switch",
          })
        : usageError(`No app "${ref}" in your organizations.`, "app_not_found", "pingspan switch");
    if (mode === "live") {
      if (!account.session.liveAllowed)
        throw new CliError("This computer's sign-in doesn't allow live.", {
          code: "cli_live_not_allowed",
          fix: 'Sign in again and tick "Also allow live environments":  pingspan login',
        });
      if (!choice.organization.cliLive)
        throw new CliError(`${choice.organization.name} keeps the command line off live.`, {
          code: "cli_live_not_allowed",
          fix: "An owner turns on Command line on live in the dashboard, under Organization.",
        });
    }
    const environment = choice.app.environments.find((e) => e.mode === mode);
    if (!environment)
      throw new CliError(`${appLabel(choice)} has no ${mode} environment.`, {
        code: "no_environment",
      });
    const chat = new ChatServer({
      apiKey: this.#environmentTokens(signIn.token, environment.id),
      baseUrl: this.config.apiUrl,
    });
    const place: Place = { mode, environmentId: environment.id, label: appLabel(choice) };
    this.out.context(place);
    return { credential, chat, place };
  }

  /** The environment's 5-minute token, minted again shortly before it expires. */
  #environmentTokens(token: string, environmentId: string): () => Promise<string> {
    let current: { token: string; renewAt: number } | null = null;
    return async () => {
      if (current === null || Date.now() >= current.renewAt) {
        // Its errors are the API's: an ended sign-in is `unauthenticated`, which the SDK
        // passes through as it is.
        const minted = await this.signIn.environmentToken(token, environmentId);
        // At most the token's 5 minutes from now, so a clock behind the API's never keeps
        // an expired token.
        const expiresAt = Math.min(Date.parse(minted.expiresAt), Date.now() + 300_000);
        current = { token: minted.token, renewAt: expiresAt - 30_000 };
      }
      return current.token;
    };
  }

  /**
   * On live, a destructive step waits for the person to type `expected` (GitHub's
   * repository delete). --yes answers for scripts; with no prompt possible and no --yes
   * it fails rather than guess.
   */
  async confirmLive(place: Place, question: string, expected: string): Promise<void> {
    if (place.mode !== "live" || this.flags.yes) return;
    if (!this.out.interactive)
      throw usageError(
        "This changes live, and there is no prompt to confirm it.",
        "confirmation_required",
        "Add --yes to confirm.",
      );
    const answer = await text({
      message: `${question} ${this.out.dim(`(${expected})`)}`,
      validate: (v) => (v?.trim() === expected ? undefined : `Type ${expected} to confirm.`),
    });
    if (isCancel(answer)) {
      cancel("Nothing changed.");
      throw new CliError("Cancelled. Nothing changed.", {
        code: "cancelled",
        exit: EXIT.cancelled,
      });
    }
  }
}
