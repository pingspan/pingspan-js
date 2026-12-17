// Unit tests for the presence follower: a presence_sub that Core could not answer is sent
// again after a backoff, and one refused because the environment switched presence off
// is asked again only after the next connect.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatError } from "../dist/esm/client.js";
import { Presence } from "../dist/esm/presence.js";

const realRandom = Math.random;

beforeEach(() => {
  // Every backoff waits nothing, so a retry runs on the next timer tick.
  Math.random = () => 0;
});

afterEach(() => {
  Math.random = realRandom;
});

/** A client whose presence_sub answers come from `answers`, in order. */
function client(answers: Array<() => Promise<unknown>>) {
  const sent: unknown[] = [];
  return {
    sent,
    state: "connected" as const,
    sendFrame(_op: string, d: unknown) {
      sent.push(d);
      const next = answers.shift();
      assert.ok(next, "no answer left for presence_sub");
      return next();
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const bob = { user_id: "bob", online: true, last_active_at: null };

test("a presence_sub Core could not answer is sent again after a backoff", async () => {
  const c = client([
    () => Promise.reject(new ChatError("busy", "unavailable", 503)),
    () => Promise.resolve({ data: [bob] }),
  ]);
  const presence = new Presence(c);
  presence.follow(["bob"]);
  await tick();

  assert.equal(c.sent.length, 2);
  assert.deepEqual(presence.get("bob"), { userId: "bob", online: true, lastActiveAt: null });
});

test("presence switched off is asked again only after the next connect", async () => {
  const c = client([
    () => Promise.reject(new ChatError("off", "presence_disabled", 409)),
    () => Promise.resolve({ data: [bob] }),
  ]);
  const presence = new Presence(c);
  presence.follow(["bob"]);
  await tick();
  presence.follow(["carol"]);
  await tick();
  assert.equal(c.sent.length, 1);

  presence.resubscribe();
  await tick();
  assert.equal(c.sent.length, 2);
  assert.equal(presence.get("bob")?.online, true);
});

test("a presence_sub Core refused is not sent again until the list changes", async () => {
  const c = client([
    () => Promise.reject(new ChatError("bad id", "invalid_request", 400)),
    () => Promise.resolve({ data: [bob] }),
  ]);
  const presence = new Presence(c);
  presence.follow(["bad id"]);
  await tick();
  assert.equal(c.sent.length, 1);

  presence.follow(["bob"]);
  await tick();
  assert.equal(c.sent.length, 2);
});

const carol = { user_id: "carol", online: false, last_active_at: null };
const bobThenCarol = () =>
  client([() => Promise.resolve({ data: [bob] }), () => Promise.resolve({ data: [carol] })]);

test("a user Core no longer answers for has no presence", async () => {
  // On the second answer, Bob no longer shares a conversation with the user.
  const c = bobThenCarol();
  const presence = new Presence(c);
  presence.follow(["bob"]);
  await tick();
  assert.equal(presence.get("bob")?.online, true);

  presence.follow(["carol"]);
  await tick();
  assert.deepEqual(c.sent[1], { user_ids: ["bob", "carol"] });
  assert.equal(presence.get("bob"), undefined);
  assert.equal(presence.get("carol")?.online, false);
});

test("a client that follows no one sends nothing after a welcome", async () => {
  const c = client([]);
  new Presence(c).resubscribe();
  await tick();
  assert.equal(c.sent.length, 0);
});

test("a presence_switched frame drops what was heard when off, and follows again when on", async () => {
  const c = client([
    () => Promise.resolve({ data: [bob] }),
    () => Promise.resolve({ data: [bob] }),
  ]);
  const presence = new Presence(c);
  const heard: boolean[] = [];
  presence.on("switched", (enabled) => heard.push(enabled));
  presence.follow(["bob"]);
  await tick();
  assert.equal(presence.get("bob")?.online, true);

  presence.switched(false);
  assert.equal(presence.enabled, false);
  assert.equal(presence.get("bob"), undefined);
  // Off, a new follow sends nothing.
  presence.follow(["carol"]);
  await tick();
  assert.equal(c.sent.length, 1);

  presence.switched(true);
  await tick();
  assert.deepEqual(heard, [false, true]);
  assert.equal(c.sent.length, 2);
  assert.deepEqual(c.sent[1], { user_ids: ["bob", "carol"] });
  assert.equal(presence.get("bob")?.online, true);
});

test("cleared fires when Core drops a previously tracked user from a presence_sub reply", async () => {
  const c = bobThenCarol();
  const presence = new Presence(c);
  const cleared: string[] = [];
  presence.on("cleared", (id) => cleared.push(id));
  presence.follow(["bob"]);
  await tick();
  assert.equal(presence.get("bob")?.online, true);
  assert.deepEqual(cleared, []);

  presence.follow(["carol"]);
  await tick();
  assert.deepEqual(cleared, ["bob"]);
  assert.equal(presence.get("bob"), undefined);
});

test("a user unfollowed and followed again before the list goes out is asked for again", async () => {
  const c = client([
    () => Promise.resolve({ data: [bob] }),
    () => Promise.resolve({ data: [bob] }),
  ]);
  const presence = new Presence(c);
  const stop = presence.follow(["bob"]);
  await tick();
  assert.equal(presence.get("bob")?.online, true);

  // One view unmounts and another mounts in the same commit.
  stop();
  presence.follow(["bob"]);
  await tick();
  assert.equal(c.sent.length, 2, "the same list went out again");
  assert.equal(presence.get("bob")?.online, true);
});

test("an answer that comes after presence was switched off shows no one", async () => {
  let answer: (d: unknown) => void = () => {};
  const c = client([() => new Promise((r) => (answer = r))]);
  const presence = new Presence(c);
  presence.follow(["bob"]);
  await tick();
  presence.switched(false);
  answer({ data: [bob] });
  await tick();
  assert.equal(presence.get("bob"), undefined);
});
