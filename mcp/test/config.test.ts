// Unit tests for the startup config rules. The e2e suite starts the real server;
// these cover every URL and key case without starting a process per case.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../dist/config.js";

const KEY = "sk_test_unit";

test("the key must be a secret test key, and is never echoed", () => {
  assert.throws(() => loadConfig({}), /PINGSPAN_API_KEY is not set/);
  assert.throws(() => loadConfig({ PINGSPAN_API_KEY: "" }), /secret test key/);
  const live = "sk_live_secret";
  assert.throws(
    () => loadConfig({ PINGSPAN_API_KEY: live }),
    (err: unknown) => err instanceof ConfigError && !err.message.includes(live),
  );
});

test("the key goes over plain http only to a local host", () => {
  const accepted = [
    "https://api.pingspan.example/v1",
    "http://localhost:8080/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.0.0.2/v1",
    "http://[::1]:8080/v1",
    "http://api:8080/v1",
  ];
  for (const url of accepted)
    assert.equal(loadConfig({ PINGSPAN_API_KEY: KEY, PINGSPAN_API_URL: url }).apiUrl, url, url);

  const refused = [
    "http://api.example.com/v1",
    "http://10.0.0.5/v1",
    "http://127.0.0.1.attacker.example/v1",
    "ftp://localhost/v1",
    "not a url",
  ];
  for (const url of refused)
    assert.throws(
      () => loadConfig({ PINGSPAN_API_KEY: KEY, PINGSPAN_API_URL: url }),
      ConfigError,
      url,
    );
});

test("the API URL defaults to the local stack", () => {
  assert.equal(loadConfig({ PINGSPAN_API_KEY: KEY }).apiUrl, "http://localhost:8080/v1");
});

test("every problem is reported at once", () => {
  assert.throws(
    () => loadConfig({ PINGSPAN_API_KEY: "sk_live_x", PINGSPAN_API_URL: "http://api.example.com" }),
    (err: unknown) =>
      err instanceof ConfigError &&
      /secret test key/.test(err.message) &&
      /https:\/\//.test(err.message),
  );
});
