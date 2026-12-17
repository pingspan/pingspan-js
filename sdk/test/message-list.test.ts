// What a message list draws around the messages: sender groups and day
// markers, the "new messages" line and where each member's "seen" mark sits.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import type { MessageItem } from "../dist/esm/conversation-state.js";
import {
  groupMessages,
  groupPosition,
  newMessagesFrom,
  readMarkers,
} from "../dist/esm/message-list.js";
import type { Member, Message } from "../dist/esm/types.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-16T10:00:00Z");

function stored(
  seq: number,
  senderId: string | null,
  at: number,
  extra: Partial<Message> = {},
): MessageItem {
  const message = {
    id: `m${seq}`,
    seq,
    senderId,
    createdAt: new Date(at).toISOString(),
    deletedAt: null,
    ...extra,
  } as Message;
  return { kind: "stored", key: `k${seq}`, message, status: "sent" };
}

function local(key: string): MessageItem {
  return { kind: "local", key, local: { clientMessageId: key } as never, status: "sending" };
}

function member(userId: string, readSeq: number, status: Member["status"] = "accepted"): Member {
  return { userId, readSeq, status } as Member;
}

const UTC = { userId: "me", timeZone: "UTC" };

test("messages from one sender close together share a group", () => {
  const groups = groupMessages(
    [
      stored(1, "bob", T0),
      stored(2, "bob", T0 + MIN),
      stored(3, "me", T0 + 2 * MIN),
      stored(4, "me", T0 + 3 * MIN),
    ],
    UTC,
  );
  assert.deepEqual(
    groups.map((g) => [g.key, g.senderId, g.mine, g.items.length]),
    [
      ["k1", "bob", false, 2],
      ["k3", "me", true, 2],
    ],
  );
});

test("a pause longer than the gap starts a new group", () => {
  const groups = groupMessages([stored(1, "bob", T0), stored(2, "bob", T0 + 6 * MIN)], UTC);
  assert.equal(groups.length, 2);
  assert.equal(
    groupMessages([stored(1, "bob", T0), stored(2, "bob", T0 + 6 * MIN)], {
      ...UTC,
      gapMs: 10 * MIN,
    }).length,
    1,
  );
});

test("a new day starts a group and marks it, in the zone given", () => {
  const late = Date.parse("2026-12-16T23:58:00Z");
  const items = [stored(1, "bob", late), stored(2, "bob", late + 3 * MIN)];
  const utc = groupMessages(items, UTC);
  assert.deepEqual(
    utc.map((g) => [g.day, g.startsDay]),
    [
      ["2026-12-16", true],
      ["2026-12-17", true],
    ],
  );
  // In São Paulo (UTC-3) both fall on the 16th.
  const sp = groupMessages(items, { userId: "me", timeZone: "America/Sao_Paulo" });
  assert.deepEqual(
    sp.map((g) => [g.day, g.startsDay, g.items.length]),
    [["2026-12-16", true, 2]],
  );
});

test("a queued send joins the user's own group, as sent now", () => {
  const groups = groupMessages([stored(1, "me", T0), local("c9")], { ...UTC, now: T0 + MIN });
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.mine, true);
  assert.deepEqual(
    groups[0]?.items.map((i) => i.key),
    ["k1", "c9"],
  );
});

test("a message with no sender groups with others that have none, never as mine", () => {
  const groups = groupMessages([stored(1, null, T0), stored(2, null, T0 + MIN)], {
    userId: null,
    timeZone: "UTC",
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.mine, false);
});

test("groupPosition names each row's place", () => {
  const [g] = groupMessages(
    [stored(1, "bob", T0), stored(2, "bob", T0), stored(3, "bob", T0)],
    UTC,
  );
  assert.ok(g);
  assert.deepEqual(
    [0, 1, 2].map((i) => groupPosition(g, i)),
    ["first", "middle", "last"],
  );
  const [one] = groupMessages([stored(1, "bob", T0)], UTC);
  assert.ok(one);
  assert.equal(groupPosition(one, 0), "single");
});

test("the new messages line goes above the first unread message from someone else", () => {
  const items = [
    stored(1, "bob", T0),
    stored(2, "me", T0),
    stored(3, "bob", T0, { deletedAt: "x" }),
    stored(4, "bob", T0),
  ];
  assert.equal(newMessagesFrom(items, 1, "me"), "k4");
  assert.equal(newMessagesFrom(items, 4, "me"), null);
  assert.equal(newMessagesFrom([local("c1")], 0, "me"), null);
});

test("each member's seen mark sits on the newest message they read", () => {
  const items = [stored(1, "me", T0), stored(2, "me", T0), local("c3"), stored(5, "me", T0)];
  const marks = readMarkers(
    items,
    [
      member("me", 5),
      member("bob", 2),
      member("ana", 4),
      member("cy", 0),
      member("dee", 9, "pending"),
      member("eve", 5),
    ],
    "me",
  );
  // ana read up to 4: seq 3 and 4 are not shown, so her mark sits on 2.
  assert.deepEqual(
    [...marks],
    [
      ["k2", ["bob", "ana"]],
      ["k5", ["eve"]],
    ],
  );
});

test("no mark for a member whose reads are all older than the list", () => {
  assert.equal(readMarkers([stored(10, "me", T0)], [member("bob", 3)], "me").size, 0);
});

test("while the list shows an older window, no mark for a member who read past it", () => {
  const items = [stored(1, "me", T0), stored(2, "me", T0)];
  const members = [member("bob", 2), member("ana", 40)];
  assert.deepEqual([...readMarkers(items, members, "me", false)], [["k2", ["bob"]]]);
  assert.deepEqual([...readMarkers(items, members, "me")], [["k2", ["bob", "ana"]]]);
});

test("days are YYYY-MM-DD in the zone given", () => {
  const [g] = groupMessages([stored(1, "bob", Date.parse("2026-01-05T12:00:00Z"))], {
    userId: "me",
    timeZone: "Asia/Tokyo",
  });
  assert.equal(g?.day, "2026-01-05");
});

test("a failed send keeps the day of the message it was sent after", () => {
  const yesterday = Date.parse("2026-12-15T23:00:00Z");
  const failed: MessageItem = {
    kind: "local",
    key: "c9",
    local: { clientMessageId: "c9" } as never,
    status: "failed",
  };
  const groups = groupMessages(
    [
      stored(1, "me", yesterday),
      failed,
      stored(2, "bob", yesterday + 30 * MIN),
      stored(3, "bob", T0),
    ],
    { ...UTC, now: T0 + MIN },
  );
  assert.deepEqual(
    groups.map((g) => [g.key, g.day, g.startsDay, g.items.length]),
    [
      ["k1", "2026-12-15", true, 2],
      ["k2", "2026-12-15", false, 1],
      ["k3", "2026-12-16", true, 1],
    ],
  );
});

test("a failed send shown above every stored message keeps the day of the message after it", () => {
  const yesterday = Date.parse("2026-12-15T23:00:00Z");
  const failed: MessageItem = {
    kind: "local",
    key: "c9",
    local: { clientMessageId: "c9" } as never,
    status: "failed",
  };
  const groups = groupMessages([failed, stored(5, "me", yesterday)], { ...UTC, now: T0 + MIN });
  assert.deepEqual(
    groups.map((g) => [g.key, g.day, g.startsDay, g.items.length]),
    [["c9", "2026-12-15", true, 2]],
  );
});
