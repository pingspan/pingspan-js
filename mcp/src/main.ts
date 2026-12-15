#!/usr/bin/env node
// Composition root (ARCH-7): reads the config, wires the SDK into the MCP server and serves
// it over stdio. Stdout carries the protocol, so diagnostics go to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ChatServer } from "@pingspan/sdk/server";
import { ConfigError, loadConfig } from "./config.js";
import { Docs } from "./docs.js";
import { createServer } from "./server.js";

try {
  const config = loadConfig(process.env);
  const chat = new ChatServer({ apiKey: config.apiKey, baseUrl: config.apiUrl });
  const docs = new Docs({ baseUrl: config.docsUrl });
  // This server runs on the agent's own machine, so files_upload may read its paths.
  await createServer(chat, docs, { localFiles: true }).connect(new StdioServerTransport());
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`pingspan-mcp: ${err.message}\n`);
  process.exitCode = 1;
}
