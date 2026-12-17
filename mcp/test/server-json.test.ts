// The MCP Registry listing (server.json) against the package it lists. The registry refuses
// a listing whose npm package does not carry its name as mcpName, and release-please moves
// both versions only through the extra-files in release-please-config.json, so a version or
// name that drifts here fails the release's mcp-registry job, after npm already has the
// package.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (file: string) =>
  JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const pkg = read("package.json") as { name: string; version: string; mcpName: string };
const server = read("server.json") as {
  name: string;
  version: string;
  description: string;
  packages: { registryType: string; identifier: string; version: string }[];
};

test("server.json lists this package under its mcpName and version", () => {
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.deepEqual(
    server.packages.filter((p) => p.registryType === "npm").map((p) => [p.identifier, p.version]),
    [[pkg.name, pkg.version]],
  );
});

test("server.json's description fits the registry's 100 characters", () => {
  assert.ok(server.description.length <= 100, `${server.description.length} characters`);
});
