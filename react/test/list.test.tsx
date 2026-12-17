// The list hooks against a real ChatClient whose REST calls a stand-in answers: groups,
// the "new messages" line that stays put while the user reads, and the seen marks.
import { ChatClient } from "@pingspan/sdk";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  PingSpanProvider,
  useMessageGroups,
  useMessages,
  useNewMessagesLine,
  useReadMarkers,
} from "../src/index.js";

const NOW = "2026-12-16T10:00:00.000Z";

const wireMessage = (seq: number, sender: string) => ({
  id: `m${seq}`,
  conversation_id: "c1",
  seq,
  version: seq,
  client_message_id: `cm${seq}`,
  sender_id: sender,
  type: "text",
  text: `hello ${seq}`,
  attachments: [],
  parent_message_id: null,
  metadata: {},
  moderation: "allowed",
  moderation_skipped: false,
  created_at: NOW,
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
});

const wireMember = (userId: string, readSeq: number, unreadFromSeq: number | null = null) => ({
  user_id: userId,
  role: "member",
  send: null,
  status: "accepted",
  read_seq: readSeq,
  delivered_seq: readSeq,
  muted_until: null,
  hidden: null,
  unread_count: null,
  mention_count: null,
  unread_from_seq: unreadFromSeq,
  notify: null,
  joined_at: NOW,
});

// Messages 1-2 from me, 3-4 from bob. I read up to 2, bob up to 1.
const SENDERS = ["me", "me", "bob", "bob"];

function serve(ownReadSeq = 2, ownUnreadFromSeq: number | null = null) {
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/conversations/c1/messages"))
      return json({ data: SENDERS.map((s, i) => wireMessage(i + 1, s)), has_more: false });
    if (url.pathname.endsWith("/conversations/c1"))
      return json({
        id: "c1",
        type: "direct",
        state: "active",
        frozen_reason: null,
        expires_at: null,
        key: null,
        members: [wireMember("me", ownReadSeq, ownUnreadFromSeq), wireMember("bob", 1)],
        last_seq: 4,
        version: 4,
        last_message: null,
        metadata: {},
        created_at: NOW,
        updated_at: NOW,
      });
    return new Response("{}", { status: 404 });
  });
}

let client: ChatClient;

beforeEach(() => {
  client = new ChatClient({ token: "user-token", userId: "me", apiUrl: "http://api.test/v1" });
  serve();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const Shared = ({ children }: { children: ReactNode }) => (
  <PingSpanProvider client={client}>{children}</PingSpanProvider>
);

function Thread() {
  const { messages } = useMessages("c1");
  const groups = useMessageGroups(messages, { timeZone: "UTC" });
  const line = useNewMessagesLine("c1");
  const marks = useReadMarkers("c1");
  return (
    <div>
      {groups.map((g) => (
        <section key={g.key} aria-label={`${g.mine ? "mine" : g.senderId} ${g.day}`}>
          {g.items.map((item) => (
            <p key={item.key}>
              {line.key === item.key && "[new] "}
              {item.key}
              {marks.get(item.key)?.map((u) => ` seen:${u}`)}
            </p>
          ))}
        </section>
      ))}
      <button type="button" onClick={line.clear}>
        clear
      </button>
    </div>
  );
}

test("groups by sender, puts the line above the first unread and the seen marks on the last read", async () => {
  render(<Thread />, { wrapper: Shared });
  expect(await screen.findByLabelText("mine 2026-12-16")).toBeTruthy();
  expect(screen.getByLabelText("bob 2026-12-16")).toBeTruthy();
  expect(screen.getByText("[new] m3")).toBeTruthy();
  expect(screen.getByText("m1 seen:bob")).toBeTruthy();
});

test("clear() takes the line away", async () => {
  render(<Thread />, { wrapper: Shared });
  expect(await screen.findByText("[new] m3")).toBeTruthy();
  await act(async () => screen.getByText("clear").click());
  expect(screen.getByText("m3")).toBeTruthy();
});

test("a conversation marked unread puts the line at the mark", async () => {
  // I read up to 4 but marked it unread from 3.
  serve(4, 3);
  render(<Thread />, { wrapper: Shared });
  expect(await screen.findByText("[new] m3")).toBeTruthy();
});
