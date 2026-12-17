// The hooks against a real ChatClient whose REST calls a stand-in answers: what each hook
// shows, what Suspense waits for, and which components render again for which change.
import {
  type Attachment,
  ChatClient,
  type ChatStore,
  MemoryStore,
  type Message,
} from "@pingspan/sdk";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  Component,
  type ReactNode,
  StrictMode,
  Suspense,
  startTransition,
  use,
  useEffect,
  useState,
} from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  PingSpanProvider,
  useAddReaction,
  useAgentStatus,
  useAttachmentViewer,
  useChatClient,
  useConnection,
  useConversation,
  useDeleteMessage,
  useDiscardWrite,
  useEditMessage,
  useLinkPreview,
  useMarkAllRead,
  useMarkRead,
  useMarkUnread,
  useMessages,
  useOpenAttachment,
  usePresence,
  useRemoveReaction,
  useRetryWrite,
  useSendMessage,
  useSignOut,
  useStopReply,
  useSuspenseConversation,
  useSuspenseInbox,
  useSuspenseMessages,
  useTyping,
  useTypingSignal,
  useUnreadCount,
  useUnreadCounts,
} from "../src/index.js";

const NOW = "2026-12-09T00:00:00Z";

const wireMessage = (seq: number, text = `hello ${seq}`) => ({
  id: `m${seq}`,
  conversation_id: "c1",
  seq,
  version: seq,
  client_message_id: `cm${seq}`,
  sender_id: "bob",
  type: "text",
  text,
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

const wireConversation = (lastSeq: number, unread = 0) => ({
  id: "c1",
  type: "direct",
  state: "active",
  frozen_reason: null,
  expires_at: null,
  key: null,
  members: [
    {
      user_id: "me",
      role: "member",
      read_seq: 0,
      delivered_seq: 0,
      muted_until: null,
      hidden: false,
      unread_count: unread,
      joined_at: NOW,
    },
    {
      user_id: "bob",
      role: "member",
      read_seq: 0,
      delivered_seq: 0,
      muted_until: null,
      hidden: null,
      unread_count: null,
      joined_at: NOW,
    },
  ],
  last_seq: lastSeq,
  version: lastSeq,
  last_message: null,
  metadata: {},
  created_at: NOW,
  updated_at: NOW,
});

/** Answers the client's REST calls; `hold` keeps the message page waiting until released. */
function serve(opts: { messages?: number; hold?: boolean } = {}) {
  const count = opts.messages ?? 2;
  let release: () => void = () => {};
  const held = opts.hold ? new Promise<void>((r) => (release = r)) : Promise.resolve();
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/conversations/c1/messages")) {
      await held;
      const seqs = Array.from({ length: count }, (_, i) => i + 1);
      return json({ data: seqs.map((s) => wireMessage(s)), has_more: false });
    }
    if (url.pathname.endsWith("/conversations/c1")) return json(wireConversation(count));
    if (url.pathname.endsWith("/me/unread"))
      return json({ messages: 5, conversations: 2, mentions: 1 });
    if (url.pathname.endsWith("/sync"))
      return json({
        data: [{ conversation: wireConversation(count, 3), inbox_seq: 1, last_activity_at: NOW }],
        inbox_seq: 1,
        epoch: "e1",
        has_more: false,
        reset: true,
      });
    return new Response("{}", { status: 404 });
  });
  return { release };
}

let client: ChatClient;

beforeEach(() => {
  client = new ChatClient({ token: "user-token", apiUrl: "http://api.test/v1" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // A test that silences console.error must not hide the next tests' React warnings.
  vi.restoreAllMocks();
});

const Shared = ({ children }: { children: ReactNode }) => (
  <StrictMode>
    <PingSpanProvider client={client}>{children}</PingSpanProvider>
  </StrictMode>
);

const textOf = (row: ReturnType<typeof useMessages>["messages"][number]) =>
  row.kind === "stored" ? row.message.text : row.local.text;

function MessageList({ renders }: { renders?: { count: number } }) {
  const { status, messages } = useMessages("c1");
  if (renders) renders.count++;
  if (status !== "ready") return <p>loading</p>;
  return (
    <ul>
      {messages.map((row) => (
        <li key={row.key}>
          {textOf(row)} ({row.status})
        </li>
      ))}
    </ul>
  );
}

function Typing({ renders }: { renders: { count: number } }) {
  const typing = useTyping("c1");
  renders.count++;
  return <p>typing: {typing.join(",")}</p>;
}

function AgentLine({ renders }: { renders: { count: number } }) {
  const status = useAgentStatus("c1");
  renders.count++;
  return <p>agent: {status === null ? "idle" : `${status.state} ${status.label ?? ""}`}</p>;
}

function StopButton() {
  const stop = useStopReply("c1");
  return (
    <button type="button" onClick={() => void stop("m3").catch(() => {})}>
      stop
    </button>
  );
}

function SuspenseList() {
  const { messages } = useSuspenseMessages("c1");
  return <p>{messages.length} messages</p>;
}

function Composer() {
  const send = useSendMessage("c1");
  return (
    <button type="button" onClick={() => void send({ text: "see you at 8" }).catch(() => {})}>
      send
    </button>
  );
}

function Badge() {
  return <p>{useUnreadCount()} unread</p>;
}

function ChatsBadge({ renders }: { renders?: { count: number } }) {
  const chats = useUnreadCounts({ select: (s) => s.counts?.conversations });
  if (renders) renders.count++;
  return <p>{chats === undefined ? "counting" : `${chats} unread chats`}</p>;
}

function MessagesBadge() {
  const messages = useUnreadCounts({ select: (s) => s.counts?.messages });
  return <p>{messages === undefined ? "counting" : `${messages} unread messages`}</p>;
}

let signOut: () => Promise<void> = async () => {};
function SignOut() {
  signOut = useSignOut();
  return null;
}

let owned: ChatClient | undefined;
function OwnedClient() {
  owned = useChatClient();
  return null;
}

function Orphan() {
  useMessages("c1");
  return null;
}

let probed: ReturnType<typeof useMessages> | null = null;
function Probe() {
  probed = useMessages("c1");
  return <p>{probed.status}</p>;
}

const liveMessage = (seq: number): Message => ({
  id: `m${seq}`,
  conversationId: "c1",
  seq,
  version: seq,
  clientMessageId: `cm${seq}`,
  senderId: "bob",
  type: "text",
  customType: null,
  text: `hello ${seq}`,
  attachments: [],
  parentMessageId: null,
  parent: null,
  mentionedUserIds: [],
  mentionAll: false,
  silent: false,
  metadata: {},
  moderation: "allowed",
  moderationSkipped: false,
  createdAt: NOW,
  editedAt: null,
  deletedAt: null,
  reactions: [],
  linkPreview: null,
  stream: null,
});

test("useMessages shows loading, then the conversation's messages", async () => {
  const { release } = serve({ hold: true });
  render(<MessageList />, { wrapper: Shared });
  expect(screen.getByText("loading")).toBeTruthy();
  await act(async () => release());
  expect(await screen.findByText("hello 1 (sent)")).toBeTruthy();
  expect(screen.getByText("hello 2 (sent)")).toBeTruthy();
});

test("a typing change renders the typing component only, a message the list only", async () => {
  serve();
  const list = { count: 0 };
  const typing = { count: 0 };
  render(
    <>
      <MessageList renders={list} />
      <Typing renders={typing} />
    </>,
    { wrapper: Shared },
  );
  await screen.findByText("hello 2 (sent)");
  const handle = client.conversation("c1");

  const listBefore = list.count;
  const typingBefore = typing.count;
  await act(async () => {
    handle.receiveTyping({ conversationId: "c1", userId: "bob", state: "start" });
  });
  expect(await screen.findByText("typing: bob")).toBeTruthy();
  expect(list.count).toBe(listBefore);
  expect(typing.count).toBeGreaterThan(typingBefore);

  const typingAfter = typing.count;
  await act(async () => {
    handle.receive(liveMessage(3));
  });
  expect(await screen.findByText("hello 3 (sent)")).toBeTruthy();
  expect(typing.count).toBe(typingAfter);
  handle.endTyping();
});

const streamingReply = (): Message => ({
  ...liveMessage(3),
  senderId: "bot",
  text: null,
  stream: { state: "streaming", finishReason: null },
});

test("a streaming reply's text grows in the list, and its agent's status renders only the status line", async () => {
  serve();
  const list = { count: 0 };
  const agent = { count: 0 };
  render(
    <>
      <MessageList renders={list} />
      <AgentLine renders={agent} />
    </>,
    { wrapper: Shared },
  );
  await screen.findByText("hello 2 (sent)");
  const handle = client.conversation("c1");
  await act(async () => {
    handle.receive(streamingReply());
  });
  await act(async () => {
    handle.receiveDelta({ conversationId: "c1", messageId: "m3", offset: 0, text: "Three " });
    handle.receiveDelta({ conversationId: "c1", messageId: "m3", offset: 6, text: "flights" });
  });
  expect(await screen.findByText("Three flights (sent)")).toBeTruthy();

  const listBefore = list.count;
  await act(async () => {
    handle.receiveAgentStatus({
      conversationId: "c1",
      messageId: "m3",
      userId: "bot",
      state: "tool",
      label: "Searching flights",
    });
  });
  expect(await screen.findByText("agent: tool Searching flights")).toBeTruthy();
  expect(list.count).toBe(listBefore);
  await act(async () => {
    handle.receiveAgentStatus({ messageId: "m3", state: null });
  });
  expect(await screen.findByText("agent: idle")).toBeTruthy();
  expect(agent.count).toBeGreaterThan(0);
});

test("useStopReply stops the reply and resolves with its stored message", async () => {
  serve();
  const served = globalThis.fetch;
  const stops: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/stop") && init?.method === "POST") {
      stops.push(url.pathname);
      const message = { ...wireMessage(3, "Three"), sender_id: "bot" };
      return new Response(
        JSON.stringify({
          reply_id: "r",
          message: { ...message, version: 4, stream: { state: "done", finish_reason: "stopped" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return served(input, init);
  });
  render(
    <>
      <MessageList />
      <StopButton />
    </>,
    { wrapper: Shared },
  );
  await screen.findByText("hello 2 (sent)");
  await act(async () => {
    client.conversation("c1").receive(streamingReply());
  });
  await act(async () => {
    screen.getByText("stop").click();
  });
  await waitFor(() => expect(stops).toEqual(["/v1/replies/rpl_c1m3/stop"]));
  expect(await screen.findByText("Three (sent)")).toBeTruthy();
});

test("a burst of live messages renders the list once", async () => {
  serve();
  const list = { count: 0 };
  render(<MessageList renders={list} />, { wrapper: Shared });
  await screen.findByText("hello 2 (sent)");
  const handle = client.conversation("c1");
  const before = list.count;
  await act(async () => {
    for (let seq = 3; seq <= 52; seq++) handle.receive(liveMessage(seq));
  });
  expect(await screen.findByText("hello 52 (sent)")).toBeTruthy();
  // StrictMode renders each update twice in development.
  expect(list.count - before).toBeLessThanOrEqual(2);
});

test("the client frees a conversation's handle once no component shows it (B-7)", async () => {
  serve();
  const typing = { count: 0 };
  const { rerender } = render(
    <>
      <MessageList />
      <Typing renders={typing} />
    </>,
    { wrapper: Shared },
  );
  await screen.findByText("hello 2 (sent)");
  // StrictMode mounted each component twice: the handle the first mount let go is back.
  const handle = client.conversation("c1");
  await act(async () => handle.receive(liveMessage(3)));
  expect(await screen.findByText("hello 3 (sent)")).toBeTruthy();

  rerender(<Typing renders={typing} />);
  expect(client.conversation("c1")).toBe(handle);
  rerender(<p>closed</p>);
  expect(client.conversation("c1")).not.toBe(handle);
});

let retryWrite: (writeId: string) => Promise<boolean> = async () => false;
function RetryButton() {
  retryWrite = useRetryWrite("c1");
  return null;
}

test("a write hook frees the handle of a conversation no component shows once the write settles", async () => {
  serve();
  render(<RetryButton />, { wrapper: Shared });
  const handle = client.conversation("c1");
  await act(async () => {
    await retryWrite("w_unknown");
  });
  expect(client.conversation("c1")).not.toBe(handle);
});

test("useSuspenseMessages suspends until the first read", async () => {
  const { release } = serve({ hold: true });
  // A render that suspends inside act must be awaited for React to retry it.
  await act(async () => {
    render(
      <Suspense fallback={<p>waiting</p>}>
        <SuspenseList />
      </Suspense>,
      { wrapper: Shared },
    );
  });
  expect(screen.getByText("waiting")).toBeTruthy();
  await act(async () => release());
  expect(await screen.findByText("2 messages")).toBeTruthy();
});

test("a send shows at once as a queued row, offline", async () => {
  serve();
  render(
    <>
      <MessageList />
      <Composer />
    </>,
    { wrapper: Shared },
  );
  await screen.findByText("hello 2 (sent)");
  await act(async () => screen.getByText("send").click());
  expect(await screen.findByText("see you at 8 (queued)")).toBeTruthy();
});

test("useUnreadCount sums the user's unread messages from the inbox", async () => {
  serve();
  render(<Badge />, { wrapper: Shared });
  expect(await screen.findByText("3 unread")).toBeTruthy();
});

test("useUnreadCounts reads the server's totals without syncing the inbox", async () => {
  serve();
  const fetched: string[] = [];
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    fetched.push(new URL(String(input)).pathname);
    return answer(input, init);
  });
  render(<ChatsBadge />, { wrapper: Shared });
  expect(await screen.findByText("2 unread chats")).toBeTruthy();
  expect(fetched).toEqual(["/v1/me/unread"]);
});

test("useUnreadCounts renders only when the selected total changes", async () => {
  let totals = { messages: 5, conversations: 2, mentions: 1 };
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify(totals), { headers: { "content-type": "application/json" } }),
  );
  const badge = { count: 0 };
  render(
    <>
      <ChatsBadge renders={badge} />
      <MessagesBadge />
    </>,
    { wrapper: Shared },
  );
  expect(await screen.findByText("2 unread chats")).toBeTruthy();
  expect(await screen.findByText("5 unread messages")).toBeTruthy();
  const before = badge.count;
  totals = { messages: 6, conversations: 2, mentions: 2 };
  await act(() => client.inbox.unread.refresh());
  expect(client.inbox.unread.counts).toEqual(totals);
  // The other badge rendering the new total shows the change reached the subscribers.
  expect(await screen.findByText("6 unread messages")).toBeTruthy();
  expect(badge.count).toBe(before);
  totals = { messages: 7, conversations: 3, mentions: 2 };
  await act(() => client.inbox.unread.refresh());
  expect(await screen.findByText("3 unread chats")).toBeTruthy();
});

test("the owned client starts its plugins, signs them out first and stops them on sign-out", async () => {
  serve();
  const calls: string[] = [];
  const plugin = () => {
    calls.push("start");
    return {
      stop: () => calls.push("stop"),
      signOut: async () => {
        calls.push("plugin sign-out");
      },
    };
  };
  const view = render(
    <PingSpanProvider
      userId="me"
      token={async () => "user-token"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={() => {}}
    >
      <SignOut />
    </PingSpanProvider>,
  );
  expect(calls).toEqual(["start"]);
  await act(async () => signOut());
  expect(calls).toEqual(["start", "plugin sign-out", "stop"]);
  view.unmount();
  expect(calls).toEqual(["start", "plugin sign-out", "stop"]);
});

test("StrictMode's discarded client leaves the store alone", async () => {
  serve();
  const store = new MemoryStore();
  await store.saveOwner("someone-else");
  const clear = vi.spyOn(store, "clear");
  render(
    <StrictMode>
      <PingSpanProvider
        userId="me"
        token={async () => "user-token"}
        apiUrl="http://api.test/v1"
        wsUrl="ws://ws.test/v1"
        store={store}
        onError={() => {}}
      >
        <p>child</p>
      </PingSpanProvider>
    </StrictMode>,
  );
  await vi.waitFor(async () => expect(await store.owner()).toBe("me"));
  // StrictMode ran the client's state initializer twice; only the kept client used the store.
  expect(clear).toHaveBeenCalledTimes(1);
});

test("a new userId mid-load leaves only the new user's rows in the store", async () => {
  // Each user's page of c1 is one message from them; Alice's waits until released.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const user = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/conversations/c1/messages")) {
      if (user === "alice") await held;
      const m = { ...wireMessage(1, `from ${user}`), id: `${user}-m1`, sender_id: user };
      return json({ data: [m], has_more: false });
    }
    if (url.pathname.endsWith("/conversations/c1")) return json(wireConversation(1));
    return new Response("{}", { status: 404 });
  });
  const store = new MemoryStore();
  const app = (user: string) => (
    <StrictMode>
      <PingSpanProvider
        userId={user}
        token={async () => user}
        apiUrl="http://api.test/v1"
        wsUrl="ws://ws.test/v1"
        store={store}
        onError={() => {}}
      >
        <MessageList />
      </PingSpanProvider>
    </StrictMode>
  );
  const view = render(app("alice"));
  await vi.waitFor(async () => expect(await store.owner()).toBe("alice"));
  view.rerender(app("bob"));
  expect(await screen.findByText("from bob (sent)")).toBeTruthy();
  await act(async () => release());
  await vi.waitFor(async () => {
    expect(await store.owner()).toBe("bob");
    expect((await store.messages("c1", 50)).map((m) => m.senderId)).toEqual(["bob"]);
  });
  // Alice's late page changes nothing for a while after it arrives either.
  await new Promise((r) => setTimeout(r, 20));
  expect((await store.messages("c1", 50)).map((m) => m.senderId)).toEqual(["bob"]);
  view.unmount();
});

test("a plugin whose sign-out fails still lets the client sign out", async () => {
  serve();
  const offline = new Error("offline");
  const plugin = () => ({
    stop: () => {},
    signOut: async () => {
      throw offline;
    },
  });
  render(
    <PingSpanProvider
      userId="me"
      token={async () => "user-token"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={() => {}}
    >
      <SignOut />
      <OwnedClient />
    </PingSpanProvider>,
  );
  await act(async () => {
    await expect(signOut()).rejects.toBe(offline);
  });
  // A signed-out client refuses to connect again.
  await expect(owned?.connect()).rejects.toMatchObject({ code: "signed_out" });
});

test("a sign-out tried again after the client's failed signs out the failed plugins again", async () => {
  serve();
  stubSocket();
  let offline = true;
  const calls: string[] = [];
  const plugin = () => ({
    stop: () => {},
    signOut: async () => {
      calls.push(offline ? "removal failed" : "removed");
      if (offline) throw new Error("offline");
    },
  });
  let clearFails = true;
  const store = new MemoryStore();
  const clear = store.clear.bind(store);
  store.clear = async () => {
    if (clearFails) throw new Error("disk");
    await clear();
  };
  render(
    <PingSpanProvider
      userId="me"
      token={async () => "t"}
      store={store}
      plugins={[plugin]}
      onError={() => {}}
    >
      <SignOut />
    </PingSpanProvider>,
  );
  await act(async () => {});
  await act(async () => {
    await expect(signOut()).rejects.toThrow("disk");
  });
  offline = false;
  clearFails = false;
  await act(async () => {
    await signOut();
  });
  expect(calls).toEqual(["removal failed", "removed"]);
});

test("a plugin whose sign-out failed while the client signed out is signed out again later", async () => {
  serve();
  stubSocket();
  let offline = true;
  const calls: string[] = [];
  const plugin = () => ({
    stop: () => {},
    signOut: async () => {
      calls.push(offline ? "removal failed" : "removed");
      if (offline) throw new Error("offline");
    },
  });
  render(
    <PingSpanProvider userId="me" token={async () => "t"} plugins={[plugin]} onError={() => {}}>
      <SignOut />
    </PingSpanProvider>,
  );
  await act(async () => {});
  await act(async () => {
    await expect(signOut()).rejects.toThrow("offline");
  });
  // The provider has no user now; useSignOut from that render still reaches the plugin.
  offline = false;
  await act(async () => signOut());
  await act(async () => signOut());
  expect(calls).toEqual(["removal failed", "removed"]);
});

test("a sign-out tried again after userId went null still signs the failed plugins out", async () => {
  serve();
  stubSocket();
  let offline = true;
  const calls: string[] = [];
  const plugin = () => ({
    stop: () => {},
    signOut: async () => {
      calls.push(offline ? "removal failed" : "removed");
      if (offline) throw new Error("offline");
    },
  });
  const app = (userId: string | null) => (
    <PingSpanProvider userId={userId} token={async () => "t"} plugins={[plugin]} onError={() => {}}>
      <SignOut />
    </PingSpanProvider>
  );
  const view = render(app("me"));
  await act(async () => {});
  await act(async () => {
    await expect(signOut()).rejects.toThrow("offline");
  });
  // As the docs say: the app sets userId to null once signOut() settles.
  view.rerender(app(null));
  await act(async () => {});
  offline = false;
  await act(async () => signOut());
  expect(calls).toEqual(["removal failed", "removed"]);
});

test("a sign-out tried again after another user took the provider leaves that user's push device alone", async () => {
  serve();
  stubSocket();
  const calls: string[] = [];
  clients.length = 0;
  const plugin = (client: ChatClient) => {
    const user = client === clients[0] ? "first" : "second";
    return {
      stop: () => {},
      signOut: async () => {
        calls.push(`sign-out ${user}`);
        throw new Error("offline");
      },
    };
  };
  let clearFails = true;
  const store = new MemoryStore();
  const clear = store.clear.bind(store);
  store.clear = async () => {
    if (clearFails) throw new Error("disk");
    await clear();
  };
  const app = (userId: string) => (
    <PingSpanProvider
      userId={userId}
      token={async () => "t"}
      store={store}
      plugins={[plugin]}
      onError={() => {}}
    >
      <Track />
      <SignOut />
    </PingSpanProvider>
  );
  const view = render(app("me"));
  await act(async () => {});
  const signOutMe = signOut;
  await act(async () => {
    await expect(signOutMe()).rejects.toThrow("disk");
  });
  clearFails = false;
  view.rerender(app("you"));
  await act(async () => {});
  await act(async () => signOutMe());
  // The second user's registration already took the device's push token over: signing the
  // first one's push device out again would invalidate it.
  expect(calls).toEqual(["sign-out first"]);
  expect(clients[1]?.signedOut).toBe(false);
});

test("hooks outside a provider say so", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(() => render(<Orphan />)).toThrow(/inside <PingSpanProvider>/);
});

test("retry reads a conversation again after its first read failed", async () => {
  let fail = true;
  serve();
  const served = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL) =>
    fail ? new Response("{}", { status: 400 }) : served(input),
  );
  render(<Probe />, { wrapper: Shared });
  expect(await screen.findByText("error")).toBeTruthy();
  fail = false;
  await act(async () => probed?.retry());
  expect(await screen.findByText("ready")).toBeTruthy();
});

test("jumpTo moves useMessages to a far message in one read, and jumpToLatest goes back", async () => {
  const asked: string[] = [];
  const page = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => wireMessage(from + i));
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/conversations/c1/messages")) {
      if (url.searchParams.has("around_message_id")) {
        asked.push(url.search);
        return json({ data: page(8, 12), has_more: true, has_older: true, has_newer: true });
      }
      return json({ data: page(151, 200), has_more: true });
    }
    if (url.pathname.endsWith("/conversations/c1")) return json(wireConversation(200));
    return new Response("{}", { status: 404 });
  });
  render(<Probe />, { wrapper: Shared });
  expect(await screen.findByText("ready")).toBeTruthy();

  await act(async () => probed?.jumpTo("m10"));
  expect(asked).toEqual(["?around_message_id=m10&limit=50"]);
  await waitFor(() => expect(probed?.target).toEqual({ key: "m10", messageId: "m10" }));
  expect(probed?.atLatest).toBe(false);
  expect(probed?.hasNewer).toBe(true);
  expect(probed?.messages.map((r) => r.key)).toEqual(["m8", "m9", "m10", "m11", "m12"]);

  await act(async () => probed?.clearTarget());
  await waitFor(() => expect(probed?.target).toBe(null));
  await act(async () => probed?.jumpToLatest());
  await waitFor(() => expect(probed?.atLatest).toBe(true));
  expect(probed?.messages).toHaveLength(50);
  expect(probed?.messages[0]?.key).toBe("m151");
});

type WireFrame = { op: string; ref?: string; d?: Record<string, unknown> };

interface MockSocket {
  sent: WireFrame[];
  welcome(): void;
  reply(ref: string | undefined, d: unknown): void;
  emit(frame: unknown): void;
  close(code?: number, reason?: string): void;
}

function stubSocket(
  opts: {
    autoWelcome?: boolean;
    onFrame?: (frame: WireFrame, socket: MockSocket) => void;
    onOpen?: (socket: MockSocket) => void;
  } = {},
) {
  const sockets: MockSocket[] = [];
  class FakeSocket implements MockSocket {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    readyState = 0;
    closed = false;
    sent: WireFrame[] = [];

    constructor() {
      sockets.push(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.onopen?.();
        opts.onOpen?.(this);
      });
    }

    send(raw: string) {
      if (this.closed) return;
      const frame = JSON.parse(raw) as WireFrame;
      this.sent.push(frame);
      if (frame.op === "hello" && opts.autoWelcome !== false) {
        queueMicrotask(() => this.welcome());
      }
      opts.onFrame?.(frame, this);
    }

    welcome() {
      if (this.closed) return;
      this.emit({ op: "welcome", d: { heartbeat_ms: 25_000 } });
    }

    reply(ref: string | undefined, d: unknown) {
      if (!ref || this.closed) return;
      this.emit({ op: "reply", ref, ok: true, d });
    }

    emit(frame: unknown) {
      if (this.closed) return;
      this.onmessage?.({ data: JSON.stringify(frame) });
    }

    close(code = 1000, reason = "") {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason }));
    }
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  return { sockets };
}

test("owned client handles StrictMode mount/remount cleanly without spurious onError or duplicate stops", async () => {
  serve();
  const { sockets } = stubSocket({ autoWelcome: false });
  const calls: string[] = [];
  const errors: unknown[] = [];
  const plugin = () => {
    calls.push("start");
    return {
      stop: () => calls.push("stop"),
      signOut: async () => {
        calls.push("plugin sign-out");
      },
    };
  };
  const view = render(
    <StrictMode>
      <PingSpanProvider
        userId="me"
        token={async () => "user-token"}
        apiUrl="http://api.test/v1"
        wsUrl="ws://ws.test/v1"
        plugins={[plugin]}
        onError={(e) => errors.push(e)}
      >
        <SignOut />
      </PingSpanProvider>
    </StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(calls).toEqual(["start", "stop", "start"]);
  await act(async () => {
    sockets.at(-1)?.welcome();
  });
  expect(errors).toEqual([]);
  await act(async () => signOut());
  expect(calls).toEqual(["start", "stop", "start", "plugin sign-out", "stop"]);
  view.unmount();
  expect(calls).toEqual(["start", "stop", "start", "plugin sign-out", "stop"]);
});

test("onError ignores connect_cancelled from signOut or disconnect, but reports real connect failures", async () => {
  serve();
  // 1) signOut() while token fetch is still in flight.
  let resolveToken: (t: string) => void = () => {};
  const errorsDuringSignOut: unknown[] = [];
  const view1 = render(
    <PingSpanProvider
      userId="me"
      token={() => new Promise<string>((r) => (resolveToken = r))}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      onError={(e) => errorsDuringSignOut.push(e)}
    >
      <SignOut />
    </PingSpanProvider>,
  );
  await act(async () => {
    const signingOut = signOut();
    resolveToken("t1");
    await signingOut;
  });
  expect(errorsDuringSignOut).toEqual([]);
  view1.unmount();

  // 2) disconnect() while socket is awaiting welcome.
  let socketOpened = () => {};
  const openedPromise = new Promise<void>((r) => (socketOpened = r));
  stubSocket({ autoWelcome: false, onOpen: () => socketOpened() });
  const errorsOnDisconnect: unknown[] = [];
  const view2 = render(
    <PingSpanProvider
      userId="me"
      token={async () => "t1"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      onError={(e) => errorsOnDisconnect.push(e)}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  await openedPromise;
  await act(async () => {
    await owned?.disconnect();
  });
  expect(errorsOnDisconnect).toEqual([]);
  view2.unmount();

  // 3) Real connection failure still reports to onError.
  stubSocket({ autoWelcome: false, onOpen: (s) => s.close(1006, "") });
  let failed = () => {};
  const failedPromise = new Promise<void>((r) => (failed = r));
  const realErrors: unknown[] = [];
  const view3 = render(
    <PingSpanProvider
      userId="me"
      token={async () => "t1"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      onError={(e) => {
        realErrors.push(e);
        failed();
      }}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  await failedPromise;
  expect(realErrors).toHaveLength(1);
  view3.unmount();
});

test("signOut deduplicates concurrent calls and keeps plugin order when unmounted mid-signOut", async () => {
  serve();
  stubSocket();
  const calls: string[] = [];
  let p1Started = () => {};
  const p1StartedPromise = new Promise<void>((r) => (p1Started = r));
  let releaseP1: () => void = () => {};
  const plugin1 = () => {
    calls.push("start 1");
    return {
      stop: () => calls.push("stop 1"),
      signOut: async () => {
        calls.push("signOut 1");
        p1Started();
        await new Promise<void>((r) => (releaseP1 = r));
      },
    };
  };
  const plugin2 = () => {
    calls.push("start 2");
    return {
      stop: () => calls.push("stop 2"),
      signOut: async () => {
        calls.push("signOut 2");
      },
    };
  };
  const view = render(
    <PingSpanProvider
      userId="me"
      token={async () => "t1"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin1, plugin2]}
      onError={() => {}}
    >
      <SignOut />
    </PingSpanProvider>,
  );
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = signOut();
    second = signOut();
    await p1StartedPromise;
  });
  expect(first).toBe(second);
  // Unmounting while plugin1.signOut awaits must not stop plugin2 prematurely.
  view.unmount();
  expect(calls).toEqual(["start 1", "start 2", "signOut 1"]);
  await act(async () => {
    releaseP1();
    await first;
  });
  expect(calls).toEqual(["start 1", "start 2", "signOut 1", "signOut 2", "stop 2", "stop 1"]);
});

test("updated token and onError closures take effect without reconnecting, while endpoint/user/fixed-token changes recreate the client", async () => {
  const { sockets } = stubSocket();
  const seenAuth: string[] = [];
  vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    seenAuth.push(auth);
    return new Response(JSON.stringify({ data: [], next_cursor: null }), {
      headers: { "content-type": "application/json" },
    });
  });
  let starts = 0;
  let stops = 0;
  const plugin = () => {
    starts++;
    return {
      stop: () => {
        stops++;
      },
    };
  };
  const errors1: unknown[] = [];
  const errors2: unknown[] = [];
  const view = render(
    <PingSpanProvider
      userId="me"
      token={async () => "tok-1"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={(e) => errors1.push(e)}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  const client1 = owned;
  expect(starts).toBe(1);

  view.rerender(
    <PingSpanProvider
      userId="me"
      token={async () => "tok-2"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={(e) => errors2.push(e)}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  expect(owned).toBe(client1);
  expect(starts).toBe(1);
  await client1?.listConversations();
  expect(seenAuth).toEqual(["Bearer tok-2"]);

  // Terminal close triggers the updated onError closure.
  await act(async () => {
    sockets.at(-1)?.close(4003, "user_deactivated");
    await Promise.resolve();
  });
  expect(errors1).toEqual([]);
  expect(errors2).toHaveLength(1);

  // Changing apiUrl, userId, or fixed token creates a fresh client and disconnects the old one.
  view.rerender(
    <PingSpanProvider
      userId="me"
      token="fixed-1"
      apiUrl="http://api-2.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={() => {}}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  const client2 = owned;
  expect(client2).not.toBe(client1);
  expect(client1?.state).toBe("offline");
  expect(stops).toBe(1);

  view.rerender(
    <PingSpanProvider
      userId="me"
      token="fixed-2"
      apiUrl="http://api-2.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={() => {}}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  const client3 = owned;
  expect(client3).not.toBe(client2);
  expect(client2?.state).toBe("offline");

  view.rerender(
    <PingSpanProvider
      userId="you"
      token="fixed-2"
      apiUrl="http://api-2.test/v1"
      wsUrl="ws://ws.test/v1"
      plugins={[plugin]}
      onError={() => {}}
    >
      <OwnedClient />
    </PingSpanProvider>,
  );
  expect(owned).not.toBe(client3);
  expect(client3?.state).toBe("offline");
  view.unmount();
});

test("PingSpanProvider renders at once with a store promise; the client waits for it", async () => {
  const { sockets } = stubSocket();
  let resolveStore: (s: ChatStore) => void = () => {};
  const storePromise = new Promise<ChatStore>((r) => (resolveStore = r));
  const store = Object.assign(new MemoryStore(), { deviceId: async () => "install-1" });
  await act(async () => {
    render(
      <PingSpanProvider userId="me" token={async () => "t"} store={storePromise} onError={() => {}}>
        <OwnedClient />
        <ConnectionLabel />
      </PingSpanProvider>,
    );
  });
  // Nothing suspends and no socket opens before the store gives the install's id.
  expect(screen.getByText("conn: connecting")).toBeTruthy();
  expect(sockets).toHaveLength(0);
  await act(async () => {
    resolveStore(store);
  });
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  expect(sockets[0]?.sent[0]).toMatchObject({ op: "hello", d: { device_id: "install-1" } });
  expect(await owned?.deviceId()).toBe("install-1");
  expect(await store.owner()).toBe("me");
});

let mounts = 0;
function MountCounter({ children }: { children?: ReactNode }) {
  useEffect(() => {
    mounts++;
  }, []);
  return children;
}

test("a new userId replaces the client and keeps the children mounted", async () => {
  serve();
  stubSocket();
  mounts = 0;
  const app = (userId: string | null) => (
    <PingSpanProvider userId={userId} token={async () => "t"} onError={() => {}}>
      <MountCounter>
        <ConnectionLabel />
        <Badge />
      </MountCounter>
    </PingSpanProvider>
  );
  const view = render(app(null));
  // No user: the hooks are idle and nothing connects.
  expect(screen.getByText("conn: offline")).toBeTruthy();
  expect(screen.getByText("0 unread")).toBeTruthy();
  view.rerender(app("alice"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  view.rerender(app("bob"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  view.rerender(app(null));
  expect(await screen.findByText("conn: offline")).toBeTruthy();
  expect(mounts).toBe(1);
});

const clients: ChatClient[] = [];
function Track() {
  const c = useChatClient();
  if (!clients.includes(c)) clients.push(c);
  return null;
}

test("a client replaced by a new userId disconnects, and the hooks follow the new one", async () => {
  serve();
  stubSocket();
  clients.length = 0;
  const app = (userId: string) => (
    <PingSpanProvider userId={userId} token={async () => "t"} onError={() => {}}>
      <Track />
      <ConnectionLabel />
    </PingSpanProvider>
  );
  const view = render(app("alice"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  view.rerender(app("bob"));
  await waitFor(() => expect(clients).toHaveLength(2));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  expect(clients[0]?.state).toBe("offline");
  expect(clients[1]?.state).toBe("connected");
});

test("a new store, as one opened again, makes a new client", async () => {
  serve();
  stubSocket();
  clients.length = 0;
  const app = (store: ChatStore) => (
    <PingSpanProvider userId="me" token={async () => "t"} store={store} onError={() => {}}>
      <Track />
    </PingSpanProvider>
  );
  const first = new MemoryStore();
  const view = render(app(first));
  view.rerender(app(first));
  expect(clients).toHaveLength(1);
  view.rerender(app(new MemoryStore()));
  await waitFor(() => expect(clients).toHaveLength(2));
});

let send: ReturnType<typeof useSendMessage> | undefined;
let markAllRead: ReturnType<typeof useMarkAllRead> | undefined;
function Sender() {
  send = useSendMessage("c1");
  markAllRead = useMarkAllRead();
  return null;
}

function Chats() {
  const { entries } = useSuspenseInbox();
  return <p>chats: {entries.length}</p>;
}

test("without a user, writes reject with signed_out and suspense hooks wait for one", async () => {
  serve();
  stubSocket();
  const app = (userId: string | null) => (
    <PingSpanProvider userId={userId} token={async () => "t"} onError={() => {}}>
      <Sender />
      <Suspense fallback={<p>waiting for a user</p>}>
        <Chats />
      </Suspense>
    </PingSpanProvider>
  );
  const view = render(app(null));
  expect(screen.getByText("waiting for a user")).toBeTruthy();
  await expect(send?.({ text: "hi" })).rejects.toMatchObject({ code: "signed_out" });
  await expect(markAllRead?.()).rejects.toMatchObject({ code: "signed_out" });
  view.rerender(app("me"));
  expect(await screen.findByText(/chats: \d+/)).toBeTruthy();
});

test("useChatClient suspends while the provider has no user", async () => {
  serve();
  stubSocket();
  owned = undefined;
  const app = (userId: string | null) => (
    <PingSpanProvider userId={userId} token={async () => "t"} onError={() => {}}>
      <Suspense fallback={<p>no user yet</p>}>
        <OwnedClient />
      </Suspense>
    </PingSpanProvider>
  );
  const view = render(app(null));
  expect(screen.getByText("no user yet")).toBeTruthy();
  expect(owned).toBeUndefined();
  view.rerender(app("me"));
  await waitFor(() => expect(owned).toBeDefined());
});

test("after a sign-out the provider has no user until userId changes, then the same user returns", async () => {
  serve();
  stubSocket();
  const app = (userId: string | null) => (
    <PingSpanProvider userId={userId} token={async () => "t"} onError={() => {}}>
      <SignOut />
      <ConnectionLabel />
    </PingSpanProvider>
  );
  const view = render(app("me"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  await act(async () => signOut());
  expect(await screen.findByText("conn: offline")).toBeTruthy();
  view.rerender(app(null));
  view.rerender(app("me"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
});

test("after a sign-out, another option changing makes no client for the user who left", async () => {
  serve();
  stubSocket();
  const app = (userId: string | null, deviceId: string) => (
    <PingSpanProvider
      userId={userId}
      token={async () => "t"}
      deviceId={deviceId}
      onError={() => {}}
    >
      <SignOut />
      <ConnectionLabel />
    </PingSpanProvider>
  );
  const view = render(app("me", "d1"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  await act(async () => signOut());
  expect(await screen.findByText("conn: offline")).toBeTruthy();
  view.rerender(app("me", "d2"));
  await act(async () => {});
  expect(screen.getByText("conn: offline")).toBeTruthy();
  view.rerender(app("you", "d2"));
  expect(await screen.findByText("conn: connected")).toBeTruthy();
});

test("signing out a client the provider already replaced still signs its plugins out", async () => {
  serve();
  stubSocket();
  const calls: string[] = [];
  const plugin = () => ({
    stop: () => calls.push("stop"),
    signOut: async () => {
      calls.push("plugin sign-out");
    },
  });
  const app = (userId: string | null) => (
    <PingSpanProvider userId={userId} token={async () => "t"} plugins={[plugin]} onError={() => {}}>
      <SignOut />
    </PingSpanProvider>
  );
  const view = render(app("me"));
  await act(async () => {});
  const signOutMe = signOut;
  view.rerender(app(null));
  expect(calls).toEqual(["stop"]);
  await act(async () => signOutMe());
  expect(calls).toEqual(["stop", "plugin sign-out"]);
});

test("signing out a client replaced by another user's leaves that user's plugins alone", async () => {
  serve();
  stubSocket();
  const calls: string[] = [];
  const plugin = (client: ChatClient) => {
    const user = client === clients[0] ? "first" : "second";
    return {
      stop: () => calls.push(`stop ${user}`),
      signOut: async () => {
        calls.push(`sign-out ${user}`);
      },
    };
  };
  clients.length = 0;
  const app = (userId: string) => (
    <PingSpanProvider userId={userId} token={async () => "t"} plugins={[plugin]} onError={() => {}}>
      <Track />
      <SignOut />
    </PingSpanProvider>
  );
  const view = render(app("me"));
  await act(async () => {});
  const signOutMe = signOut;
  view.rerender(app("you"));
  await act(async () => {});
  await act(async () => signOutMe());
  // The second user's registration already took the device's push token over: signing the
  // first one's push device out would invalidate it.
  expect(calls).toEqual(["stop first"]);
  expect(clients[0]?.signedOut).toBe(true);
  expect(clients[1]?.signedOut).toBe(false);
});

function PresenceTag({ userId, renders }: { userId: string; renders?: { count: number } }) {
  const presence = usePresence(userId);
  if (renders) renders.count++;
  const label = presence === undefined ? "unknown" : presence.online ? "online" : "offline";
  return (
    <p>
      {userId}: {label}
    </p>
  );
}

test("usePresence follows, updates per user, clears on eviction and switch-off, and unfollows on change", async () => {
  const followedLists: string[][] = [];
  let omitBob = false;
  const { sockets } = stubSocket({
    onFrame: (frame, socket) => {
      if (frame.op === "presence_sub") {
        const ids = (frame.d?.user_ids as string[] | undefined) ?? [];
        followedLists.push(ids);
        const data = ids
          .filter((id) => !(omitBob && id === "bob"))
          .map((id) => ({
            user_id: id,
            online: id === "bob",
            last_active_at: id === "bob" ? null : NOW,
          }));
        socket.reply(frame.ref, { data });
      }
    },
  });

  await act(async () => {
    void client.connect();
  });
  const carolRenders = { count: 0 };
  const view = render(
    <Shared>
      <PresenceTag userId="bob" />
      <PresenceTag userId="carol" renders={carolRenders} />
    </Shared>,
  );
  expect(await screen.findByText("bob: online")).toBeTruthy();
  expect(screen.getByText("carol: offline")).toBeTruthy();

  const carolBefore = carolRenders.count;
  await act(async () => {
    sockets[0]?.emit({
      op: "presence",
      d: { user_id: "bob", online: false, last_active_at: NOW },
    });
  });
  expect(await screen.findByText("bob: offline")).toBeTruthy();
  expect(carolRenders.count).toBe(carolBefore);

  // Eviction: Core drops "bob" from the next presence_sub reply ("cleared").
  omitBob = true;
  view.rerender(
    <Shared>
      <PresenceTag userId="bob" />
      <PresenceTag userId="carol" renders={carolRenders} />
      <PresenceTag userId="dave" />
    </Shared>,
  );
  expect(await screen.findByText("bob: unknown")).toBeTruthy();

  // Switch off clears remaining followed users.
  await act(async () => {
    sockets[0]?.emit({ op: "presence_switched", d: { enabled: false } });
  });
  expect(await screen.findByText("carol: unknown")).toBeTruthy();

  // Re-enabling follows again; changing prop unfollows "bob".
  omitBob = false;
  await act(async () => {
    sockets[0]?.emit({ op: "presence_switched", d: { enabled: true } });
  });
  expect(await screen.findByText("bob: online")).toBeTruthy();
  view.rerender(
    <Shared>
      <PresenceTag userId="erin" />
    </Shared>,
  );
  expect(await screen.findByText("erin: offline")).toBeTruthy();
  expect(followedLists.at(-1)).toEqual(["erin"]);
  view.unmount();
  await client.disconnect();
});

function ConnectionLabel() {
  return <p>conn: {useConnection()}</p>;
}

test("useConnection reports connection transitions", async () => {
  const { sockets } = stubSocket({ autoWelcome: false });
  render(
    <PingSpanProvider userId="me" token={async () => "t"} onError={() => {}}>
      <ConnectionLabel />
      <SignOut />
    </PingSpanProvider>,
  );
  expect(screen.getByText("conn: connecting")).toBeTruthy();
  await act(async () => {
    await Promise.resolve();
    sockets[0]?.welcome();
  });
  expect(await screen.findByText("conn: connected")).toBeTruthy();
  await act(async () => signOut());
  expect(await screen.findByText("conn: offline")).toBeTruthy();
});

interface StabilityReport {
  onReady(sample: {
    msg: ReturnType<typeof useMessages>;
    sel: { status: string; tag: string };
    arr: readonly string[];
    writes: unknown[];
  }): void;
  onSpeculativeB(): void;
}

function StabilityProbe({ tag, report }: { tag: string; report: StabilityReport }) {
  const msg = useMessages("c1");
  const convUnread = useUnreadCount("c1");
  const otherUnread = useUnreadCount("c2");
  const sel = useConversation("c1", { select: (s) => ({ status: s.status, tag }) });
  const arr = useConversation("c1", { select: (s) => [s.status] });
  const writes = [
    useSendMessage("c1"),
    useEditMessage("c1"),
    useDeleteMessage("c1"),
    useAddReaction("c1"),
    useRemoveReaction("c1"),
    useMarkRead("c1"),
    useMarkUnread("c1"),
    useMarkAllRead(),
    useOpenAttachment("c1"),
    useTypingSignal("c1"),
    useRetryWrite("c1"),
    useDiscardWrite("c1"),
    useSignOut(),
  ];
  if (tag === "b") {
    report.onSpeculativeB();
  } else if (msg.status === "ready") {
    report.onReady({ msg, sel, arr, writes });
  }
  return (
    <p>
      {msg.status} {convUnread}/{otherUnread} {sel.tag} {arr[0]}
    </p>
  );
}

function HangWhile({ promise }: { promise: Promise<void> | null }) {
  if (promise !== null) use(promise);
  return null;
}

function TransitionHarness({
  hangPromise,
  report,
  controls,
}: {
  hangPromise: Promise<void>;
  report: StabilityReport;
  controls: { triggerTab: (next: string) => void; bumpTick: () => void };
}) {
  const [tab, setTab] = useState("a");
  const [tick, setTick] = useState(0);
  controls.triggerTab = (next) => startTransition(() => setTab(next));
  controls.bumpTick = () => setTick((n) => n + 1);
  return (
    <div data-tick={tick}>
      <Suspense fallback={<p>loading</p>}>
        <StabilityProbe tag={tab} report={report} />
        <HangWhile promise={tab === "b" ? hangPromise : null} />
      </Suspense>
    </div>
  );
}

test("useMessages wrapper, useUnreadCount, inline selectors, write hooks, and concurrent transition cache stay stable", async () => {
  serve();
  const committedMessages: Array<ReturnType<typeof useMessages>> = [];
  const committedSelections: Array<{ status: string; tag: string }> = [];
  const committedArrays: Array<readonly string[]> = [];
  const committedWrites: Array<unknown[]> = [];
  let sawSpeculativeB = false;

  let resolveNever: () => void = () => {};
  const neverResolves = new Promise<void>((r) => (resolveNever = r));
  const controls = {
    triggerTab: (_next: string) => {},
    bumpTick: () => {},
  };
  const report: StabilityReport = {
    onReady: ({ msg, sel, arr, writes }) => {
      committedMessages.push(msg);
      committedSelections.push(sel);
      committedArrays.push(arr);
      committedWrites.push(writes);
    },
    onSpeculativeB: () => {
      sawSpeculativeB = true;
    },
  };

  const view = render(
    <PingSpanProvider client={client}>
      <TransitionHarness hangPromise={neverResolves} report={report} controls={controls} />
    </PingSpanProvider>,
  );
  expect(await screen.findByText("ready 3/0 a ready")).toBeTruthy();

  const beforeMsg = committedMessages.at(-1);
  const beforeSel = committedSelections.at(-1);
  const beforeArr = committedArrays.at(-1);
  const beforeWrites = committedWrites.at(-1);
  expect(beforeMsg).toBeDefined();
  expect(beforeSel).toBeDefined();
  expect(beforeArr).toBeDefined();
  expect(beforeWrites).toHaveLength(13);

  // Unrelated parent re-render keeps wrapper object, inline object/array selectors, and writes identical.
  await act(async () => {
    controls.bumpTick();
  });
  expect(committedMessages.at(-1)).toBe(beforeMsg);
  expect(committedSelections.at(-1)).toBe(beforeSel);
  expect(committedArrays.at(-1)).toBe(beforeArr);
  for (let i = 0; i < 10; i++) {
    expect(committedWrites.at(-1)?.[i]).toBe(beforeWrites?.[i]);
  }

  // Start a concurrent transition to tag="b" that suspends (and never commits), then revert it.
  await act(async () => {
    controls.triggerTab("b");
  });
  expect(sawSpeculativeB).toBe(true);
  expect(screen.getByText("ready 3/0 a ready")).toBeTruthy();

  await act(async () => {
    controls.triggerTab("a");
    controls.bumpTick();
  });
  // Committed selection for tag="a" must not have been clobbered by the aborted "b" transition.
  expect(committedSelections.at(-1)).toBe(beforeSel);
  expect(committedArrays.at(-1)).toBe(beforeArr);

  resolveNever();
  view.unmount();
});

class RetryBoundary extends Component<
  { onRetry(): void; children: ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    if (this.state.error !== null) {
      return (
        <button
          type="button"
          onClick={() => {
            this.props.onRetry();
            this.setState({ error: null });
          }}
        >
          retry boundary
        </button>
      );
    }
    return this.props.children;
  }
}

function SuspensePair() {
  const inbox = useSuspenseInbox();
  const conv = useSuspenseConversation("c1");
  return (
    <p>
      inbox:{inbox.entries.length} conv:{conv.status}
    </p>
  );
}

test("useSuspenseInbox and useSuspenseConversation throw on first failure and recover on boundary reset", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = true;
  serve();
  const served = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL) =>
    fail ? new Response("{}", { status: 400 }) : served(input),
  );

  await act(async () => {
    render(
      <RetryBoundary
        onRetry={() => {
          void client.inbox.start();
          void client.conversation("c1").state.start();
        }}
      >
        <Suspense fallback={<p>waiting</p>}>
          <SuspensePair />
        </Suspense>
      </RetryBoundary>,
      { wrapper: Shared },
    );
  });

  expect(await screen.findByText("retry boundary")).toBeTruthy();
  fail = false;
  await act(async () => {
    screen.getByText("retry boundary").click();
  });
  expect(await screen.findByText("inbox:1 conv:ready")).toBeTruthy();
});

function FetchOnTrigger({ trigger }: { trigger: number }) {
  const c = useChatClient();
  useEffect(() => {
    if (trigger > 0) void c.listConversations();
  }, [c, trigger]);
  return null;
}

test("PingSpanProvider falls back to an owned client when client is undefined alongside userId, and throws without either", async () => {
  stubSocket();
  const propsWithUndefinedClient = {
    client: undefined,
    userId: "me",
    token: async () => "t",
    apiUrl: "http://api.test/v1",
    wsUrl: "ws://ws.test/v1",
    onError: () => {},
  };
  const view = render(
    <PingSpanProvider {...(propsWithUndefinedClient as Parameters<typeof PingSpanProvider>[0])}>
      <OwnedClient />
    </PingSpanProvider>,
  );
  expect(owned).toBeInstanceOf(ChatClient);
  view.unmount();

  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(() => render(<PingSpanProvider client={undefined as never} />)).toThrow(
    /<PingSpanProvider> requires either a client or userId and token\./,
  );
});

test("updating token on PingSpanProvider is visible to a child useEffect in the same commit", async () => {
  stubSocket();
  const seenAuth: string[] = [];
  vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
    seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
    return new Response(JSON.stringify({ data: [], next_cursor: null }), {
      headers: { "content-type": "application/json" },
    });
  });

  const view = render(
    <PingSpanProvider
      userId="me"
      token={async () => "tok-1"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      onError={() => {}}
    >
      <FetchOnTrigger trigger={0} />
    </PingSpanProvider>,
  );
  await act(async () => {
    view.rerender(
      <PingSpanProvider
        userId="me"
        token={async () => "tok-2"}
        apiUrl="http://api.test/v1"
        wsUrl="ws://ws.test/v1"
        onError={() => {}}
      >
        <FetchOnTrigger trigger={1} />
      </PingSpanProvider>,
    );
  });
  expect(seenAuth).toEqual(["Bearer tok-2"]);
  view.unmount();
});

test("a suspense hook rendered after sign-out reads nothing for the signed-out user", async () => {
  serve();
  const served = globalThis.fetch;
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    paths.push(new URL(String(input)).pathname);
    return served(input);
  });
  await client.signOut();
  await act(async () => {
    render(
      <Suspense fallback={<p>waiting</p>}>
        <SuspenseList />
      </Suspense>,
      { wrapper: Shared },
    );
  });
  expect(screen.getByText("0 messages")).toBeTruthy();
  expect(paths).toEqual([]);
});

test("a sign-out whose store could not be cleared can be tried again", async () => {
  serve();
  stubSocket();
  let clears = 0;
  class FlakyStore extends MemoryStore {
    async clear() {
      clears++;
      if (clears === 1) throw new Error("disk busy");
      return super.clear();
    }
  }
  render(
    <PingSpanProvider
      userId="me"
      token={async () => "user-token"}
      apiUrl="http://api.test/v1"
      wsUrl="ws://ws.test/v1"
      store={new FlakyStore()}
      onError={() => {}}
    >
      <SignOut />
    </PingSpanProvider>,
  );
  await act(async () => {
    await expect(signOut()).rejects.toThrow("disk busy");
  });
  await act(async () => {
    await signOut();
  });
  expect(clears).toBe(2);
});

function LinkComposer({ text }: { text: string }) {
  const { url, lookup } = useLinkPreview(text);
  const shown =
    lookup?.status === "ready"
      ? (lookup.preview?.title ?? "no preview")
      : (lookup?.status ?? "none");
  return (
    <p>
      {url ?? "no link"}: {shown}
    </p>
  );
}

test("useLinkPreview looks up the composer's first link once the user paused, and only that one", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    const link = url.searchParams.get("url") ?? "";
    asked.push(link);
    return new Response(
      JSON.stringify({
        link_preview: {
          url: link,
          title: "A page",
          description: null,
          site_name: null,
          image: null,
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const { rerender } = render(
    <PingSpanProvider client={client}>
      <LinkComposer text="see https://example.com/a" />
    </PingSpanProvider>,
  );
  expect(screen.getByText("https://example.com/a: waiting")).toBeTruthy();
  rerender(
    <PingSpanProvider client={client}>
      <LinkComposer text="see https://example.com/ab." />
    </PingSpanProvider>,
  );
  expect(await screen.findByText("https://example.com/ab: A page")).toBeTruthy();
  expect(asked).toEqual(["https://example.com/ab"]);
  rerender(
    <PingSpanProvider client={client}>
      <LinkComposer text="no link now" />
    </PingSpanProvider>,
  );
  expect(screen.getByText("no link: none")).toBeTruthy();
});

/** A view-once photo the user opened `openedAgo` ms ago, in a window ending in `endsIn` ms. */
const openedPhoto = (openedAgo: number, endsIn: number, maxOpens = 1): Attachment => {
  const now = Date.now();
  return {
    id: "att_1",
    storage: "managed",
    fileId: "file_1",
    name: "photo.jpg",
    key: null,
    contentType: "image/jpeg",
    sizeBytes: 10,
    url: "",
    thumbnailUrl: "",
    expiresAt: null,
    width: 10,
    height: 10,
    durationMs: null,
    labels: [],
    view: {
      openSeconds: 10,
      maxOpens,
      expiresAt: null,
      state: "open",
      closedAt: null,
      openedBy: [
        {
          userId: "me",
          opens: 1,
          openedAt: new Date(now - openedAgo).toISOString(),
          windowEndsAt: new Date(now + endsIn).toISOString(),
          closedAt: null,
        },
      ],
    },
  };
};

function Viewer({ file }: { file: Attachment }) {
  const viewer = useAttachmentViewer(file);
  if (viewer === null) return <p>no policy</p>;
  return (
    <p>
      {viewer.windowEndsAt ? "showing" : "hidden"} {viewer.canOpen ? "openable" : "used"}
    </p>
  );
}

test("useAttachmentViewer redraws when the user's window and then its links end", async () => {
  // The test owns the clock: on a busy runner the real one drew "hidden used" and then
  // missed the links' end for 3 s, so the hook's timers and Date.now() move together here.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const me = new ChatClient({ token: "user-token", apiUrl: "http://api.test/v1", userId: "me" });
    // Opened 88.5 s ago with two opens: the window ends in 300 ms, its links 90 s after the
    // open (in 1.5 s).
    render(
      <PingSpanProvider client={me}>
        <Viewer file={openedPhoto(88_500, 300, 2)} />
      </PingSpanProvider>,
    );
    expect(screen.getByText("showing openable")).toBeTruthy();
    // Each state lasts until its own change: a redraw early or late fails here.
    await act(async () => vi.advanceTimersByTime(299));
    expect(screen.getByText("showing openable")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(1));
    // While the ended window's links last, an open would start nothing.
    expect(screen.getByText("hidden used")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(1_199));
    expect(screen.getByText("hidden used")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(1));
    expect(screen.getByText("hidden openable")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
