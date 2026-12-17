// Unit tests for the hosted server's log: the line format the hosts' log
// collector reads a severity from (deploy/host/logs.yaml), what an error may put in a line,
// and how an uncaught exception ends the process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLog } from "../dist/http/log.js";

function lines(write: (log: ReturnType<typeof createLog>) => void): Record<string, unknown>[] {
  const dir = mkdtempSync(join(tmpdir(), "mcp-log-"));
  try {
    const file = join(dir, "log");
    const fd = openSync(file, "w");
    write(createLog(fd));
    closeSync(fd);
    return readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("each log is one JSON line naming its level", () => {
  const [info, error, fatal] = lines((log) => {
    log.info({ port: 3001 }, "listening");
    log.error("request failed");
    log.fatal("cannot listen");
  });
  assert.equal(info?.level, "info");
  assert.equal(info?.msg, "listening");
  assert.equal(info?.port, 3001);
  assert.match(String(info?.time), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(error?.level, "error");
  assert.equal(fatal?.level, "fatal");
});

test("an error's own fields stay out of the line", () => {
  const err = Object.assign(new Error("duplicate key"), {
    detail: "Key (id)=(secret-token) already exists.",
  });
  const [line] = lines((log) => log.error({ err }, "request failed"));
  const logged = line?.err as Record<string, unknown>;
  assert.equal(logged.type, "Error");
  assert.equal(logged.message, "duplicate key");
  assert.match(String(logged.stack), /duplicate key/);
  assert.ok(!JSON.stringify(line).includes("secret-token"));
});

test("an error's code and cause are kept, as the same fields", () => {
  const cause = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED", port: 5432 });
  const [line] = lines((log) => log.error({ err: new TypeError("fetch failed", { cause }) }, "x"));
  const logged = line?.err as Record<string, Record<string, unknown>>;
  assert.equal(logged.type, "TypeError");
  assert.equal(logged.cause?.message, "connect refused");
  assert.equal(logged.cause?.code, "ECONNREFUSED");
  assert.equal(logged.cause?.port, undefined);
});

test("an AggregateError's errors are kept, as the same fields", () => {
  const refused = (address: string) =>
    Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
  const err = Object.assign(
    new AggregateError([refused("::1:5432"), refused("127.0.0.1:5432")], ""),
    {
      code: "ECONNREFUSED",
    },
  );
  const [line] = lines((log) => log.error({ err }, "x"));
  const logged = line?.err as { code?: string; errors?: { message: string; code?: string }[] };
  assert.equal(logged.code, "ECONNREFUSED");
  assert.deepEqual(
    logged.errors?.map((e) => e.message),
    ["connect ECONNREFUSED ::1:5432", "connect ECONNREFUSED 127.0.0.1:5432"],
  );
});

test("a thrown object without a prototype is logged, not a failure of the log", () => {
  const [line] = lines((log) => log.error({ err: Object.create(null) }, "x"));
  const logged = line?.err as Record<string, unknown>;
  assert.equal(logged.type, "object");
  assert.equal(logged.message, "[object Object]");
});

test("an uncaught exception is logged at fatal and ends the process", () => {
  const log = fileURLToPath(new URL("../dist/http/log.js", import.meta.url));
  const run = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { createLog, exitOnUncaught } = await import(${JSON.stringify(log)});
       exitOnUncaught(createLog());
       Promise.reject(new Error("kaboom"));`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  const [line, ...rest] = run.stderr.trimEnd().split("\n");
  assert.deepEqual(rest, []);
  const parsed = JSON.parse(line ?? "");
  assert.equal(parsed.level, "fatal");
  assert.equal(parsed.err.message, "kaboom");
  assert.equal(parsed.origin, "unhandledRejection");
});
