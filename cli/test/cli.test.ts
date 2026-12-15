// The commands end to end against a stand-in API (test/fake-api.ts): what people see on a
// terminal, what scripts and agents get as JSON, and the exit codes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { verifyWebhook } from "@pingspan/sdk/server";
import type { ListenerSocket, OpenSocket } from "../dist/commands/listen.js";
import { run } from "../dist/program.js";
import type { Vault } from "../src/credentials.ts";
import { FakeApi } from "./fake-api.ts";

const api = new FakeApi();
before(() => api.start());
after(() => api.stop());
beforeEach(() => {
  api.mode = "test";
  api.events = [];
  api.calls = [];
  api.testAnswer = { ok: true, status: 200, error: null };
  api.signIn = { answer: "allow", afterPolls: 1, live: false, polls: 0 };
  api.cliLive = true;
  api.signedOut.clear();
  api.listenerTickets = 0;
});

/** The keychain, in memory. */
class MemoryVault implements Vault {
  readonly name = "the test keychain";
  readonly items = new Map<string, string>();
  async get(account: string) {
    return this.items.get(account) ?? null;
  }
  async set(account: string, value: string) {
    this.items.set(account, value);
  }
  async delete(account: string) {
    return this.items.delete(account);
  }
}

class Sink {
  text = "";
  readonly isTTY: boolean;
  constructor(isTTY: boolean) {
    this.isTTY = isTTY;
  }
  write(s: string) {
    this.text += s;
    return true;
  }
}

/** Runs the CLI in-process, on a terminal unless `tty` is false. */
async function cli(
  args: string[],
  opts: {
    tty?: boolean;
    /** The PINGSPAN_API_KEY; null leaves it unset, for the saved credential. */
    key?: string | null;
    env?: NodeJS.ProcessEnv;
    vault?: Vault;
    opened?: string[];
    openSocket?: OpenSocket;
    signal?: AbortSignal;
    /** Stdout, for a test that reads it while the command runs. */
    stdout?: Sink;
  } = {},
) {
  const tty = opts.tty ?? true;
  const stdout = opts.stdout ?? new Sink(tty);
  const stderr = new Sink(tty);
  const code = await run(["node", "pingspan", ...args], {
    stdout,
    stderr,
    // A terminal on stdout and not on stdin: the CLI shows colour-free human output and
    // never prompts, so a test can't hang on one.
    stdin: { isTTY: false },
    env: {
      NO_COLOR: "1",
      PINGSPAN_API_URL: api.url,
      ...(opts.key === null ? {} : { PINGSPAN_API_KEY: opts.key ?? `sk_${api.mode}_abcd4f2a` }),
      ...opts.env,
    },
    vault: opts.vault ?? new MemoryVault(),
    openUrl: async (url) => {
      opts.opened?.push(url);
      return true;
    },
    openSocket: opts.openSocket,
    signal: opts.signal,
  });
  return { code, out: stdout.text, err: stderr.text };
}

test("bare pingspan shows where commands act and the common commands", async () => {
  const r = await cli([]);
  assert.equal(r.code, 0);
  assert.match(r.out, /^PingSpan CLI \d+\.\d+\.\d+\n● test {2}0193b6a0/);
  assert.match(r.out, /Key {10}sk_test_…4f2a full from PINGSPAN_API_KEY/);
  assert.match(r.out, /Webhooks {5}1 endpoint\n/);
  assert.match(r.out, /Common commands\n {2}send/);
});

test("piped output is one JSON document, with no context line", async () => {
  const r = await cli(["keys"], { tty: false });
  assert.equal(r.code, 0);
  const body = JSON.parse(r.out);
  assert.equal(body.data[0].id, "key_backend");
  assert.equal(body.data[0].mode, "test");
  assert.equal(r.out.trim().split("\n").length, 1);
});

test("a live key acts only with --live, and --live needs a live key", async () => {
  api.mode = "live";
  const refused = await cli(["keys"]);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /sk_live_…4f2a is a live key, and this ran on test\.\n {2}Add --live/);
  assert.ok(!api.calls.includes("GET /api_keys"));
  const allowed = await cli(["keys", "--live"]);
  assert.equal(allowed.code, 0);
  assert.match(allowed.out, /^● LIVE/);
  api.mode = "test";
  const testKey = await cli(["keys", "--live"]);
  assert.equal(testKey.code, 2);
  assert.match(testKey.err, /--live needs a live key/);
});

test("rotating a live key with no prompt needs --yes", async () => {
  api.mode = "live";
  const r = await cli(["keys", "rotate", "backend", "--live", "--json"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.err).error.code, "confirmation_required");
  assert.ok(!api.calls.some((c) => c.endsWith("/rotate")));
  const yes = await cli(["keys", "rotate", "backend", "--live", "--yes", "--json"]);
  assert.equal(yes.code, 0);
  const body = JSON.parse(yes.out);
  assert.equal(body.replaces, "key_backend");
  assert.match(body.secret, /^sk_live_/);
});

test("keys create prints the secret once, with what to do next", async () => {
  const r = await cli(["keys", "create", "--name", "Staging server", "--scope", "send_only"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /✓ Created Staging server send_only · key_/);
  assert.match(r.out, /sk_test_newsecretQ8ws/);
  assert.match(r.out, /! Shown only now\./);
  const bad = await cli(["keys", "create", "--scope", "admin"]);
  assert.equal(bad.code, 2);
});

test("send makes alice and bob once, then reuses them", async () => {
  api.users.clear();
  const first = await cli(["send", "Hello from the terminal"]);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /✓ Created test users alice and bob/);
  assert.match(first.out, /✓ alice sent "Hello from the terminal" {2}msg_\w+ · \d+ ms/);
  assert.match(first.out, /message\.created → 1 endpoint/);
  assert.match(first.out, /pingspan events wait --type message\.created --match message\.id=msg_/);
  const again = await cli(["send", "Again", "--from", "bob", "--json"], { tty: false });
  const body = JSON.parse(again.out);
  assert.equal(body.users_created, false);
  assert.equal(body.from, "pingspan-cli-bob");
  assert.equal(api.users.size, 2);
});

test("send works with a send_only key, which can't read users or endpoints", async () => {
  api.users.clear();
  const r = await cli(["send", "hi"], { key: "sk_test_sendonly" });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /✓ alice sent "hi"/);
  const doctor = await cli(["doctor", "--json"], { tty: false, key: "sk_test_sendonly" });
  assert.equal(doctor.code, 0, doctor.err);
  assert.ok(!JSON.parse(doctor.out).checks.some((c: { status: string }) => c.status === "fail"));
});

test("send and trigger refuse live", async () => {
  api.mode = "live";
  const r = await cli(["send", "hi", "--live"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /send works on test only/);
  const noFlag = await cli(["send", "hi"]);
  assert.equal(noFlag.code, 2);
  assert.match(noFlag.err, /send works on test only/);
  const t = await cli(["trigger", "message.created", "--live"]);
  assert.equal(t.code, 2);
});

test("trigger does the action and shows the event it caused", async () => {
  const r = await cli(["trigger", "conversation.updated"]);
  assert.equal(r.code, 0, r.err);
  assert.match(
    r.out,
    /Doing: alice and bob's conversation gets new metadata\n✓ conversation\.updated {2}evt_/,
  );
  assert.ok(api.calls.some((c) => c.startsWith("PATCH /conversations/")));
  const unknown = await cli(["trigger", "push.failed"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /can't cause "push\.failed"/);
  const none = await cli(["trigger"], { tty: false });
  assert.equal(none.code, 2);
  assert.equal(JSON.parse(none.err).error.code, "missing_argument");
});

test("every trigger causes its event", async () => {
  const { TRIGGERS } = await import("../dist/commands/trigger.js");
  for (const t of TRIGGERS) {
    const r = await cli(["trigger", t.type, "--json"], { tty: false });
    assert.equal(r.code, 0, `${t.type}: ${r.err}`);
    assert.equal(JSON.parse(r.out).event?.type, t.type);
  }
});

test("events wait finds the event an agent's action caused, by a value in its data", async () => {
  const sent = JSON.parse((await cli(["send", "check", "--json"], { tty: false })).out);
  const r = await cli(
    [
      "events",
      "wait",
      "--type",
      "message.created",
      "--match",
      `message.id=${sent.message.id}`,
      "--delivered",
      "--json",
    ],
    { tty: false },
  );
  assert.equal(r.code, 0, r.err);
  const e = JSON.parse(r.out);
  assert.equal(e.type, "message.created");
  assert.equal(e.data.message.id, sent.message.id);
  assert.equal(e.deliveries[0].state, "delivered");
});

test("events wait fails at its timeout, and when a delivery failed", async () => {
  const late = await cli(
    ["events", "wait", "--type", "report.created", "--timeout", "1s", "--json"],
    { tty: false },
  );
  assert.equal(late.code, 1);
  assert.equal(JSON.parse(late.err).error.code, "timeout");
  api.emit("message.deleted", { message: { id: "msg_x" } });
  const d = api.events[0]?.deliveries[0];
  assert.ok(d);
  Object.assign(d, { state: "failed", last_status: 500 });
  const failed = await cli(["events", "wait", "--type", "message.deleted", "--json"], {
    tty: false,
  });
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.err).error.code, "delivery_failed");
  // One endpoint failed it while another's is still pending: a failure, not a timeout.
  api.events[0]?.deliveries.push({ ...d, endpoint_id: "whe_other", state: "pending" });
  const mixed = await cli(
    ["events", "wait", "--type", "message.deleted", "--delivered", "--json"],
    { tty: false },
  );
  assert.equal(mixed.code, 1);
  assert.equal(JSON.parse(mixed.err).error.code, "delivery_failed");
});

test("events lists deliveries, worst first", async () => {
  api.emit("message.created", { message: { id: "msg_a" } });
  api.emit("reaction.added", { message: { id: "msg_a" } });
  const d = api.events[0]?.deliveries[0];
  assert.ok(d);
  Object.assign(d, { state: "failed", last_status: 500 });
  const r = await cli(["events"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /TIME +EVENT +ID +DELIVERY/);
  assert.match(r.out, /reaction\.added +evt_\S+ +failed · 500 from api\.example\.com\/hooks/);
  assert.match(r.out, /message\.created +evt_\S+ +delivered/);
});

test("webhooks test reports the endpoint's answer, and fails when it failed", async () => {
  const ok = await cli(["webhooks", "test", "whe_main"]);
  assert.equal(ok.code, 0);
  assert.match(
    ok.out,
    /Sent a signed sample message\.created to https:\/\/api\.example\.com\/hooks/,
  );
  assert.match(ok.out, /✓ It answered 200 in 38 ms/);
  api.testAnswer = { ok: false, status: 500, error: null };
  const bad = await cli(["webhooks", "test", "whe_main", "--event", "report.created"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /✗ It answered 500 in 38 ms\. Fix it, then run this again\./);
});

test("an unknown command suggests the closest one, and exits 2", async () => {
  const r = await cli(["evnets"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /No command "evnets"\. Did you mean events\?/);
});

test("a key refused by PingSpan says how to fix it", async () => {
  const r = await cli(["keys"], { key: "sk_test_revoked1" });
  assert.equal(r.code, 1);
  assert.match(r.err, /PingSpan refused the credential.*\n {2}pingspan login/);
  const bad = await cli(["status"], { env: { PINGSPAN_API_KEY: "not-a-key" } });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /PINGSPAN_API_KEY is not a secret key/);
});

test("a key typed where a flag or command goes is never echoed", async () => {
  const r = await cli(["login", "--with-key=sk_test_secret99"]);
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.err, /sk_test_secret99/);
  const bare = await cli(["sk_test_secret99"]);
  assert.equal(bare.code, 2);
  assert.doesNotMatch(bare.err, /sk_test_secret99/);
});

test("the binary never takes a key as an argument", async () => {
  const exec = promisify(execFile);
  const r = await exec(
    process.execPath,
    ["dist/main.js", "login", "--with-key", "sk_test_secret"],
    {
      env: { ...process.env, PINGSPAN_API_URL: api.url },
    },
  ).then(
    () => ({ code: 0, stderr: "" }),
    (e: { code: number; stderr: string }) => e,
  );
  assert.equal(r.code, 2);
  assert.match(r.stderr, /can't be passed as a flag value/);
  assert.doesNotMatch(r.stderr, /sk_test_secret/);
});

/** Signs a fresh test keychain in through the browser, as `pingspan login` does. */
async function signedIn(live = false) {
  api.signIn.live = live;
  const vault = new MemoryVault();
  const r = await cli(["login"], { key: null, vault, env: { DISPLAY: ":0" } });
  assert.equal(r.code, 0, r.err);
  return vault;
}

test("login opens the browser on the code, waits for Allow, and keeps the sign-in", async () => {
  const vault = new MemoryVault();
  const opened: string[] = [];
  const r = await cli(["login"], { key: null, vault, opened, env: { DISPLAY: ":0" } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(opened, ["https://app.pingspan.test/cli?code=WDJB-MJHT"]);
  assert.match(r.out, /Your one-time code: {2}WDJB-MJHT/);
  assert.match(r.out, /Signed in as otavio@matchbox\.app on otavio-mbp/);
  assert.match(r.out, /Using Matchbox Labs › Matchbox · test/);
  assert.equal(api.signIn.polls, 2);
  assert.ok(vault.items.has("sign-in"));
  assert.ok(!vault.items.has("waiting-sign-in"));
  assert.ok(![...vault.items.values()].some((v) => v.includes("device_fake")));
});

test("with no display, login prints where to enter the code instead", async () => {
  const opened: string[] = [];
  const r = await cli(["login"], {
    key: null,
    opened,
    env: { DISPLAY: "", SSH_TTY: "/dev/pts/0" },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(opened, []);
  assert.match(
    r.out,
    /1\. Go to {10}https:\/\/app\.pingspan\.test\/cli\n {2}2\. Enter the code WDJB-MJHT/,
  );
});

test("login --json starts the sign-in at once, and login --wait finishes it", async () => {
  const vault = new MemoryVault();
  api.signIn.afterPolls = 0;
  const started = await cli(["login"], { key: null, vault, tty: false });
  assert.equal(started.code, 0, started.err);
  const body = JSON.parse(started.out);
  assert.equal(body.user_code, "WDJB-MJHT");
  assert.equal(body.next_step, "pingspan login --wait --json");
  assert.equal(api.signIn.polls, 0);
  const finished = await cli(["login", "--wait"], { key: null, vault, tty: false });
  assert.equal(finished.code, 0, finished.err);
  const done = JSON.parse(finished.out);
  assert.equal(done.signed_in, true);
  assert.equal(done.app.name, "Matchbox");
  assert.ok(!vault.items.has("waiting-sign-in"));
  const again = await cli(["login", "--wait"], { key: null, vault, tty: false });
  assert.equal(again.code, 2);
  assert.equal(JSON.parse(again.err).error.code, "nothing_waiting");
});

test("a sign-in refused in the browser keeps nothing", async () => {
  const vault = new MemoryVault();
  api.signIn.answer = "deny";
  const r = await cli(["login"], { key: null, vault, env: { DISPLAY: ":0" } });
  assert.equal(r.code, 1);
  assert.match(r.err, /The sign-in was refused in the browser\. Nothing was signed in\./);
  assert.equal(vault.items.size, 0);
});

test("a signed-in computer acts on the chosen app's test environment, with short tokens", async () => {
  const vault = await signedIn();
  api.calls = [];
  const r = await cli(["keys"], { key: null, vault });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^● test {2}Matchbox Labs › Matchbox/);
  assert.ok(api.calls.includes("POST /cli/environment_tokens"));
  const status = await cli(["status"], { key: null, vault });
  assert.match(
    status.out,
    /Account {6}otavio@matchbox\.app\n {2}Signed in {4}otavio-mbp until .+ · test only/,
  );
});

test("switch changes the app, and --app changes it for one command", async () => {
  const vault = await signedIn();
  const once = await cli(["keys", "--app", "pager"], { key: null, vault });
  assert.equal(once.code, 0, once.err);
  assert.match(once.out, /^● test {2}Side project › Pager/);
  const still = await cli(["keys"], { key: null, vault });
  assert.match(still.out, /^● test {2}Matchbox Labs › Matchbox/);
  const switched = await cli(["switch", "Pager"], { key: null, vault });
  assert.equal(switched.code, 0, switched.err);
  assert.match(switched.out, /Now using Side project › Pager · test/);
  const after = await cli(["keys"], { key: null, vault });
  assert.match(after.out, /^● test {2}Side project › Pager/);
  const unknown = await cli(["switch", "Nope"], { key: null, vault });
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /No app "Nope"/);
});

test("--live needs live allowed at sign-in and by the organization", async () => {
  const testOnly = await signedIn(false);
  const refused = await cli(["keys", "--live"], { key: null, vault: testOnly });
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /live/i);
  const vault = await signedIn(true);
  const allowed = await cli(["keys", "--live"], { key: null, vault });
  assert.equal(allowed.code, 0, allowed.err);
  assert.match(allowed.out, /^● LIVE {2}Matchbox Labs › Matchbox/);
  api.cliLive = false;
  const off = await cli(["keys", "--live"], { key: null, vault });
  assert.notEqual(off.code, 0);
  assert.match(off.err, /live/i);
});

test("logout ends the sign-in on PingSpan too, and keeps nothing", async () => {
  const vault = await signedIn();
  const token = JSON.parse(vault.items.get("sign-in") ?? "{}").token;
  const r = await cli(["logout"], { key: null, vault });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Signed out otavio@matchbox\.app on this computer\./);
  assert.ok(api.signedOut.has(token));
  assert.equal(vault.items.size, 0);
});

test("a new sign-in ends the one it replaces", async () => {
  const vault = await signedIn();
  const first = JSON.parse(vault.items.get("sign-in") ?? "{}").token;
  const r = await cli(["login"], { key: null, vault, env: { DISPLAY: ":0" } });
  assert.equal(r.code, 0, r.err);
  assert.ok(api.signedOut.has(first));
});

test("a sign-in is never sent to another API", async () => {
  const vault = await signedIn();
  api.calls = [];
  const r = await cli(["keys"], {
    key: null,
    vault,
    env: { PINGSPAN_API_URL: "https://elsewhere.test/v1" },
  });
  assert.notEqual(r.code, 0);
  assert.equal(api.calls.length, 0);
});

/** A listener socket the test drives as Chat Core would. */
class FakeSocket implements ListenerSocket {
  readonly url: string;
  readonly protocols: string[];
  closedWith: number | null = null;
  readonly #on = new Map<string, ((e: never) => void)[]>();
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }
  addEventListener(type: string, fn: (e: never) => void) {
    this.#on.set(type, [...(this.#on.get(type) ?? []), fn]);
  }
  #emit(type: string, e: unknown) {
    for (const fn of this.#on.get(type) ?? []) (fn as (e: unknown) => void)(e);
  }
  send(frame: unknown) {
    this.#emit("message", { data: JSON.stringify(frame) });
  }
  ready(expiresIn = 900) {
    this.send({ type: "ready", expires_in: expiresIn });
  }
  event(id: string, type = "message.created") {
    const body = JSON.stringify({
      id,
      type,
      created_at: "2026-12-08T21:14:03Z",
      data: { message: { id: "msg_1" } },
    });
    this.send({
      type: "event",
      id,
      event_type: type,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": "1765228443",
        "webhook-signature": "v1,sig",
      },
      body,
    });
  }
  close(code = 1000) {
    if (this.closedWith !== null) return;
    this.closedWith = code;
    queueMicrotask(() => this.#emit("close", { code, reason: "" }));
  }
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), "timed out waiting");
};

/** The developer's app: answers with `answer` and keeps what it was sent. */
async function app(answer: (n: number) => [number, string]) {
  const got: { headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    got.push({ headers: req.headers, body });
    const [status, text] = answer(got.length);
    res.writeHead(status).end(text);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { got, port, close: () => server.close() };
}

/** Runs listen with fake sockets, and the test's steps while it runs. */
async function listening(
  args: string[],
  steps: (sockets: FakeSocket[], printed: () => string, ended: Promise<void>) => Promise<void>,
  tty = true,
) {
  const sockets: FakeSocket[] = [];
  const stop = new AbortController();
  const stdout = new Sink(tty);
  const ended = new Promise<void>((r) => stop.signal.addEventListener("abort", () => r()));
  const running = cli(["listen", ...args], {
    tty,
    stdout,
    signal: stop.signal,
    openSocket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s;
    },
  });
  let failed: unknown = null;
  const driven = (async () => {
    await until(() => sockets.length > 0);
    await steps(sockets, () => stdout.text, ended);
  })().catch((e) => {
    failed = e;
  });
  await Promise.race([driven, running]);
  stop.abort();
  const r = await running;
  await driven;
  if (failed) throw failed;
  return { ...r, sockets };
}

test("listen forwards each event to the app with its signed headers and prints the answer", async () => {
  const hooks = await app((n) =>
    n === 2 ? [500, '{"error":"reactions table missing"}'] : [200, "ok"],
  );
  try {
    const r = await listening(
      ["--forward-to", `127.0.0.1:${hooks.port}/hooks`],
      async ([s], printed) => {
        assert.deepEqual(s?.protocols, ["listen.v1", "ticket.ticket1"]);
        s?.ready();
        s?.event("evt_a1");
        s?.event("evt_2k", "reaction.added");
        await until(() => hooks.got.length === 2);
        // The replay the hint suggests: the same id again, on the same socket.
        s?.event("evt_2k", "reaction.added");
        await until(() => hooks.got.length === 3);
        await until(() => /evt_2k {2}→ 200/.test(printed()));
      },
    );
    assert.equal(r.code, 0);
    assert.match(r.out, /^● test/);
    assert.match(
      r.out,
      /✓ Listening for every event · forwarding to http:\/\/127\.0\.0\.1:\d+\/hooks/,
    );
    assert.match(
      r.out,
      /Signing secret {2}whsec_AAAAexampleAAAAlistenerAAAAsecretAAA {2}same every run/,
    );
    assert.match(r.out, /message\.created {7}evt_a1 {2}→ 200 {2}\d+ ms/);
    assert.match(
      r.out,
      /reaction\.added {8}evt_2k {2}→ 500 {2}\d+ ms\n {10}your app answered: \{"error":"reactions table missing"\}/,
    );
    assert.match(r.out, /Fixed it\? pingspan events replay evt_2k/);
    assert.equal(hooks.got[0]?.headers["webhook-id"], "evt_a1");
    // Signed again with the listener's secret as it was posted, so the app's verifier,
    // the SDK's here, takes it.
    const got = hooks.got[0];
    assert.ok(got);
    await verifyWebhook("whsec_AAAAexampleAAAAlistenerAAAAsecretAAA", got.body, got.headers);
    assert.equal(JSON.parse(hooks.got[0]?.body ?? "").id, "evt_a1");
  } finally {
    hooks.close();
  }
});

test("listen says when the app isn't running, and filters with --events", async () => {
  // A port nothing listens on any more.
  const gone = await app(() => [200, ""]);
  gone.close();
  const r = await listening(
    ["--forward-to", `127.0.0.1:${gone.port}/hooks`, "--events", "message.deleted"],
    async ([s], printed) => {
      s?.ready();
      s?.event("evt_skip", "message.created");
      s?.event("evt_7q", "message.deleted");
      await until(() => /evt_7q/.test(printed()));
    },
  );
  assert.match(r.out, /Listening for message\.deleted/);
  assert.match(r.out, /evt_7q {2}→ ✗ connection refused {2}is your server running\?/);
  assert.doesNotMatch(r.out, /evt_skip/);
});

test("piped, listen prints the secret and then one JSON line per event", async () => {
  const r = await listening(
    [],
    async ([s]) => {
      s?.ready();
      s?.event("evt_b9");
      await new Promise((r) => setTimeout(r, 50));
    },
    false,
  );
  const lines = r.out
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(lines[0], {
    listening: true,
    secret: "whsec_AAAAexampleAAAAlistenerAAAAsecretAAA",
    forward_to: null,
    events: null,
  });
  assert.deepEqual(lines[1], {
    id: "evt_b9",
    type: "message.created",
    created_at: "2026-12-08T21:14:03Z",
    data: { message: { id: "msg_1" } },
    forwarded: null,
  });
});

test("listen opens the next socket before the current one ends, and prints an event once", async () => {
  const r = await listening([], async (sockets) => {
    // 61 seconds: the next socket opens 60 seconds before the end, so after 1.
    sockets[0]?.ready(61);
    await until(() => sockets.length === 2);
    assert.deepEqual(sockets[1]?.protocols, ["listen.v1", "ticket.ticket2"]);
    assert.equal(sockets[0]?.closedWith, null);
    sockets[1]?.event("evt_twice");
    sockets[0]?.event("evt_twice");
    sockets[1]?.ready();
    await until(() => sockets[0]?.closedWith === 1000);
    sockets[1]?.event("evt_after");
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(r.out.match(/evt_twice/g)?.length, 1);
  assert.match(r.out, /evt_after/);
});

test("listen reconnects after a drop, and stops at the listener limit", async () => {
  const r = await listening([], async (sockets) => {
    sockets[0]?.ready();
    sockets[0]?.close(1006);
    await until(() => sockets.length === 2);
    sockets[1]?.ready();
    await new Promise((r) => setTimeout(r, 50));
  });
  assert.equal(r.code, 0);
  assert.match(r.err, /Lost the connection to PingSpan\. Reconnecting…\nReconnected\./);

  const full = await listening([], async ([s]) => {
    s?.close(4029);
    await new Promise((r) => setTimeout(r, 1_000));
  });
  assert.equal(full.code, 1);
  assert.match(full.err, /already has 10 listeners open/);

  // A first socket that never opens (a wrong address, a refused handshake) fails
  // instead of reconnecting forever.
  const unreachable = await listening([], async ([s], _printed, ended) => {
    s?.close(1006);
    await ended;
  });
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.err, /Couldn't open the listener's connection to PingSpan/);
  assert.equal(unreachable.sockets.length, 1);

  const bad = await cli(["listen", "--forward-to", "ftp://x"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--forward-to takes an http or https address/);
});
