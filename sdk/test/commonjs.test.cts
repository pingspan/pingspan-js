// A CommonJS app loads both entry points with require(), through the package's exports.
const assert = require("node:assert/strict");
const { test } = require("node:test");

test("require() loads the CommonJS build of both entry points", () => {
  const server = require("@pingspan/sdk/server");
  const client = require("@pingspan/sdk");
  assert.equal(typeof server.ChatServer, "function");
  assert.equal(typeof server.verifyWebhook, "function");
  assert.equal(typeof client.ChatClient, "function");
  // Node 22.12+ can require() an ES module, so loading alone does not show which build
  // the require condition picks: check the resolved file of each entry point.
  assert.match(require.resolve("@pingspan/sdk/server"), /dist[\\/]cjs[\\/]server\.js$/);
  assert.match(require.resolve("@pingspan/sdk"), /dist[\\/]cjs[\\/]client\.js$/);
});
