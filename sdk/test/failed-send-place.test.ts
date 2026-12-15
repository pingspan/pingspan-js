// A failed send stays where the user sent it (handle.state): each send keeps the seq of the
// newest message its conversation held when it was queued.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatClient, type LocalMessage } from "../dist/esm/client.js";
import { wireMessage as wire } from "./stand-in-api.ts";
import { useUnreachableSocket } from "./unreachable-socket.ts";

useUnreachableSocket();

test("a send keeps the newest message read before it", async () => {
  // Bug: a queued send carried no place, so a failed one could only show after every
  // message that came later.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ data: [wire(4), wire(5)], has_more: false }), {
      headers: { "content-type": "application/json" },
    });
  const client = new ChatClient({ token: "t", apiUrl: "http://api.test/v1" });
  try {
    const unread = client.conversation("c_2");
    const before = client.conversation("c_1");
    const pending: LocalMessage[] = [];
    // Both sends queued; the test's timeout bounds the wait.
    const queued = new Promise<void>((resolve) => {
      const take = (l: LocalMessage) => {
        pending.push(l);
        if (pending.length === 2) resolve();
      };
      before.on("message.pending", take);
      unread.on("message.pending", take);
    });
    await before.load();

    before.send({ text: "after 5" }).catch(() => undefined);
    // A conversation not read yet: nothing to place it after, so it shows at the end.
    unread.send({ text: "first" }).catch(() => undefined);
    await queued;
    assert.deepEqual(
      pending.map((l) => [l.conversationId, l.afterSeq]),
      [
        ["c_1", 5],
        ["c_2", null],
      ],
    );
    assert.deepEqual(await before.pending(), [pending[0]]);
  } finally {
    globalThis.fetch = realFetch;
    await client.disconnect();
  }
});
