// The command line's sign-in (ADR-0052): a device code the person allows on the dashboard,
// then a session token that buys 5-minute environment tokens. Only the PingSpan CLI uses
// it; it lives in @pingspan/sdk/server so the CLI calls no endpoint by hand (CLI-2).
import type { components } from "./gen/openapi.js";
import { type HttpOptions, request } from "./http.js";

type S = components["schemas"];

export type CliPlatform = S["CliPlatform"];

/** A sign-in waiting for the person: what to show them, and what to poll with. */
export interface CliSignInStart {
  /** The secret to poll `createSession` with; never shown. */
  deviceCode: string;
  /** The code to show, such as WDJB-MJHT. */
  userCode: string;
  /** The dashboard page where the person types the code. */
  verificationUri: string;
  /** The same page with the code filled in. */
  verificationUriComplete: string;
  /** Seconds until the sign-in expires. */
  expiresIn: number;
  /** Seconds to wait between polls. */
  interval: number;
}

/** A computer's command line session, as the dashboard lists it. */
export interface CliSession {
  id: string;
  computerName: string;
  platform: CliPlatform;
  liveAllowed: boolean;
  createdAt: string;
  /** When it last got an environment token, to the minute; null before its first. */
  usedAt: string | null;
  expiresAt: string;
}

/** An organization the signed-in person belongs to, with its apps and environments. */
export interface CliOrganization {
  id: string;
  name: string;
  role: S["OrganizationRole"];
  state: "active" | "deleting";
  /** Whether the organization lets the command line reach its live environments. */
  cliLive: boolean;
  apps: {
    id: string;
    name: string;
    environments: {
      id: string;
      mode: "test" | "live";
      state: S["OrganizationEnvironment"]["state"];
    }[];
  }[];
}

/** Who the command line acts as, where, and its session. */
export interface CliAccount {
  email: string;
  organizations: CliOrganization[];
  session: CliSession;
}

/** A token for one environment: send it as the credential of a `ChatServer`. */
export interface CliEnvironmentToken {
  token: string;
  expiresAt: string;
}

export interface CommandLineSignInOptions {
  /** Defaults to PINGSPAN_API_URL or http://localhost:8080/v1 */
  baseUrl?: string;
  maxRetries?: number;
  timeoutMs?: number;
}

const toSession = (s: S["CliSession"]): CliSession => ({
  id: s.id,
  computerName: s.computer_name,
  platform: s.platform,
  liveAllowed: s.live_allowed,
  createdAt: s.created_at,
  usedAt: s.used_at ?? null,
  expiresAt: s.expires_at,
});

/**
 * The command line's sign-in and session (RFC 8628's device authorization grant, in the
 * API's JSON). `start` and `createSession` take no credential; the rest take the session
 * token `createSession` answered (cs_...). Errors are `ChatError`s with the API's codes:
 * while polling, `authorization_pending`, `slow_down`, `access_denied` and
 * `expired_token`.
 */
export class CommandLineSignIn {
  readonly #opts: CommandLineSignInOptions;

  constructor(opts: CommandLineSignInOptions = {}) {
    this.#opts = opts;
  }

  #http(token?: string): HttpOptions {
    return {
      baseUrl: this.#opts.baseUrl ?? process.env.PINGSPAN_API_URL ?? "http://localhost:8080/v1",
      credential: token === undefined ? undefined : async () => token,
      maxRetries: this.#opts.maxRetries,
      timeoutMs: this.#opts.timeoutMs,
    };
  }

  /** Starts a sign-in for this computer, named as the person will see it. */
  async start(computer: { name: string; platform: CliPlatform }): Promise<CliSignInStart> {
    const body: S["StartCliSignInRequest"] = {
      computer_name: computer.name,
      platform: computer.platform,
    };
    // Each start is a new sign-in: a lost answer is not repeated.
    const { data } = await request<S["CliSignInStart"]>(
      this.#http(),
      "POST",
      "/cli/sign_ins",
      body,
      { retry: "answered", ifLost: "Start the sign-in again." },
    );
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      verificationUriComplete: data.verification_uri_complete,
      expiresIn: data.expires_in,
      interval: data.interval,
    };
  }

  /**
   * One poll: the session's token once the person allowed the sign-in. Before that it
   * fails with `authorization_pending`, or `slow_down` when polled within the interval.
   * The first poll after Allow uses the sign-in up, so a lost answer is not repeated.
   */
  async createSession(
    deviceCode: string,
  ): Promise<{ token: string; expiresAt: string; liveAllowed: boolean }> {
    const body: S["CreateCliSessionRequest"] = { device_code: deviceCode };
    const { data } = await request<S["CliSessionToken"]>(
      this.#http(),
      "POST",
      "/cli/sessions",
      body,
      { retry: "answered", ifLost: "Sign in again." },
    );
    return { token: data.token, expiresAt: data.expires_at, liveAllowed: data.live_allowed };
  }

  /** The signed-in person, their organizations and the session. */
  async account(token: string): Promise<CliAccount> {
    const { data } = await request<S["CliAccount"]>(this.#http(token), "GET", "/cli/account");
    return {
      email: data.person.email,
      organizations: data.organizations.map((o) => ({
        id: o.id,
        name: o.name,
        role: o.role,
        state: o.state,
        cliLive: o.cli_live,
        apps: o.apps.map((a) => ({
          id: a.id,
          name: a.name,
          environments: a.environments.map((e) => ({ id: e.id, mode: e.mode, state: e.state })),
        })),
      })),
      session: toSession(data.session),
    };
  }

  /**
   * A 5-minute token for one environment (ct_...), which a live environment gets only when
   * the session and the organization allow live (403 `cli_live_not_allowed`).
   */
  async environmentToken(token: string, environmentId: string): Promise<CliEnvironmentToken> {
    const body: S["CreateEnvironmentTokenRequest"] = { environment_id: environmentId };
    const { data } = await request<S["Token"]>(
      this.#http(token),
      "POST",
      "/cli/environment_tokens",
      body,
    );
    return { token: data.token, expiresAt: data.expires_at };
  }

  /** Signs this computer out; its token stops working at once. */
  async signOut(token: string): Promise<void> {
    await request<null>(this.#http(token), "DELETE", "/cli/session");
  }
}
