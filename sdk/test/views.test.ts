// toMessageView and toConversationView: SDK rows as the registry parts' view models.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
// Through the build: the source imports its siblings by their .js names.
import type { LocalMessage } from "../dist/esm/client.js";
import type { MessageItem } from "../dist/esm/conversation-state.js";
import type { InboxEntry } from "../dist/esm/inbox.js";
import type { Conversation, Member, Message } from "../dist/esm/types.js";
import { toConversationView, toMessageView } from "../dist/esm/views.js";

const NAMES: Record<string, string> = { me: "Me", maya: "Maya", bo: "Bo" };
const user = (id: string | null) => ({
  id: id ?? "system",
  name: id ? (NAMES[id] ?? id) : "PingSpan",
});

function stored(extra: Partial<Message> = {}, status: "sent" | "failed" = "sent"): MessageItem {
  const message: Message = {
    id: "m1",
    conversationId: "c1",
    seq: 1,
    version: 1,
    clientMessageId: "cm1",
    senderId: "maya",
    type: "text",
    customType: null,
    text: "Hi https://a.test",
    attachments: [],
    parentMessageId: null,
    parent: null,
    metadata: {},
    mentionedUserIds: [],
    mentionAll: false,
    silent: false,
    moderation: "allowed",
    moderationSkipped: false,
    createdAt: "2026-12-16T18:04:00.000Z",
    editedAt: null,
    deletedAt: null,
    reactions: [],
    linkPreview: null,
    stream: null,
    ...extra,
  };
  return { kind: "stored", key: "k1", message, status };
}

describe("toMessageView", () => {
  it("maps a stored message, its sender, reactions per kind and who saw it", () => {
    const view = toMessageView(
      stored({
        editedAt: "2026-12-16T18:05:00.000Z",
        reactions: [
          { kind: "heart", userId: "bo", createdAt: "x" },
          { kind: "party", userId: "me", createdAt: "x" },
          { kind: "heart", userId: "me", createdAt: "x" },
        ],
      }),
      { userId: "me", user, emoji: (k) => (k === "heart" ? "❤️" : k), seenBy: ["bo"] },
    );
    assert.partialDeepStrictEqual(view, {
      id: "m1",
      text: "Hi https://a.test",
      mine: false,
      sender: { id: "maya", name: "Maya" },
      status: "sent",
      deleted: false,
    });
    // Arrays whole: a partial match would let extra chips or members through.
    assert.deepEqual(view.reactions, [
      { emoji: "❤️", count: 2, mine: true },
      { emoji: "party", count: 1, mine: true },
    ]);
    assert.deepEqual(view.seenBy, [{ id: "bo", name: "Bo" }]);
    assert.equal(view.createdAt.toISOString(), "2026-12-16T18:04:00.000Z");
    assert.equal(view.editedAt?.toISOString(), "2026-12-16T18:05:00.000Z");
  });

  it("puts kinds shown as the same emoji on one chip", () => {
    const view = toMessageView(
      stored({
        reactions: [
          { kind: "fire", userId: "bo", createdAt: "x" },
          { kind: "flame", userId: "me", createdAt: "x" },
        ],
      }),
      { userId: "me", user, emoji: () => "🔥" },
    );
    assert.deepEqual(view.reactions, [{ emoji: "🔥", count: 2, mine: true }]);
  });

  it("quotes a parent the user may see, and leaves an unavailable one out", () => {
    const parent = {
      id: "p",
      unavailable: false as const,
      seq: 0,
      version: 1,
      senderId: "me",
      type: "text" as const,
      customType: null,
      text: null,
      attachments: [],
      createdAt: "x",
      editedAt: null,
      deletedAt: "x",
      moderation: "allowed" as const,
    };
    assert.deepEqual(toMessageView(stored({ parent }), { userId: "me", user }).replyTo, {
      id: "p",
      senderName: "Me",
      text: "",
      deleted: true,
    });
    assert.equal(
      toMessageView(stored({ parent: { id: "p", unavailable: true } }), { userId: "me", user })
        .replyTo,
      undefined,
    );
  });

  it("empties a deleted message", () => {
    const view = toMessageView(
      stored({
        senderId: "me",
        text: null,
        deletedAt: "2026-12-16T19:00:00.000Z",
        reactions: [{ kind: "heart", userId: "bo", createdAt: "x" }],
      }),
      { userId: "me", user },
    );
    assert.partialDeepStrictEqual(view, { mine: true, deleted: true, text: "" });
    // Whole: a partial match takes [] as matching any array.
    assert.deepEqual(view.attachments, []);
    assert.deepEqual(view.reactions, []);
  });

  it("shows a queued send as sending and a failed one as failed, by its row key", () => {
    const local = {
      clientMessageId: "cm9",
      conversationId: "c1",
      text: "On my way",
      attachments: [
        { file: { uri: "blob:x/photo" }, name: "photo.jpg", contentType: "image/jpeg" },
      ],
      parentMessageId: null,
      parent: null,
      mentionedUserIds: [],
      mentionAll: false,
      metadata: {},
      customType: null,
      status: "sending",
      error: null,
      afterSeq: null,
    } satisfies LocalMessage;
    const now = new Date("2026-12-16T20:00:00Z");
    const sending = toMessageView(
      { kind: "local", key: "cm9", local, status: "sending" },
      { userId: "me", user, now },
    );
    assert.partialDeepStrictEqual(sending, {
      id: "cm9",
      mine: true,
      sender: { name: "Me" },
      status: "sending",
      createdAt: now,
    });
    assert.equal(sending.attachments.length, 1);
    assert.partialDeepStrictEqual(sending.attachments[0], {
      name: "photo.jpg",
      contentType: "image/jpeg",
      url: "blob:x/photo",
    });
    const failed = toMessageView(
      { kind: "local", key: "cm9", local: { ...local, status: "failed" }, status: "failed" },
      { userId: "me", user },
    );
    assert.equal(failed.status, "failed");
  });

  it("marks an AI reply streaming until it ends, and says how it ended early", () => {
    const view = (stream: Message["stream"], extra: Partial<Message> = {}) =>
      toMessageView(stored({ stream, ...extra }), { userId: "me", user });
    assert.partialDeepStrictEqual(view({ state: "streaming", finishReason: null }), {
      streaming: true,
      streamEnd: undefined,
    });
    assert.partialDeepStrictEqual(view({ state: "done", finishReason: "done" }), {
      streaming: false,
      streamEnd: undefined,
    });
    assert.equal(view({ state: "done", finishReason: "stopped" }).streamEnd, "stopped");
    assert.equal(view({ state: "done", finishReason: "interrupted" }).streamEnd, "interrupted");
    // A refused reply is gone, and a deleted one shows no stream.
    assert.equal(view({ state: "done", finishReason: "rejected" }).streamEnd, undefined);
    assert.partialDeepStrictEqual(
      view({ state: "streaming", finishReason: null }, { deletedAt: "2026-12-16T19:00:00.000Z" }),
      { streaming: false, streamEnd: undefined },
    );
    assert.equal(view(null).streaming, false);
  });

  it("reads a view-policy file as the user may open it now", () => {
    const now = Date.parse("2026-12-16T20:00:00.000Z");
    const at = (ms: number) => new Date(now + ms).toISOString();
    const file = (view: Partial<NonNullable<Message["attachments"][number]["view"]>>) =>
      ({
        id: "a1",
        storage: "managed",
        fileId: "f1",
        name: "p.jpg",
        key: null,
        contentType: "image/jpeg",
        sizeBytes: 9,
        url: "",
        thumbnailUrl: null,
        expiresAt: null,
        width: null,
        height: null,
        durationMs: null,
        view: {
          openSeconds: 10,
          maxOpens: 1,
          expiresAt: at(86_400_000),
          state: "open",
          closedAt: null,
          openedBy: [],
          ...view,
        },
      }) as Message["attachments"][number];
    const stateOf = (a: Message["attachments"][number]) =>
      toMessageView(stored({ attachments: [a] }), { userId: "me", user, now: new Date(now) })
        .attachments[0]?.view;
    assert.deepEqual(stateOf(file({})), { state: "ready", opensLeft: 1 });
    const opened = { userId: "me", opens: 1, openedAt: at(-2_000), closedAt: null };
    assert.deepEqual(stateOf(file({ openedBy: [{ ...opened, windowEndsAt: at(8_000) }] })), {
      state: "open",
      opensLeft: 0,
    });
    assert.deepEqual(
      stateOf(
        file({ openedBy: [{ ...opened, openedAt: at(-600_000), windowEndsAt: at(-590_000) }] }),
      ),
      { state: "used", opensLeft: 0 },
    );
    assert.equal(stateOf(file({ state: "closed", closedAt: at(-1) }))?.state, "closed");
    assert.equal(stateOf(file({ expiresAt: at(-1) }))?.state, "closed");
    assert.equal(
      stateOf(file({ expiresAt: at(-1), openedBy: [{ ...opened, windowEndsAt: at(8_000) }] }))
        ?.state,
      "open",
    );
    // The sender is a member like the others: their own file is one more window.
    const sent = (a: Message["attachments"][number]) =>
      toMessageView(stored({ senderId: "me", attachments: [a] }), {
        userId: "me",
        user,
        now: new Date(now),
      }).attachments[0]?.view;
    assert.deepEqual(sent(file({ maxOpens: 2 })), { state: "ready", opensLeft: 2 });
    assert.deepEqual(sent(file({ openedBy: [{ ...opened, windowEndsAt: at(8_000) }] })), {
      state: "open",
      opensLeft: 0,
    });
    assert.equal(sent(file({ expiresAt: at(-1) }))?.state, "closed");
    const plain = toMessageView(stored({ attachments: [{ ...file({}), view: undefined }] }), {
      userId: "me",
      user,
    });
    assert.equal(plain.attachments[0]?.view, undefined);
  });
});

function member(userId: string, own: Partial<Member> | null = null): Member {
  // Only your own member carries counts (ownOf finds it by them).
  return {
    userId,
    role: "member",
    send: null,
    status: "accepted",
    readSeq: 0,
    deliveredSeq: 0,
    mutedUntil: null,
    hidden: own === null ? null : false,
    unreadCount: own === null ? null : 0,
    mentionCount: own === null ? null : 0,
    unreadFromSeq: null,
    notify: null,
    joinedAt: "x",
    ...own,
  };
}

function entry(c: Partial<Conversation>, extra: Partial<InboxEntry> = {}): InboxEntry {
  const conversation: Conversation = {
    id: "c1",
    type: "direct",
    name: null,
    history: null,
    send: null,
    state: "active",
    frozenReason: null,
    expiresAt: null,
    key: null,
    members: [member("me", {}), member("maya")],
    requestMessageLimit: null,
    lastSeq: 1,
    version: 1,
    lastMessage: (stored({ text: "See you" }) as { message: Message }).message,
    metadata: {},
    createdAt: "x",
    updatedAt: "x",
    ...c,
  };
  return { conversation, inboxSeq: 1, lastActivityAt: "2026-12-16T18:04:00.000Z", ...extra };
}

const people = (id: string | null) => ({
  id: id ?? "system",
  name: id ? (NAMES[id] ?? id) : "PingSpan",
  image: id === "maya" ? "https://img.test/maya.png" : undefined,
});

describe("toConversationView", () => {
  it("titles a direct conversation by the other member, with their picture and presence", () => {
    const view = toConversationView(entry({}), {
      userId: "me",
      user: people,
      presence: (id) => id === "maya",
    });
    assert.deepEqual(view, {
      id: "c1",
      title: "Maya",
      image: "https://img.test/maya.png",
      presence: "online",
      lastActivityAt: new Date("2026-12-16T18:04:00.000Z"),
      preview: {
        text: "See you",
        senderName: undefined,
        mine: false,
        status: "sent",
        deleted: false,
        files: 0,
      },
      unreadCount: 0,
      mentionCount: 0,
      unread: false,
      muted: false,
      request: false,
      state: "active",
    });
  });

  it("titles a group by its name, or its other members, and names group senders", () => {
    const members = [member("me", {}), member("maya"), member("bo")];
    const named = toConversationView(entry({ type: "group", name: "Book club", members }), {
      userId: "me",
      user: people,
    });
    assert.equal(named.title, "Book club");
    assert.equal(named.image, undefined);
    assert.equal(named.presence, undefined);
    assert.equal(named.preview?.senderName, "Maya");
    const unnamed = toConversationView(entry({ type: "group", members }), {
      userId: "me",
      user: people,
    });
    assert.equal(unnamed.title, "Maya, Bo");
  });

  it("counts unread and mentions, and shows a conversation marked unread with no count", () => {
    const counted = toConversationView(
      entry({ members: [member("me", { unreadCount: 3, mentionCount: 1 }), member("maya")] }),
      { userId: "me", user: people },
    );
    assert.equal(counted.unreadCount, 3);
    assert.equal(counted.mentionCount, 1);
    assert.equal(counted.unread, true);
    const marked = toConversationView(
      entry({ members: [member("me", { unreadFromSeq: 1 }), member("maya")] }),
      { userId: "me", user: people },
    );
    assert.equal(marked.unreadCount, 0);
    assert.equal(marked.unread, true);
  });

  it("is muted only until the mute ends, and a request while the user has not accepted", () => {
    const now = new Date("2026-12-16T20:00:00Z");
    const muted = (mutedUntil: string) =>
      toConversationView(entry({ members: [member("me", { mutedUntil }), member("maya")] }), {
        userId: "me",
        user: people,
        now,
      }).muted;
    assert.equal(muted("2026-12-16T21:00:00Z"), true);
    assert.equal(muted("2026-12-16T19:00:00Z"), false);
    const request = toConversationView(
      entry({ members: [member("me", { status: "pending" }), member("maya")] }),
      { userId: "me", user: people },
    );
    assert.equal(request.request, true);
  });

  it("previews a send of yours on its way, a deleted message, files, and nothing", () => {
    const pending = toConversationView(
      entry(
        {},
        {
          pending: {
            clientMessageId: "cm9",
            conversationId: "c1",
            text: null,
            attachments: [{ url: "https://a.test/1.jpg" }, { url: "https://a.test/2.jpg" }],
            parentMessageId: null,
            parent: null,
            mentionedUserIds: [],
            mentionAll: false,
            metadata: {},
            customType: null,
            status: "failed",
            error: null,
            afterSeq: null,
          } as LocalMessage,
        },
      ),
      { userId: "me", user: people },
    ).preview;
    assert.deepEqual(pending, { text: "", mine: true, status: "failed", deleted: false, files: 2 });
    const deleted = toConversationView(
      entry({
        lastMessage: (stored({ senderId: "me", deletedAt: "x" }) as { message: Message }).message,
      }),
      { userId: "me", user: people },
    ).preview;
    assert.deepEqual(deleted, {
      text: "",
      senderName: undefined,
      mine: true,
      status: "sent",
      deleted: true,
      files: 0,
    });
    assert.equal(
      toConversationView(entry({ lastMessage: null }), { userId: "me", user: people }).preview,
      undefined,
    );
  });
});
