import { stripVTControlCharacters, styleText } from "node:util";
import type { OpenSocket } from "./commands/listen.js";
import type { Vault } from "./credentials.js";
import type { CliError } from "./errors.js";

type Style = Parameters<typeof styleText>[0];

interface Sink {
  write(s: string): unknown;
  isTTY?: boolean;
}

/** The process's streams and environment, which tests replace, with the keychain and browser. */
export interface Streams {
  stdout: Sink;
  stderr: Sink;
  stdin: { isTTY?: boolean };
  env: NodeJS.ProcessEnv;
  /** Where secrets are kept; the system keychain unless a test passes another. */
  vault?: Vault;
  /** Opens a link in the browser; the system's way unless a test passes another. */
  openUrl?: (url: string) => Promise<boolean>;
  /** Opens `listen`'s socket; the built-in WebSocket unless a test passes another. */
  openSocket?: OpenSocket;
  /** Ends `listen`, which otherwise runs until Ctrl+C. */
  signal?: AbortSignal;
}

export interface OutputOptions {
  json: boolean;
  quiet: boolean;
  noInput: boolean;
}

/** Where a command acts: the environment's mode and id, and its app when known. */
export interface Place {
  mode: "test" | "live";
  environmentId: string;
  /** "Matchbox Labs › Matchbox", for a browser sign-in, which knows the app. */
  label?: string;
}

/**
 * Everything the CLI prints goes through here (clig.dev "Output"). People get colour,
 * symbols and next steps on a terminal; scripts and agents get one JSON document on
 * stdout when they pass --json or pipe the output, and never a prompt or a spinner.
 */
export class Output {
  readonly json: boolean;
  readonly quiet: boolean;
  /** True when the CLI may ask: a terminal on both ends, and no --no-input or --json. */
  readonly interactive: boolean;
  readonly #color: boolean;
  readonly #io: Streams;

  constructor(io: Streams, opts: OutputOptions) {
    this.#io = io;
    this.json = opts.json || !io.stdout.isTTY;
    this.quiet = opts.quiet;
    this.interactive =
      !this.json && !opts.noInput && io.stdin.isTTY === true && io.stdout.isTTY === true;
    // NO_COLOR (no-color.org) and TERM=dumb turn colour off; so does any non-terminal.
    this.#color =
      io.stdout.isTTY === true &&
      (io.env.NO_COLOR ?? "") === "" &&
      io.env.TERM !== "dumb" &&
      !this.json;
  }

  #paint(style: Style, s: string): string {
    return this.#color ? styleText(style, s, { validateStream: false }) : s;
  }

  dim = (s: string): string => this.#paint("dim", s);
  bold = (s: string): string => this.#paint("bold", s);
  green = (s: string): string => this.#paint("green", s);
  amber = (s: string): string => this.#paint("yellow", s);
  red = (s: string): string => this.#paint("red", s);
  link = (s: string): string => this.#paint(["cyan", "underline"], s);

  /** A line for people. Nothing in JSON mode. */
  line(s = ""): void {
    if (!this.json) this.#io.stdout.write(`${s}\n`);
  }

  /** A line for people that --quiet drops: context, notes and next steps. */
  note(s = ""): void {
    if (!this.quiet) this.line(s);
  }

  ok(s: string): void {
    this.line(`${this.green("✓")} ${s}`);
  }

  warn(s: string): void {
    this.line(`${this.amber("!")} ${s}`);
  }

  /** The line every command that touches an environment opens with. */
  context(p: Place): void {
    const where = this.dim(p.label ?? p.environmentId);
    this.note(
      p.mode === "live"
        ? `${this.green("●")} ${this.green(this.bold("LIVE"))}  ${where}`
        : `${this.amber("●")} ${this.dim("test")}  ${where}`,
    );
  }

  /** The commands that usually come next, as the design's "Next" block. */
  next(steps: [command: string, what: string][]): void {
    if (this.quiet || this.json || steps.length === 0) return;
    const width = Math.max(...steps.map(([c]) => c.length));
    this.line();
    this.line(this.bold("Next"));
    // A long command gets its own line, under what it does, so it copies whole.
    for (const [c, what] of steps)
      if (width > 48) this.line(`  ${this.dim(`${what}:`)}\n  ${c}`);
      else this.line(`  ${c.padEnd(width)}   ${this.dim(what)}`);
  }

  /** Rows under a dim header, each column as wide as its widest cell. */
  table(header: string[], rows: string[][]): void {
    const plain = stripVTControlCharacters;
    const widths = header.map((h, i) =>
      Math.max(h.length, ...rows.map((r) => plain(r[i] ?? "").length)),
    );
    const fmt = (cells: string[]) =>
      `  ${cells
        .map((c, i) => (i === cells.length - 1 ? c : c + " ".repeat(widths[i] - plain(c).length)))
        .join("  ")}`.trimEnd();
    this.line(this.dim(fmt(header)));
    for (const r of rows) this.line(fmt(r));
  }

  /** The command's result for scripts: one JSON document on stdout, in JSON mode only. */
  data(value: unknown): void {
    if (this.json) this.#io.stdout.write(`${JSON.stringify(value)}\n`);
  }

  /** One JSON line, for commands that stream (`events --follow`). */
  ndjson(value: unknown): void {
    this.#io.stdout.write(`${JSON.stringify(value)}\n`);
  }

  /** A progress note on stderr, so it never mixes with a result on stdout. */
  progress(s: string): void {
    if (!this.json && !this.quiet) this.#io.stderr.write(`${this.dim(s)}\n`);
  }

  /** An error: on stderr, as JSON in JSON mode. */
  error(e: CliError): void {
    if (this.json) {
      this.#io.stderr.write(
        `${JSON.stringify({
          error: {
            code: e.code,
            message: e.message,
            ...(e.fix ? { fix: e.fix } : {}),
            ...(e.requestId ? { request_id: e.requestId } : {}),
          },
        })}\n`,
      );
      return;
    }
    const lines = [`${this.red("✗")} ${e.message}`];
    if (e.fix) lines.push(`  ${this.bold(e.fix)}`);
    if (e.requestId) lines.push(this.dim(`  Request ${e.requestId}`));
    this.#io.stderr.write(`${lines.join("\n")}\n`);
  }
}

/** sk_test_…4f2a: a key with its secret part hidden. */
export const maskKey = (key: string): string => {
  const prefix = /^sk_(test|live)_/.exec(key)?.[0] ?? "";
  return `${prefix}…${key.slice(-4)}`;
};
