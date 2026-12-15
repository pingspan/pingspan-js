#!/usr/bin/env node
// Composition root of the hosted MCP server (ARCH-7, ADR-0042): reads the config, opens
// the database pool, builds the authorization server and the HTTP app, serves it, and
// removes expired authorization records every hour. It logs JSON lines to stderr (MCP-8,
// ADR-0078).
import type { EventEmitter } from "node:events";
import pg from "pg";
import { ConfigError } from "./config.js";
import { deleteExpiredRecords } from "./http/adapter.js";
import { createApp } from "./http/app.js";
import { loadHttpConfig } from "./http/config.js";
import { createLog, exitOnUncaught } from "./http/log.js";
import { createProvider } from "./http/provider.js";
import { Tickets } from "./http/tickets.js";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
// Rows one cleanup statement removes, so no statement runs long (DB-8).
const CLEANUP_BATCH = 1000;

const log = createLog();
exitOnUncaught(log);

try {
  const config = loadHttpConfig(process.env);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.databasePoolSize });
  // An idle client that loses its connection (a database restart) is dropped from the
  // pool; without a listener the pool's error event would end the process.
  pool.on("error", (err) => log.warn({ err }, "database connection lost"));
  const provider = createProvider(config, pool);
  // The authorization server answers its own failures with a 500 and an OAuth
  // server_error, without passing them to the app's error handler: log them here.
  provider.on("server_error", (_ctx, err) => log.error({ err }, "authorization server error"));
  // An error that escapes its route's handler reaches Koa, which the provider is: without
  // a listener Koa prints it as indented plain text that carries no level. Registered
  // before createApp, which calls provider.callback(). As Koa's own default, a client's
  // refusal (exposed, or a 404) is not logged.
  const koa: EventEmitter = provider; // the provider's typings leave out Koa's own event
  koa.on("error", (err: unknown) => {
    const refused =
      typeof err === "object" &&
      err !== null &&
      (("expose" in err && err.expose === true) || ("status" in err && err.status === 404));
    if (!refused) log.error({ err }, "authorization server error");
  });
  const app = createApp(config, provider, new Tickets(config.secret), log);

  const removeExpired = async () => {
    try {
      while ((await deleteExpiredRecords(pool, CLEANUP_BATCH)) === CLEANUP_BATCH);
    } catch (err) {
      log.error({ err }, "removing expired records failed");
    }
  };
  // Once at start too, so a server restarted more often than hourly still removes them.
  void removeExpired();
  const cleanup = setInterval(removeExpired, CLEANUP_INTERVAL_MS);

  const server = app.listen(config.port, (err) => {
    if (err === undefined) {
      log.info({ port: config.port }, "listening");
      return;
    }
    // Express hands a listen error to this callback instead of throwing it: stop, so the
    // process does not run on serving nothing.
    log.fatal({ err, port: config.port }, "cannot listen");
    clearInterval(cleanup);
    void pool.end();
    process.exitCode = 1;
  });

  process.once("SIGTERM", () => {
    clearInterval(cleanup);
    server.close(() => void pool.end());
  });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  log.fatal(err.message);
  process.exitCode = 1;
}
