// The hosted server's log (ADR-0078): one JSON object per line on stderr, as pino writes it,
// with the level as its name ("level":"error"), which the hosts' log collector reads as the
// line's severity (deploy/host/logs.yaml). Stdout stays free, as for every MCP entry point
// (MCP-8).
import { pino } from "pino";

export type Log = pino.Logger;

/** A logger that writes JSON lines to `fd`, synchronously, so a line written just before
 * the process exits is not lost. */
export function createLog(fd = 2): Log {
  return pino(
    {
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      // An error's type, message, code and stack only: pino's own serializer copies every
      // field an error carries, and a database error's detail can quote a stored value, such as
      // the id of an authorization record, which is the token itself.
      serializers: { err: errorFields },
    },
    pino.destination({ dest: fd, sync: true }),
  );
}

/** Logs an exception nothing caught, or a promise rejection nothing handled (which Node
 * turns into one), at fatal, and ends the process with status 1, as Node itself would have
 * after printing it as plain text that the collector reads at a lower severity. */
export function exitOnUncaught(log: Log): void {
  process.on("uncaughtException", (err, origin) => {
    log.fatal({ err, origin }, "uncaught exception, exiting");
    process.exit(1);
  });
}

interface ErrorFields {
  type: string;
  message: string;
  code?: string;
  stack?: string;
  cause?: ErrorFields;
  errors?: ErrorFields[];
}

/** An error's type, message, string code (such as ECONNREFUSED) and stack, and its
 * cause's, a few levels deep: a fetch that fails says why only in its cause. An
 * AggregateError's errors the same way: a connection that fails on every address says
 * which in them, with an empty message of its own. */
function errorFields(err: unknown, depth = 0): ErrorFields {
  if (!(err instanceof Error)) return { type: typeof err, message: describe(err) };
  const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
  const fields: ErrorFields = { type: err.name, message: err.message, code, stack: err.stack };
  if (depth >= 3) return fields;
  if (err.cause !== undefined) fields.cause = errorFields(err.cause, depth + 1);
  if (err instanceof AggregateError && Array.isArray(err.errors))
    fields.errors = err.errors.slice(0, 5).map((e: unknown) => errorFields(e, depth + 1));
  return fields;
}

/** A thrown value that is not an Error, as text. An object becomes only its tag: String()
 * throws for one without a prototype, which would fail the log line itself. */
function describe(value: unknown): string {
  if (typeof value === "object" && value !== null) return Object.prototype.toString.call(value);
  return String(value);
}
