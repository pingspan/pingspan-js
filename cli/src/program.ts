import { ChatError } from "@pingspan/sdk/server";
import { Command, CommanderError, Help } from "commander";
import { z } from "zod";
import { doctor } from "./commands/doctor.js";
import { listEvents, replayEvent, waitCommand } from "./commands/events.js";
import { createKey, listKeys, revokeKey, rotateKey } from "./commands/keys.js";
import { listen, openWebSocket } from "./commands/listen.js";
import { login, logout, openInBrowser, switchApp } from "./commands/login.js";
import { send } from "./commands/send.js";
import { status } from "./commands/status.js";
import { trigger } from "./commands/trigger.js";
import { listWebhooks, testWebhook } from "./commands/webhooks.js";
import { loadConfig } from "./config.js";
import { keychain } from "./credentials.js";
import { CliError, EXIT, fromChatError, usageError } from "./errors.js";
import { maskKey, Output, type Streams } from "./output.js";
import { Session } from "./session.js";
import { VERSION } from "./version.js";

const GlobalFlags = z.object({
  live: z.boolean().default(false),
  json: z.boolean().default(false),
  input: z.boolean().default(true),
  yes: z.boolean().default(false),
  quiet: z.boolean().default(false),
  app: z.string().optional(),
});

/** The edit distance between two names, for "did you mean". */
const distance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row.push(
        Math.min(
          (prev[j] ?? 0) + 1,
          (row[j - 1] ?? 0) + 1,
          (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    prev = row;
  }
  return prev[b.length] ?? 0;
};

const ROOT_HELP = (out: Output) => {
  const h = out.bold;
  const lt = "<";
  return [
    `Usage: pingspan ${lt}command> [flags]`,
    "",
    h("Get started"),
    "  login                Sign in with your browser · login --with-key keeps a key",
    "  send [text]          Send a test message",
    h("Webhooks"),
    `  listen               Get webhooks on this computer, no tunnel · --forward-to ${lt}url>`,
    `  trigger ${lt}event>      Cause an event in test`,
    `  events               Events and their deliveries · events replay ${lt}id> · events wait`,
    `  webhooks             Your endpoints · webhooks test ${lt}id>`,
    h("Your environment"),
    "  status · switch      Where commands act, and changing app",
    "  keys                 List, create, rotate and revoke API keys",
    h("This computer"),
    `  logout · doctor · help ${lt}command>`,
    "",
    h("Flags"),
    "  --live               Act on live (needs live allowed at sign-in, or a live key)",
    `  --app ${lt}name>         Another app, for this command only`,
    "  --json               JSON output (automatic when piped)",
    "  --no-input           Never prompt; fail instead   -y, --yes  answer yes",
    "  -q, --quiet          Results only                 -h, --help · -v, --version",
    "",
    out.dim("Docs  https://pingspan.dev/docs/cli"),
    "",
  ].join("\n");
};

/**
 * The `pingspan` command and its subcommands, acting on `io`. The docs build reads its
 * commands, arguments and flags for the command reference, without running it.
 */
export function createProgram(io: Streams): Command {
  const program = new Command("pingspan");
  // The Output of this run, from the global flags once they are parsed.
  const output = (): Output => {
    const g = GlobalFlags.parse(program.opts());
    return new Output(io, { json: g.json, quiet: g.quiet, noInput: !g.input });
  };
  const session = (cmd: Command): Session => {
    const g = GlobalFlags.parse(cmd.optsWithGlobals());
    const out = new Output(io, { json: g.json, quiet: g.quiet, noInput: !g.input });
    return new Session(
      out,
      loadConfig(io.env),
      { live: g.live, yes: g.yes, app: g.app },
      io.vault ?? keychain(),
      io.env,
    );
  };

  program
    .description("The PingSpan command line: build and test chat in your app.")
    .version(VERSION, "-v, --version")
    .helpOption("-h, --help")
    .option("--live", "act on live (needs live allowed at sign-in, or a live key)")
    .option("--app <name>", "another app, for this command only")
    .option("--json", "JSON output (automatic when piped)")
    .option("--no-input", "never prompt; fail instead")
    .option("-y, --yes", "answer yes to confirmations")
    .option("-q, --quiet", "results only")
    .showSuggestionAfterError(false)
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.stdout.write(s),
      writeErr: (s) => io.stderr.write(s),
      outputError: () => {},
    })
    .configureHelp({
      formatHelp: (cmd, helper) =>
        cmd === program ? ROOT_HELP(output()) : Help.prototype.formatHelp.call(helper, cmd, helper),
    })
    .action(async (_opts, cmd: Command) => status(session(cmd)));

  program
    .command("login")
    .description("Sign in with your browser, or keep a secret key on this computer")
    .argument("[value]", "not taken: a key typed here would stay in shell history; use --with-key")
    .option("--with-key", "read a key from stdin: pbpaste | pingspan login --with-key")
    .option("--wait", "finish the sign-in that login --json started")
    .action(
      async (value: string | undefined, o: { withKey?: boolean; wait?: boolean }, cmd: Command) =>
        login(session(cmd), value, o, io.openUrl ?? openInBrowser),
    );
  program
    .command("logout")
    .description("Sign this computer out, and remove what it keeps")
    .action(async (_o, cmd: Command) => logout(session(cmd)));
  program
    .command("switch")
    .description("Change the app commands use")
    .argument("[app]", "the app's name or id")
    .action(async (app: string | undefined, _o, cmd: Command) => switchApp(session(cmd), app));
  program
    .command("status")
    .description("Where commands act, with which key or sign-in, and what needs attention")
    .action(async (_o, cmd: Command) => status(session(cmd)));

  const keys = program.command("keys").description("List, create, rotate and revoke API keys");
  keys
    .command("list", { isDefault: true })
    .description("Every key of the environment")
    .action(async (_o, cmd: Command) => listKeys(session(cmd)));
  keys
    .command("create")
    .description("Create a key; its secret prints once")
    .option("--name <name>", "a name to tell it apart")
    .option("--scope <scope>", "full, send_only, read_only or mcp_test", "full")
    .action(async (o: { name?: string; scope: string }, cmd: Command) =>
      createKey(session(cmd), o),
    );
  keys
    .command("rotate")
    .description("Create a replacement; the old key works until you revoke it")
    .argument("<key>", "the key's id or name")
    .action(async (ref: string, _o, cmd: Command) => rotateKey(session(cmd), ref));
  keys
    .command("revoke")
    .description("Stop a key working, within seconds")
    .argument("<key>", "the key's id or name")
    .action(async (ref: string, _o, cmd: Command) => revokeKey(session(cmd), ref));

  program
    .command("send")
    .description("Send a test message between the test users alice and bob")
    .argument("[text]", "the message", undefined)
    .option("--from <user>", "alice or bob", "alice")
    .action(async (text: string | undefined, o: { from: string }, cmd: Command) =>
      send(session(cmd), text, o),
    );

  program
    .command("trigger")
    .description("Cause a webhook event in test, with a real action")
    .argument("[event]", "the event type, such as message.created")
    .action(async (event: string | undefined, _o, cmd: Command) => trigger(session(cmd), event));

  program
    .command("listen")
    .description("Get your environment's webhook events on this computer, with no tunnel")
    .option("--forward-to <url>", "your app's webhook address, such as localhost:3000/api/pingspan")
    .option("--events <types>", "only these event types, separated by commas")
    .action(async (o: { forwardTo?: string; events?: string }, cmd: Command) =>
      listen(session(cmd), o, { open: io.openSocket ?? openWebSocket, signal: io.signal }),
    );

  const events = program.command("events").description("Webhook events and their deliveries");
  events
    .command("list", { isDefault: true })
    .description("Events sent to your endpoints, newest first")
    .option("--limit <n>", "how many, 1 to 100", "20")
    .option("--before <id>", "only events older than this one")
    .option("--follow", "keep printing events as they arrive")
    .action(async (o: { limit?: string; before?: string; follow?: boolean }, cmd: Command) =>
      listEvents(session(cmd), o),
    );
  events
    .command("replay")
    .description("Deliver an event again to its endpoints")
    .argument("<id>", "the event's id, evt_…")
    .action(async (id: string, _o, cmd: Command) => replayEvent(session(cmd), id));
  events
    .command("wait")
    .description("Wait for an event, for scripts and agents to check an integration")
    .option("--type <type>", "the event type, such as message.created")
    .option(
      "--match <path=value>",
      "a value in the event's data, such as message.id=msg_…; repeat for more",
      (v: string, prev: string[]) => [...prev, v],
      [] as string[],
    )
    .option("--since <when>", "how far back to look: 2m, or an ISO time", "1m")
    .option("--timeout <duration>", "how long to wait", "30s")
    .option("--delivered", "also wait until every endpoint took it")
    .action(
      async (
        o: { type?: string; match: string[]; since: string; timeout: string; delivered?: boolean },
        cmd: Command,
      ) => waitCommand(session(cmd), o),
    );

  const webhooks = program.command("webhooks").description("Your webhook endpoints");
  webhooks
    .command("list", { isDefault: true })
    .description("Endpoints and their state")
    .action(async (_o, cmd: Command) => listWebhooks(session(cmd)));
  webhooks
    .command("test")
    .description("Send a signed sample event to an endpoint and show its answer")
    .argument("<id>", "the endpoint's id, whe_…")
    .option("--event <type>", "the sample's event type", "message.created")
    .action(async (id: string, o: { event: string }, cmd: Command) =>
      testWebhook(session(cmd), id, o),
    );

  program
    .command("doctor")
    .description("Check this computer, the key and PingSpan; paste it into a support ticket")
    .action(async (_o, cmd: Command) => doctor(session(cmd)));

  return program;
}

/** Runs the CLI on `argv` and resolves with the exit code. */
export async function run(argv: string[], io: Streams): Promise<number> {
  const program = createProgram(io);
  // The Output for an error, from the global flags once they are parsed.
  const output = (): Output => {
    const g = GlobalFlags.parse(program.opts());
    return new Output(io, { json: g.json, quiet: g.quiet, noInput: !g.input });
  };
  try {
    await program.parseAsync(argv);
    return EXIT.ok;
  } catch (e) {
    if (e instanceof CommanderError && e.exitCode === 0) return EXIT.ok;
    const err = toCliError(e, program);
    let out: Output;
    try {
      out = output();
    } catch {
      out = new Output(io, { json: false, quiet: false, noInput: true });
    }
    out.error(err);
    return err.exit;
  }
}

/** A message with every secret key in it masked: commander repeats what was typed (CLI-5). */
const redactKeys = (s: string): string => s.replace(/sk_(test|live)_[A-Za-z0-9]+/g, maskKey);

function toCliError(e: unknown, program: Command): CliError {
  if (e instanceof CliError) return e;
  if (e instanceof ChatError) return fromChatError(e);
  if (e instanceof CommanderError) {
    // A word where a command goes: under `pingspan` it is an excess argument of the
    // status action; under a group such as `pingspan keys`, an unknown command.
    const unknown = /unknown command '([^']+)'|Expected 0 arguments but got \d+: ([^,.\s]+)/.exec(
      e.message,
    );
    if (unknown && e.code !== "commander.missingArgument") {
      const name = redactKeys(unknown[1] ?? unknown[2] ?? "");
      const candidates = program.commands.flatMap((g) => [
        g.name(),
        ...g.commands.map((c) => `${g.name()} ${c.name()}`),
      ]);
      const best = candidates
        .map((c) => ({ c, d: distance(name, c.split(" ").at(-1) ?? c) }))
        .sort((a, b) => a.d - b.d)[0];
      return usageError(
        best && best.d <= 2
          ? `No command "${name}". Did you mean ${best.c}?`
          : `No command "${name}".`,
        "unknown_command",
        "pingspan help",
      );
    }
    return usageError(
      redactKeys(e.message.replace(/^error: /, "")),
      "invalid_usage",
      "pingspan help",
    );
  }
  return new CliError(e instanceof Error ? e.message : String(e), { code: "internal_error" });
}
