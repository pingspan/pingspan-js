// The `for await` list helpers (E-11): each reads the next page the way its list pages,
// by cursor, by the last item's id or by the last seq, and stops after the last page
// without a further request.
import assert from "node:assert/strict";
import { test } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import { ChatServer } from "../dist/esm/server.js";
import { useRecordingApi, wireMessage } from "./stand-in-api.ts";

const member = (user_id: string) => ({
  user_id,
  role: "member",
  read_seq: 0,
  delivered_seq: 0,
  joined_at: "2026-12-14T10:00:00Z",
});
const report = (id: string) => ({
  id,
  conversation_id: "cnv_1",
  reporter_id: "u_1",
  reporter_deleted: false,
  reported_user_id: "u_2",
  reported_user_deleted: false,
  message_id: null,
  message: null,
  reason: "spam",
  note: null,
  context: [],
  created_at: "2026-12-14T10:00:00Z",
});

const { api, seen } = useRecordingApi(({ url }) => {
  const u = new URL(url, "http://x");
  if (u.pathname.endsWith("/members"))
    return u.searchParams.get("cursor") === null
      ? [200, { data: [member("a"), member("b")], next_cursor: "c2" }]
      : [200, { data: [member("c")], next_cursor: null }];
  if (u.pathname === "/v1/reports")
    return u.searchParams.get("before") === null
      ? [200, { data: [report("rpt_2"), report("rpt_1")], has_more: true }]
      : [200, { data: [report("rpt_0")], has_more: false }];
  const after = Number(u.searchParams.get("after_seq"));
  return after === 0
    ? [200, { data: [wireMessage(1), wireMessage(2)], has_more: true }]
    : [200, { data: [wireMessage(3)], has_more: false }];
});
const chat = () => new ChatServer({ apiKey: "sk_test", baseUrl: api.baseUrl });

const collect = async <T>(items: AsyncIterable<T>): Promise<T[]> => {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
};

test("a cursor list follows nextCursor until it is null", async () => {
  const members = await collect(chat().conversations.allMembers("cnv_1", { limit: 2 }));
  assert.deepEqual(
    members.map((m) => m.userId),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    seen.map((r) => r.url),
    [
      "/v1/conversations/cnv_1/members?limit=2",
      "/v1/conversations/cnv_1/members?limit=2&cursor=c2",
    ],
  );
});

test("a newest-first list reads before the last item until hasMore is false", async () => {
  const reports = await collect(chat().reports.listAll());
  assert.deepEqual(
    reports.map((r) => r.id),
    ["rpt_2", "rpt_1", "rpt_0"],
  );
  assert.deepEqual(
    seen.map((r) => r.url),
    ["/v1/reports", "/v1/reports?before=rpt_1"],
  );
});

test("history reads after the last seq, from the first message", async () => {
  const messages = await collect(chat().messages.listAll("cnv_1"));
  assert.deepEqual(
    messages.map((m) => m.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    seen.map((r) => r.url),
    [
      "/v1/conversations/cnv_1/messages?after_seq=0",
      "/v1/conversations/cnv_1/messages?after_seq=2",
    ],
  );
});

test("a loop that stops early reads no further page", async () => {
  for await (const m of chat().messages.listAll("cnv_1")) {
    assert.equal(m.seq, 1);
    break;
  }
  assert.equal(seen.length, 1);
});
