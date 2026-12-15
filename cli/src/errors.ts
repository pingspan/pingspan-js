import type { ChatError } from "@pingspan/sdk/server";

/** The process exit codes (clig.dev): 0 ok, 1 failed, 2 wrong usage, 130 cancelled. */
export const EXIT = { ok: 0, failed: 1, usage: 2, cancelled: 130 } as const;
type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * A failure the CLI explains itself: what happened, and the command that fixes it. `code`
 * is stable, for scripts and agents that read the JSON error.
 */
export class CliError extends Error {
  readonly code: string;
  readonly exit: ExitCode;
  readonly fix: string | null;
  readonly requestId: string | null;

  constructor(
    message: string,
    opts: { code: string; exit?: ExitCode; fix?: string; requestId?: string | null },
  ) {
    super(message);
    this.name = "CliError";
    this.code = opts.code;
    this.exit = opts.exit ?? EXIT.failed;
    this.fix = opts.fix ?? null;
    this.requestId = opts.requestId ?? null;
  }
}

/** Wrong usage: exit 2. */
export const usageError = (message: string, code: string, fix?: string): CliError =>
  new CliError(message, { code, exit: EXIT.usage, fix });

/** An API error, with the next step for the codes a person can act on. */
export const fromChatError = (e: ChatError): CliError => {
  const opts = { code: e.code, requestId: e.requestId };
  switch (e.code) {
    case "unauthenticated":
      return new CliError(
        "PingSpan refused the credential: the key is revoked or was never valid, or this computer was signed out.",
        { ...opts, fix: "pingspan login" },
      );
    case "forbidden":
      return new CliError(
        `This credential doesn't allow that: the key's scope, or your role in the organization. ${e.message}`,
        {
          ...opts,
          // Creating a key needs a full key itself, so the fix is the dashboard's.
          fix: "Use a key with a wider scope, from the dashboard under API keys, or ask an owner for a wider role.",
        },
      );
    case "network_error":
      return new CliError(`Couldn't reach PingSpan. ${e.message}`, {
        ...opts,
        fix: "pingspan doctor",
      });
    default:
      if (e.status >= 500)
        return new CliError("PingSpan failed to answer. Check status.pingspan.dev and try again.", {
          ...opts,
          fix: "pingspan doctor",
        });
      return new CliError(e.message, opts);
  }
};
