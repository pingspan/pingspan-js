// How queued writes settle: every write a call queued ends, and a write acts only
// where it was made.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  install,
  newClient,
  resetWorld,
  until,
  wait,
  wireMessage,
  world,
} from "./stand-in-world.ts";

let restore = () => {};
beforeEach(() => {
  resetWorld();
  restore = install();
});
afterEach(() => restore());

/** Refuses the next send frame, the first one after the `seen` sends before it. */
async function refuseNextSend(seen: { sends: number }) {
  const sends = () => world.sent.filter((f) => f.op === "send");
  assert.ok(await until(() => sends().length > seen.sends));
  const f = sends()[seen.sends];
  seen.sends = sends().length;
  world.socket?.push({
    op: "reply",
    ref: f?.ref,
    ok: false,
    error: { code: "message_blocked", message: "blocked", status: 422 },
  });
}

test("an edit of a refused send sends it again with the edit, and settles with it", async () => {
  const { client } = newClient();
  await client.connect();
  try {
    const h = client.conversation("c_1");
    const answered = { sends: 0 };
    const sent = h.send({ text: "bad word", clientMessageId: "s1" });
    await refuseNextSend(answered);
    await assert.rejects(sent, { code: "message_blocked" });

    // Fixed: the send goes again with the new text, and the edit gets its message.
    world.answerSend = (d) =>
      wireMessage(1, { client_message_id: d.client_message_id, text: d.text });
    const edited = await Promise.race([
      h.edit({ clientMessageId: "s1" }, { text: "fixed" }),
      wait(1_000).then(() => "never settled"),
    ]);
    assert.equal(typeof edited === "object" && edited.text, "fixed");
    assert.deepEqual(await h.writes(), []);

    // Refused again: the edit rejects with the send's reason, and the send stays failed.
    world.answerSend = null;
    answered.sends = world.sent.filter((f) => f.op === "send").length;
    const again = h.send({ text: "bad", clientMessageId: "s2" });
    await refuseNextSend(answered);
    await assert.rejects(again, { code: "message_blocked" });
    const edit = h.edit({ clientMessageId: "s2" }, { text: "still bad" });
    await refuseNextSend(answered);
    await assert.rejects(edit, { code: "message_blocked" });
    const [failed] = await h.writes();
    assert.equal(failed?.kind === "send" && failed.state, "failed");
    assert.equal(failed?.kind === "send" && failed.text, "still bad");

    // Offline, the edit waits on the send queued again; discarding the send ends it.
    await client.disconnect();
    const waiting = h.edit({ clientMessageId: "s2" }, { text: "never mind" });
    for (let i = 0; i < 100 && (await h.writes())[0]?.state !== "queued"; i++) await wait(5);
    assert.equal(await h.discard("s2"), true);
    await assert.rejects(waiting, { code: "write_discarded" });
  } finally {
    await client.disconnect();
  }
});
