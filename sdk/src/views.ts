// SDK rows as the plain objects the registry's parts read: a row of
// `useMessages` as a MessageView, an inbox entry as a ConversationView. A part defines its
// own view type and never imports PingSpan; these functions build objects of the same
// shape, so a block passes them straight to the part. They hold no React, so they live
// here and @pingspan/react re-exports them.

import { attachmentViewer } from "./attachment-viewer.js";
import type { MessageItem } from "./conversation-state.js";
import type { InboxEntry } from "./inbox.js";
import { ownOf } from "./inbox-marks.js";
import { type AttachmentInput, isStreaming, type Message, type MessageParent } from "./types.js";

/** Who a user is, as your app shows them: PingSpan keeps no names of its own. */
export interface ViewUser {
  id: string;
  name: string;
  image?: string;
}

/** The shape of the registry's `MessageView`. */
export interface MessageView {
  id: string;
  text: string;
  mine: boolean;
  sender: ViewUser;
  createdAt: Date;
  status: "sending" | "sent" | "failed";
  editedAt?: Date;
  deleted: boolean;
  replyTo?: { id: string; senderName: string; text: string; deleted: boolean };
  attachments: {
    id: string;
    name: string;
    contentType: string;
    sizeBytes: number;
    url: string;
    thumbnailUrl?: string;
    /** A file with a view policy, as the signed-in user may open it now. */
    view?: AttachmentViewState;
  }[];
  reactions: { emoji: string; count: number; mine: boolean }[];
  seenBy: { id: string; name: string }[];
  /** An AI reply its agent is still writing. */
  streaming: boolean;
  /** How an AI reply ended early: stopped by someone, or cut off when its agent went quiet. */
  streamEnd?: "stopped" | "interrupted";
}

/**
 * Where the user stands with a file that has a view policy: `ready` to open a new window,
 * `open` in a window, `used` with no window to open now, `closed` closed or expired for
 * everyone. The sender is a member like the others: their own file is one more
 * window.
 */
export interface AttachmentViewState {
  state: "ready" | "open" | "used" | "closed";
  opensLeft: number;
}

export interface MessageViewOptions {
  /** The signed-in user, whose messages and reactions are `mine`. */
  userId: string | null;
  /**
   * Who a sender is. `null` is a message your server sent with no sender. Called for the
   * sender, the quoted message's sender and each member in `seenBy`.
   */
  user(id: string | null): ViewUser;
  /** The emoji to show for a reaction kind, such as `heart` to ❤️. Defaults to the kind. */
  emoji?(kind: string): string;
  /** The members whose latest read is this row: `useReadMarkers(id).get(item.key)`. */
  seenBy?: readonly string[];
  /**
   * The time a send still queued shows, and the time a file's view policy is read at:
   * defaults to now. Draw again at the earliest `attachmentViewer(...).changesAt`.
   */
  now?: Date;
}

/**
 * A row of `useMessages` as a `MessageView`. A queued or failed send has its row key as its
 * id; retry and discard it with `useRetryWrite` and `useDiscardWrite` by its
 * `clientMessageId`.
 */
export function toMessageView(item: MessageItem, options: MessageViewOptions): MessageView {
  const { userId, user } = options;
  const seenBy = (options.seenBy ?? []).map((id) => {
    const { name } = user(id);
    return { id, name };
  });
  if (item.kind === "local") {
    const { local } = item;
    return {
      id: item.key,
      text: local.text ?? "",
      mine: true,
      sender: user(userId),
      createdAt: options.now ?? new Date(),
      status: local.status === "failed" ? "failed" : "sending",
      deleted: false,
      replyTo: quoteView(local.parent, user),
      attachments: local.attachments.map((a, i) => inputView(a, `${item.key}:${i}`)),
      reactions: [],
      seenBy,
      streaming: false,
    };
  }
  const m = item.message;
  const deleted = m.deletedAt !== null;
  const now = (options.now ?? new Date()).getTime();
  const end = m.stream?.finishReason;
  return {
    id: m.id,
    text: m.text ?? "",
    mine: userId !== null && m.senderId === userId,
    sender: user(m.senderId),
    createdAt: new Date(m.createdAt),
    status:
      item.status === "failed"
        ? "failed"
        : item.status === "queued" || item.status === "sending"
          ? "sending"
          : "sent",
    editedAt: m.editedAt === null ? undefined : new Date(m.editedAt),
    deleted,
    replyTo: deleted ? undefined : quoteView(m.parent, user),
    attachments: deleted
      ? []
      : m.attachments.map((a) => ({
          id: a.id,
          name: a.name ?? a.key ?? a.id,
          contentType: a.contentType,
          sizeBytes: a.sizeBytes,
          url: a.url,
          // Empty while a file waits for its links (a view policy, a media file processing).
          thumbnailUrl: a.thumbnailUrl || undefined,
          ...(a.view === undefined ? {} : { view: viewStateOf(a, userId, now) }),
        })),
    reactions: deleted ? [] : reactionsOf(m, userId, options.emoji),
    seenBy,
    streaming: !deleted && isStreaming(m),
    streamEnd: !deleted && (end === "stopped" || end === "interrupted") ? end : undefined,
  };
}

function viewStateOf(
  a: Message["attachments"][number],
  userId: string | null,
  now: number,
): AttachmentViewState {
  const view = a.view;
  const viewer = userId === null ? null : attachmentViewer(a, userId, now);
  const opensLeft = viewer?.opensLeft ?? 0;
  const expired = view?.expiresAt != null && now >= Date.parse(view.expiresAt);
  if (view === undefined || view.state !== "open") return { state: "closed", opensLeft };
  // Expiry ends only a new window: one the member has open still shows until its end.
  if (viewer?.windowEndsAt) return { state: "open", opensLeft };
  if (expired) return { state: "closed", opensLeft };
  return { state: viewer?.canOpen ? "ready" : "used", opensLeft };
}

function quoteView(
  parent: MessageParent | null,
  user: MessageViewOptions["user"],
): MessageView["replyTo"] {
  // A parent the user may not see has nothing to show.
  if (parent === null || parent.unavailable) return undefined;
  return {
    id: parent.id,
    senderName: user(parent.senderId).name,
    text: parent.text ?? "",
    deleted: parent.deletedAt !== null,
  };
}

/**
 * One chip per emoji shown, in the order first added: kinds your `emoji` shows the same
 * share a chip, since a part tells its chips apart by their emoji.
 */
function reactionsOf(
  m: Message,
  userId: string | null,
  emoji: MessageViewOptions["emoji"],
): MessageView["reactions"] {
  const byEmoji = new Map<string, { emoji: string; count: number; mine: boolean }>();
  for (const r of m.reactions) {
    const shown = emoji ? emoji(r.kind) : r.kind;
    const chip = byEmoji.get(shown) ?? { emoji: shown, count: 0, mine: false };
    chip.count += 1;
    if (r.userId === userId) chip.mine = true;
    byEmoji.set(shown, chip);
  }
  return [...byEmoji.values()];
}

/** A file of a send not stored yet, from what the send was given. */
function inputView(a: AttachmentInput, id: string): MessageView["attachments"][number] {
  const url = "url" in a ? a.url : "file" in a ? a.file.uri : "";
  return {
    id,
    name: ("name" in a && a.name) || url.split("/").pop() || "file",
    contentType: ("contentType" in a && a.contentType) || "",
    sizeBytes: "sizeBytes" in a ? a.sizeBytes : 0,
    url,
    thumbnailUrl: "thumbnailUrl" in a ? (a.thumbnailUrl ?? undefined) : undefined,
  };
}

/** The shape of the registry's `ConversationView`: one row of a conversation list. */
export interface ConversationView {
  id: string;
  /** A group's name, or the other member's name in a direct conversation. */
  title: string;
  /** The other member's picture in a direct conversation. */
  image?: string;
  /** The other member's presence in a direct conversation, when `presence` was given. */
  presence?: "online" | "offline";
  lastActivityAt: Date;
  /** The latest message, or a send of yours still on its way; absent with no message yet. */
  preview?: ConversationPreview;
  unreadCount: number;
  mentionCount: number;
  /** Something is unread, or the user marked the conversation unread. */
  unread: boolean;
  muted: boolean;
  /** A message request waiting for the user to accept it. */
  request: boolean;
  state: "active" | "frozen" | "archived" | "deleted";
}

/** The message a conversation row shows under its title. */
export interface ConversationPreview {
  /** Empty for a message with only files, or a custom one with no text. */
  text: string;
  /** Who sent it, in a group; absent in a direct conversation, for yours, and for your server's. */
  senderName?: string;
  mine: boolean;
  status: "sending" | "sent" | "failed";
  deleted: boolean;
  /** How many files it carries. */
  files: number;
}

export interface ConversationViewOptions {
  /** The signed-in user, whose messages are `mine`. */
  userId: string | null;
  /** Who a user is: names the other member of a direct conversation and group senders. */
  user(id: string | null): ViewUser;
  /** Whether a user is online now, such as from `usePresence`; leave it out to show none. */
  presence?(userId: string): boolean | undefined;
  /** When a mute counts as over: defaults to now. */
  now?: Date;
}

/** An inbox entry (`useInbox().entries`) as a `ConversationView`. */
export function toConversationView(
  entry: InboxEntry,
  options: ConversationViewOptions,
): ConversationView {
  const { userId, user } = options;
  const c = entry.conversation;
  const own = ownOf(c.members);
  const others = c.members.filter((m) => m !== own && m.userId !== userId);
  const direct = c.type === "direct";
  const peer = direct ? others[0] : undefined;
  const peerUser = peer === undefined ? undefined : user(peer.userId);
  const online = peer === undefined ? undefined : options.presence?.(peer.userId);
  const unreadCount = own?.unreadCount ?? 0;
  const now = (options.now ?? new Date()).getTime();
  return {
    id: c.id,
    title: direct
      ? (peerUser?.name ?? "")
      : (c.name ?? others.map((m) => user(m.userId).name).join(", ")),
    image: peerUser?.image,
    presence: online === undefined ? undefined : online ? "online" : "offline",
    lastActivityAt: new Date(entry.lastActivityAt),
    preview: previewOf(entry, direct, options),
    unreadCount,
    mentionCount: own?.mentionCount ?? 0,
    unread: unreadCount > 0 || (own?.unreadFromSeq ?? null) !== null,
    muted: own?.mutedUntil != null && Date.parse(own.mutedUntil) > now,
    request: own?.status === "pending",
    state: c.state,
  };
}

function previewOf(
  entry: InboxEntry,
  direct: boolean,
  { userId, user }: ConversationViewOptions,
): ConversationPreview | undefined {
  const { pending } = entry;
  if (pending !== undefined) {
    return {
      text: pending.text ?? "",
      mine: true,
      status: pending.status === "failed" ? "failed" : "sending",
      deleted: false,
      files: pending.attachments.length,
    };
  }
  const m = entry.conversation.lastMessage;
  if (m === null) return undefined;
  const mine = userId !== null && m.senderId === userId;
  const deleted = m.deletedAt !== null;
  return {
    text: deleted ? "" : (m.text ?? ""),
    senderName: direct || mine || m.senderId === null ? undefined : user(m.senderId).name,
    mine,
    status: "sent",
    deleted,
    files: deleted ? 0 : m.attachments.length,
  };
}
