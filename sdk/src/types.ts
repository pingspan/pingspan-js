// Public SDK types (camelCase) and mappers from the generated wire types (snake_case).
import { ChatError } from "./errors.js";
import type { components } from "./gen/openapi.js";
import type { RequestPolicy } from "./http.js";
import { uuidv4 } from "./uuid.js";

type S = components["schemas"];
export type WireMessage = S["Message"];
export type WireConversation = S["Conversation"];
export type WireUser = S["User"];
type WireMessagePage = S["MessagePage"];
type WireConversationEventPage = S["ConversationEventPage"];
type WireMember = S["Member"];

export interface Message {
  id: string;
  conversationId: string;
  /**
   * Strictly increasing within a conversation, and gap-free except for messages a
   * moderation hook shadowed, which only their sender sees.
   */
  seq: number;
  /**
   * The conversation's change version of the message's latest change: its send, its
   * latest edit or reaction change, or its delete. Keep the message with the highest
   * version you have.
   */
  version: number;
  clientMessageId: string;
  senderId: string | null;
  /**
   * `attachment` when the message has attachments, with or without text; `custom` when it
   * has a `customType` and only metadata, so its text is null. Show a type you do not know
   * by its text, or skip it when it has none.
   */
  type: WireMessage["type"];
  /**
   * What the message is in your app, such as `flight_options`, as its sender set it, or
   * null. Show it your own way; its content is in `metadata`. A message the
   * device's store kept from an SDK version before custom types lacks it: read that as null.
   */
  customType: string | null;
  text: string | null;
  attachments: Attachment[];
  /** The id of the message this one replies to, or null. */
  parentMessageId: string | null;
  /**
   * The message this one replies to, as you may see it, so a reply shows its quote however
   * old the parent is: a summary, `{ id, unavailable: true }` when you may not
   * see the parent, or null when the message replies to nothing or is deleted (and from a
   * server before quotes). `handle.state` keeps it current from the parent's own changes.
   */
  parent: MessageParent | null;
  metadata: Record<string, unknown>;
  /**
   * The members the message mentions, as sent and fixed at send time: an edit keeps them.
   * Your app decides how the text shows them, such as `@bob`.
   */
  mentionedUserIds: string[];
  /** Whether the message mentions every member, like `@everyone`. */
  mentionAll: boolean;
  /**
   * True when your server sent it silent: it adds to no member's unread or mention count,
   * so show it without raising a badge.
   */
  silent: boolean;
  moderation: WireMessage["moderation"];
  /**
   * True when the pre-send hook gave no decision and its fail mode delivered the message
   * anyway. Show or hide such messages as your app's policy says.
   */
  moderationSkipped: boolean;
  createdAt: string;
  /** When the message was last edited, or null. */
  editedAt: string | null;
  /**
   * When the message was deleted for everyone, or null. A deleted message is a tombstone:
   * its text is null, and its attachments, metadata and reactions are empty.
   */
  deletedAt: string | null;
  /** The members' reactions, in the order they were added. */
  reactions: Reaction[];
  /**
   * The preview of the first https link of the text, or null. PingSpan fetched
   * the page, so no member's device contacted the site. When the page was not fetched
   * yet at the send, it comes later as `message.updated` with this set. Null when the
   * text has no https link, the page gave nothing to show, the send set
   * `skipLinkPreview`, the environment has link previews off, or the preview was removed.
   */
  linkPreview: LinkPreview | null;
  /**
   * An AI reply's stream, null on any other message. While `state` is
   * `streaming` the agent is still writing it: `handle.state` shows its text so far in
   * `text` and keeps it current from `message.delta` frames, and a member may stop it.
   * Once `done`, `finishReason` says how it ended and `text` is what was stored. A message
   * the device's store kept from an SDK version before AI replies lacks it: read that as
   * null.
   */
  stream: MessageStream | null;
}

/** What an agent is doing for its reply. New values may come: show one you do not know as working. */
export type AgentState = S["AgentState"];

/** An AI reply's stream. */
export interface MessageStream {
  /** `streaming` while the agent writes it, `done` once it ended. New values may come. */
  state: S["MessageStream"]["state"];
  /**
   * How it ended, null while it streams: `done` (its server finished it), `stopped` (a
   * member or its server stopped it, or the agent left), `interrupted` (its server went
   * quiet for 30 seconds or away) or `rejected` (the pre-send hook refused it). New values
   * may come.
   */
  finishReason: S["MessageStream"]["finish_reason"];
}

/**
 * What the agent writing a reply is doing now, live only, like typing: `thinking`, using a
 * `tool` (with its `label`, such as "Searching flights"), `writing`, or hit an `error`.
 */
export interface AgentStatus {
  conversationId: string;
  /** The reply's message. */
  messageId: string;
  /** The agent's user id. */
  userId: string;
  state: AgentState;
  /** The tool's label for `tool`, else null. */
  label: string | null;
}

/**
 * Text an AI reply grew by: `text` starts at `offset`, counted in Unicode code points (not
 * UTF-16 units, so not JavaScript's `length`). The client already trimmed what it held, so
 * deltas join without overlap; one from offset 0 replaces the text, as after a sync.
 */
export interface MessageDelta {
  conversationId: string;
  messageId: string;
  offset: number;
  text: string;
}

/** Whether `m` is an AI reply its agent is still writing. */
export const isStreaming = (m: Pick<Message, "stream">): boolean => m.stream?.state === "streaming";

/**
 * The id of the AI reply in message `m`, for getReply or stopReply: `rpl_` and the
 * conversation's and the message's ids without their prefixes.
 */
export const replyIdOf = (m: Pick<Message, "conversationId" | "id">): string =>
  `rpl_${unprefixed(m.conversationId)}${unprefixed(m.id)}`;

const unprefixed = (id: string): string => id.slice(id.indexOf("_") + 1);

/**
 * The message a reply quotes: a summary of it, or `unavailable` when you may not see it,
 * such as another member's shadowed message or one from before you joined a group. Tell
 * them apart by `unavailable`.
 */
export type MessageParent = QuotedMessage | UnavailableParent;

/**
 * A summary of the message a reply quotes: enough to show the quote. A deleted parent has
 * `deletedAt` set, its text null and no attachments. Its attachments are signed links like
 * the parent's own, with their labels, so a labelled image can be blurred in the quote too.
 */
export interface QuotedMessage {
  id: string;
  unavailable: false;
  seq: number;
  /** The parent's version: of two summaries of the same parent, the higher is newer. */
  version: number;
  senderId: string | null;
  type: WireMessage["type"];
  /** The parent's `customType`, so the quote of a custom message can name what it was. */
  customType: string | null;
  /** The parent's text cut to its first 300 characters; null when it has none or was deleted. */
  text: string | null;
  attachments: Attachment[];
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  moderation: WireMessage["moderation"];
}

/** The parent of a reply you may not see: show that the quoted message is unavailable. */
export interface UnavailableParent {
  id: string;
  unavailable: true;
}

/** What a web page says about itself: its Open Graph tags, Twitter card or title. */
export interface LinkPreview {
  /** The link as it appears in the text. */
  url: string;
  title: string | null;
  description: string | null;
  siteName: string | null;
  /**
   * The page's image as a WebP of at most 512 px on its longest side, stored by PingSpan,
   * or null. PingSpan keeps it 90 days after it fetched it; after that it is null.
   */
  image: LinkPreviewImage | null;
}

export interface LinkPreviewImage {
  /** A signed link to the WebP, valid until `expiresAt`; read the message again for a new one. */
  url: string;
  width: number;
  height: number;
  expiresAt: string;
}

/** A member's reaction to a message: `kind` is your app's name for it, such as `heart`. */
export interface Reaction {
  kind: string;
  /** The member who reacted. */
  userId: string;
  createdAt: string;
}

/** A reaction added to or removed from a message, with the message after the change. */
export interface ReactionChange {
  message: Message;
  reaction: Reaction;
}

/** A message's latest change in the change feed, with the message as it is now. */
export interface ConversationEvent {
  version: number;
  /**
   * `message.created`, `message.updated` (an edit or a reaction change) or
   * `message.deleted`. New kinds may come: skip one you do not know.
   */
  kind: S["ConversationEvent"]["kind"];
  message: Message;
  createdAt: string;
}

export interface ConversationEventPage {
  data: ConversationEvent[];
  hasMore: boolean;
  /**
   * The conversation's version when the page was read. With hasMore false, the page holds
   * every change you may see up to it.
   */
  version: number;
}

/**
 * A file attached to a message. `external` files live in your own storage; `managed` files
 * were uploaded to PingSpan (`upload()`); `cloudflare_images` and `cloudflare_stream` files
 * are in your own media service, named by `key`. The `url` and `thumbnailUrl`
 * of managed and media service files are signed links that work until `expiresAt`, a day
 * after the message was read unless the environment signs shorter links
 * (`attachmentLinkTtlSeconds`); a Stream video's last at most just under 24 hours.
 */
export interface Attachment {
  id: string;
  storage: S["Attachment"]["storage"];
  /** The managed file's id; null for an external attachment. */
  fileId: string | null;
  /** The managed file's name, as uploaded; null for an external attachment. */
  name: string | null;
  key: string | null;
  contentType: string;
  sizeBytes: number;
  /**
   * For a managed file, a signed link valid until `expiresAt`. Opened in a browser it
   * downloads the file under its name; an `img`, `video` or `audio` element shows a
   * common image, video or audio type. For a Cloudflare Images file, its variant's signed
   * link; for a Stream video, its signed HLS manifest (`.m3u8`). An empty string while the
   * environment has no keys for the media service.
   */
  url: string;
  /**
   * A managed image's WebP preview, longest side 512 px; an Images file's thumbnail
   * variant; a Stream video's thumbnail. Null when it has none.
   */
  thumbnailUrl: string | null;
  /**
   * A Cloudflare Images file's named sizes: the signed link of each size the environment's
   * Images settings name (`mediaServices.put({ variants })`), under the size's name, valid
   * until `expiresAt` like `url`. Empty when none is named or `url` is empty; absent on
   * every other file.
   */
  variants?: Readonly<Record<string, string>>;
  /**
   * When a managed or media service file's links stop working; null for an external
   * attachment, or for a media service file while the environment has no keys for it.
   */
  expiresAt: string | null;
  /** In pixels. A managed file has width and height exactly when it has a preview. */
  width: number | null;
  height: number | null;
  durationMs: number | null;
  /**
   * Your app's labels for the file, such as `nudity` or `spoiler`, which your pre-send
   * hook or your server set; empty when it has none. PingSpan gives them no
   * meaning: your app decides what each does, such as blurring the file until tapped.
   */
  labels: string[];
  /**
   * The file's view policy and who opened it, the same for every member;
   * absent when it has none. While it is present a member's `url` and `thumbnailUrl` are
   * empty strings and `expiresAt` is null: open the file with
   * `conversation.openAttachment()` to get its links for one window, and
   * `attachmentViewer()` to know whether the signed-in user may. The sender's own reads
   * keep their links when the environment's `viewPolicySenderAccess` is `full`.
   */
  view?: AttachmentView;
  /**
   * A Cloudflare Images or Stream file still `processing` in your service, or `failed`
   * there; absent once it is ready. While present, `url` and
   * `thumbnailUrl` are empty strings and `expiresAt` is null: draw a placeholder until a
   * `message.updated` event brings the ready file.
   */
  state?: Exclude<MediaFileState, "ready">;
}

/**
 * Who may see a file and for how long: each member opens it in a window of
 * `openSeconds` from each open, `maxOpens` times (1 is view once), until it closes.
 */
export interface ViewPolicy {
  /** How long a member's window lasts from each open, 1 to 600 seconds. */
  openSeconds: number;
  /** How many windows each member may open, 1 to 3. Default 1: view once. */
  maxOpens?: number;
  /**
   * When the file closes after the send, opened or not, 60 seconds to 30 days. Default
   * 14 days.
   */
  expiresAfterSeconds?: number;
}

/** One member's opens of a file with a view policy. */
export interface AttachmentOpener {
  userId: string;
  /** How many windows this member opened. */
  opens: number;
  /** The start of their latest window. */
  openedAt: string;
  /** The end of their latest window; the time they closed it if they closed it early. */
  windowEndsAt: string;
  /** When they closed their latest window with `closeAttachment()`; null otherwise. */
  closedAt: string | null;
}

/** A file's view policy as members read it, with who opened it. */
export interface AttachmentView {
  openSeconds: number;
  maxOpens: number;
  /** When it closes whether opened or not. */
  expiresAt: string | null;
  /** `closed` once nobody may open it again. New values may be added. */
  state: S["AttachmentView"]["state"];
  /** When it closed; null while open. */
  closedAt: string | null;
  openedBy: AttachmentOpener[];
}

/** The links of one open of a file (`conversation.openAttachment()`). */
export interface OpenedAttachment {
  /** The file's signed link; an empty string while the environment cannot sign it. */
  url: string;
  thumbnailUrl: string | null;
  /** A Cloudflare Images file's named sizes, as an attachment's `variants`. */
  variants?: Readonly<Record<string, string>>;
  /** When `url` and `thumbnailUrl` stop working, at least 90 seconds after the open. */
  expiresAt: string | null;
  /** The end of the member's window; null for the server or a file with no policy. */
  windowEndsAt: string | null;
  /** How many more windows the member may open; null for the server or no policy. */
  opensLeft: number | null;
}

/**
 * A file in your own storage to attach by reference: PingSpan stores the reference and
 * never fetches the file. `url` and `thumbnailUrl` must use https and name a host in the
 * environment's `attachmentAllowedHosts`. Up to 10 per message, 50 MB each.
 */
export interface ExternalAttachmentInput {
  url: string;
  /** The file's key in your storage or pipeline, for your own use. */
  key?: string;
  contentType: string;
  sizeBytes: number;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
  durationMs?: number;
}

/**
 * A file uploaded to PingSpan, by the id `upload()` answered. It attaches to one message,
 * within an hour of its upload. A user attaches only files they uploaded.
 */
export interface ManagedAttachmentInput {
  fileId: string;
  /** Withholds the file's links from members until each opens it. */
  viewPolicy?: ViewPolicy;
}

/** The media services whose files a message can name by id. */
export type MediaServiceName = "cloudflare_images" | "cloudflare_stream";

/** A media service file's state in your Cloudflare account. */
export type MediaFileState = "processing" | "ready" | "failed";

/**
 * A file in your own Cloudflare Images or Stream account, by its id there: an image id, or
 * a video's uid. Upload it yourself and send once the service reports it ready, or, for
 * a video your server registered `processing`, as soon as its upload ends; PingSpan
 * signs its links on every read with the keys your server set
 * (`server.mediaServices.put`), and fails the send with `media_service_not_configured`
 * without them. A key attaches to one message (`attachment_key_in_use`).
 */
export interface MediaServiceAttachmentInput {
  storage: MediaServiceName;
  key: string;
  contentType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  /** Withholds the file's links from members until each opens it. */
  viewPolicy?: ViewPolicy;
}

/**
 * A file on the device, such as the file:// or content:// URI an image picker answers, to
 * upload to PingSpan when its send goes out: the send queues offline with it, shows it from
 * `file.uri` once the client's `files` keeper has copied it, and uploads it at replay.
 * Only `ChatClient` sends it;
 * give the client a `files` keeper so a picker's temporary file outlives the wait.
 */
export interface LocalAttachmentInput {
  file: { uri: string };
  /** The file's name, as `upload()` takes it; defaults to the URI's last segment. */
  name?: string;
  /** The file's media type, as `upload()` takes it; defaults to what the platform reads. */
  contentType?: string;
  /** Withholds the file's links from members until each opens it. */
  viewPolicy?: ViewPolicy;
}

/**
 * A file to attach: one uploaded to PingSpan, one in your own storage, one in your own
 * media service, or one on the device to upload when the send goes out.
 */
export type AttachmentInput =
  | ManagedAttachmentInput
  | ExternalAttachmentInput
  | MediaServiceAttachmentInput
  | LocalAttachmentInput;

/** A file already uploaded or stored elsewhere: what a server, with no device files, sends. */
export type UploadedAttachmentInput = Exclude<AttachmentInput, LocalAttachmentInput>;

/**
 * What a message says: text, attachments or both. `ChatServer` takes it with
 * `UploadedAttachmentInput`, since a server has no device files to upload at replay.
 */
export type MessageContent<A extends AttachmentInput = AttachmentInput> =
  | { text: string; attachments?: A[]; customType?: string }
  | { text?: string; attachments: [A, ...A[]]; customType?: string }
  | {
      text?: string;
      attachments?: A[];
      /**
       * What the message is in your app, such as `flight_options`: 1 to 64 characters from
       * a-z, 0-9, `_`, `.` and `-`. With no text or attachments, `metadata`
       * holds its content and must not be empty; its `type` is then `custom`.
       */
      customType: string;
      metadata: Record<string, unknown>;
    };

/**
 * Whether `x` names a managed file. A received external Attachment passed on as it is
 * carries `fileId: null`, and is sent by its URL.
 */
const isManaged = (x: AttachmentInput): x is ManagedAttachmentInput =>
  "fileId" in x && typeof x.fileId === "string";

/**
 * Whether `x` names a file in a media service. A received media service Attachment passed
 * on as it is names its key again.
 */
const isMediaService = (x: AttachmentInput): x is MediaServiceAttachmentInput =>
  "storage" in x && (x.storage === "cloudflare_images" || x.storage === "cloudflare_stream");

/** Whether `x` is a file on the device, uploaded when its send goes out. */
export const isLocal = (x: AttachmentInput): x is LocalAttachmentInput =>
  "file" in x && typeof x.file === "object" && x.file !== null;

export const toWireAttachments = (
  a: AttachmentInput[] | undefined,
): S["AttachmentInput"][] | undefined =>
  a?.map((x) =>
    isLocal(x)
      ? notUploaded()
      : isManaged(x)
        ? { file_id: x.fileId, ...toWireViewPolicy(x.viewPolicy) }
        : isMediaService(x)
          ? {
              storage: x.storage,
              key: x.key,
              content_type: x.contentType,
              size_bytes: x.sizeBytes,
              width: x.width ?? null,
              height: x.height ?? null,
              duration_ms: x.durationMs ?? null,
              ...toWireViewPolicy(x.viewPolicy),
            }
          : {
              url: x.url,
              key: x.key ?? null,
              content_type: x.contentType,
              size_bytes: x.sizeBytes,
              thumbnail_url: x.thumbnailUrl ?? null,
              width: x.width ?? null,
              height: x.height ?? null,
              duration_ms: x.durationMs ?? null,
            },
  );

/** A file on the device reached the wire: only a ChatClient send uploads one first. */
const notUploaded = (): never => {
  throw new ChatError(
    "A file on the device ({ file: { uri } }) is uploaded only by a ChatClient send; upload() it first.",
    "invalid_request",
    0,
  );
};

const toWireViewPolicy = (p: ViewPolicy | undefined): { view_policy?: S["ViewPolicy"] } =>
  p === undefined
    ? {}
    : {
        view_policy: {
          open_seconds: p.openSeconds,
          max_opens: p.maxOpens ?? 1,
          expires_after_seconds: p.expiresAfterSeconds ?? null,
        },
      };

const toAttachmentView = (v: S["AttachmentView"]): AttachmentView => ({
  openSeconds: v.open_seconds,
  maxOpens: v.max_opens,
  expiresAt: v.expires_at,
  state: v.state,
  closedAt: v.closed_at,
  openedBy: v.opened_by.map((e) => ({
    userId: e.user_id,
    opens: e.opens,
    openedAt: e.opened_at,
    windowEndsAt: e.window_ends_at,
    closedAt: e.closed_at ?? null,
  })),
});

export const toOpenedAttachment = (o: S["OpenedAttachment"]): OpenedAttachment => ({
  url: o.url,
  thumbnailUrl: o.thumbnail_url,
  ...(o.variants === undefined ? {} : { variants: o.variants }),
  expiresAt: o.expires_at,
  windowEndsAt: o.window_ends_at,
  opensLeft: o.opens_left,
});

export const toAttachment = (a: S["Attachment"]): Attachment => ({
  id: a.id,
  storage: a.storage,
  fileId: a.file_id,
  name: a.name,
  key: a.key,
  contentType: a.content_type,
  sizeBytes: a.size_bytes,
  url: a.url,
  thumbnailUrl: a.thumbnail_url,
  ...(a.variants === undefined ? {} : { variants: a.variants }),
  expiresAt: a.expires_at,
  width: a.width,
  height: a.height,
  durationMs: a.duration_ms,
  labels: a.labels,
  ...(a.view === undefined ? {} : { view: toAttachmentView(a.view) }),
  ...(a.state === undefined || a.state === "ready" ? {} : { state: a.state }),
});

/** The parts of a message that carry signed links. */
type Linked = {
  attachments: readonly Attachment[];
  /** Absent in a message an earlier SDK version stored. */
  linkPreview?: LinkPreview | null;
  /** Absent in a message an earlier SDK version stored. */
  parent?: MessageParent | null;
};

/**
 * When the first of a message's signed links stops working, in milliseconds since the
 * epoch; null when it has none (no managed file and no link preview image). Every link of
 * one read is signed at once.
 */
export const linksExpireAt = (m: Linked): number | null => {
  let at: number | null = null;
  const times: (string | null | undefined)[] = m.attachments.map((a) => a.expiresAt);
  times.push(m.linkPreview?.image?.expiresAt);
  // A quoted image's links expire too; reading the reply again renews them.
  if (m.parent && !m.parent.unavailable)
    for (const a of m.parent.attachments) times.push(a.expiresAt);
  for (const expiresAt of times) {
    // A message an earlier SDK version stored has no expiresAt at all: it has no links to
    // renew, and an unreadable time is not one either (NaN would renew without end).
    if (expiresAt === null || expiresAt === undefined) continue;
    const t = Date.parse(expiresAt);
    if (Number.isNaN(t)) continue;
    if (at === null || t < at) at = t;
  }
  return at;
};

/** How long before signed links expire they are renewed, at most and at least. */
const RENEW_AHEAD_MS = 10 * 60_000;
const MIN_RENEW_AHEAD_MS = 30_000;

/**
 * When links that expire at `expiresAt` (ms since the epoch), read at `readAt`, are due for
 * renewal: ten minutes before they expire, or a fifth of their lifetime before, but at
 * least 30 s, when the environment signs links for less than 50 minutes
 * (`attachmentLinkTtlSeconds`). So a link of a minute is renewed after about 30 s instead
 * of at once and without end. The lifetime is measured on this device's clock against the
 * server's `expiresAt`, so the 30 s also covers a device clock up to 30 s slow. A read
 * time not known renews ten minutes ahead.
 */
export const renewDueAt = (expiresAt: number, readAt?: number): number => {
  const lifetime = readAt === undefined ? Number.POSITIVE_INFINITY : expiresAt - readAt;
  return expiresAt - Math.min(RENEW_AHEAD_MS, Math.max(MIN_RENEW_AHEAD_MS, lifetime / 5));
};

/**
 * Whether `m` is a newer copy of `held`, the same message: a later version, or the same
 * version read later that quotes a newer version of its parent, or quotes the same one and
 * has signed links that last longer.
 */
export const isNewerCopy = (
  m: { version: number } & Linked,
  held: { version: number } & Linked,
): boolean => {
  if (m.version !== held.version) return m.version > held.version;
  // A change to the parent does not change the reply's version: the same version
  // read later may quote a newer parent.
  if (isNewerQuote(m.parent, held.parent)) return true;
  if (isNewerQuote(held.parent, m.parent)) return false;
  const fresh = linksExpireAt(m);
  const old = linksExpireAt(held);
  return fresh !== null && old !== null && fresh > old;
};

/**
 * A page of history, ascending by seq. `hasMore` is true when more messages exist in the
 * direction the page was read: later ones after an `afterSeq` page, earlier ones before
 * the latest page or a `beforeSeq` page.
 */
export interface MessagePage {
  data: Message[];
  hasMore: boolean;
}

/**
 * The window of history around one message, ascending by seq: about half of it before
 * the message, the message and the rest after it. `hasOlder` and `hasNewer` say whether
 * messages exist before its first and after its last.
 */
export interface MessageWindow {
  data: Message[];
  hasOlder: boolean;
  hasNewer: boolean;
}

/**
 * A member and their state. `readSeq` and `deliveredSeq` are visible to every member, so
 * they double as read and delivery receipts. `mutedUntil`, `hidden`, `unreadCount`,
 * `mentionCount`, `unreadFromSeq` and `notify` are private: a user token sees them only on
 * its own member and null on the others; a secret key sees them all.
 */
export interface Member {
  userId: string;
  /**
   * `owner`, `admin` or `member`; always `member` in a direct conversation. In a group whose
   * `send` is `admins`, owners and admins may send.
   */
  role: WireMember["role"];
  /**
   * Your server's override of a group's `send` for this member: `allow`, `deny`, or null to
   * follow the group's rule. Always null in a direct conversation.
   */
  send: WireMember["send"];
  /**
   * Whether the member accepted the conversation: `accepted`, or `pending` while a message
   * request waits for them. Only they and your server see `declined`; to the others a
   * member who declined still shows `pending`. While a member is not `accepted`, the
   * others see their readSeq and deliveredSeq as 0 and none of their typing or presence.
   */
  status: WireMember["status"];
  /** The member has read every message up to this seq. */
  readSeq: number;
  /**
   * One of the member's devices received every message up to this seq, or the member sent
   * a later message that every member can see; never behind readSeq.
   */
  deliveredSeq: number;
  /** Push notifications for this conversation stay off until then. */
  mutedUntil: string | null;
  /** The member hid the conversation from their list; a new message they can see unhides it. */
  hidden: boolean | null;
  /**
   * Messages after readSeq from other members that this member can see, or from
   * unreadFromSeq on while that is set.
   */
  unreadCount: number | null;
  /** Of those unread messages, the ones that mention this member: show it as an @ badge. */
  mentionCount: number | null;
  /**
   * The seq this member marked the conversation unread from (`markUnread`), or null. Show
   * the conversation as unread while it is set or unreadCount is above 0: the mark stands
   * even with nothing to count. A read that reaches it, or a message they send, clears it.
   */
  unreadFromSeq: number | null;
  /**
   * Which messages push to this member: `all`, or only `mentions` of them; null follows
   * the user's own `notify` in their push settings (`all` unless they changed it). A mute
   * silences both.
   */
  notify: WireMember["notify"];
  joinedAt: string;
}

export interface Conversation {
  id: string;
  /** A `direct` conversation has two members; a `group` 1 to 100 that your server manages. */
  type: WireConversation["type"];
  /** A group's name; null for a direct conversation. */
  name: string | null;
  /**
   * What members a group adds later see: `joined` (only messages after the add) or `all`.
   * Null for a direct conversation.
   */
  history: WireConversation["history"];
  /** Who may send in a group: `everyone` or `admins`. Null for a direct conversation. */
  send: WireConversation["send"];
  /**
   * `active` takes sends; `frozen` is readable but takes none; `archived` takes none and
   * is left out of the members' lists; `deleted` is gone for every member: no members, no
   * message.
   */
  state: WireConversation["state"];
  /**
   * Why a frozen conversation is frozen: `blocked`, `expired` or `server`. Null when it is
   * not frozen, and for the member who was blocked.
   */
  frozenReason: WireConversation["frozen_reason"];
  /** When the conversation freezes with frozenReason `expired`, or null. */
  expiresAt: string | null;
  key: string | null;
  members: Member[];
  /**
   * For a message request, how many messages its users may send while a member has not
   * accepted; null for no limit. It no longer applies once every member accepted.
   */
  requestMessageLimit: number | null;
  lastSeq: number;
  /**
   * The version of the conversation's latest change, of itself or of a message. Every
   * change takes the next version, with no gaps.
   */
  version: number;
  /** The latest message the reader can see, or null when there is none. */
  lastMessage: Message | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** A page of a conversation's members: owners, then admins, then members. */
export interface MemberPage {
  data: Member[];
  /** Pass as `cursor` to read the next page; null on the last page. */
  nextCursor: string | null;
}

/** A page of conversations, by last activity, newest first. */
export interface ConversationPage {
  data: Conversation[];
  /** Pass as `cursor` to read the next page; null on the last page. */
  nextCursor: string | null;
}

/**
 * `user` for a person, `agent` for an AI agent that replies in conversations.
 * Only your server acts as an agent, with the secret key: an agent gets no
 * user token or socket. New values may be added.
 */
export type UserKind = "user" | "agent";

export interface User {
  id: string;
  kind: UserKind;
  name: string | null;
  imageUrl: string | null;
  metadata: Record<string, unknown>;
  flags: UserFlags;
  createdAt: string;
  updatedAt: string;
  /**
   * When the user's client last opened or closed a realtime connection, to the minute;
   * null for a user who never connected.
   */
  lastActiveAt: string | null;
}

/**
 * What your server restricts a user by. `shadowBanned`: their new messages reach only
 * their own devices, where they read `shadowed`. `deactivated`: they get no token, their
 * sockets close and their requests fail with `user_deactivated`.
 */
export interface UserFlags {
  shadowBanned: boolean;
  deactivated: boolean;
}

/**
 * A member's report of another member of a conversation. `message` is the reported
 * message and `context` the messages before it (or the latest ones, without a message),
 * oldest first, as the reporter saw them; they stay as they were when the messages are
 * later edited or deleted. `note` is the reporter's own words: untrusted text. A report
 * keeps the reported message's uploaded files for the environment's
 * `reportRetentionDays`, even when the message is deleted or either user erased.
 */
export interface Report {
  id: string;
  conversationId: string;
  reporterId: string;
  /**
   * The reporter was deleted after reporting. A report holding its message's files
   * outlives the deletion, and `reporterId` may since name a new user.
   */
  reporterDeleted: boolean;
  reportedUserId: string;
  /** The reported user was deleted after the report, as `reporterDeleted`. */
  reportedUserDeleted: boolean;
  messageId: string | null;
  reason: string;
  note: string | null;
  message: Message | null;
  /**
   * The reported message's earlier versions when the report was made, oldest first, kept
   * while the environment's `messageVersionsDays` is above 0. Empty for a user's device.
   */
  messageVersions: MessageVersion[];
  context: Message[];
  createdAt: string;
}

/**
 * A message's content before an edit or its delete replaced it, kept for the
 * environment's `messageVersionsDays`. Only your server reads them.
 */
export interface MessageVersion {
  messageId: string;
  /** The message's `version` while it had this content. */
  version: number;
  /** The change that replaced it. New values may be added; ignore one you don't know. */
  change: "edited" | "deleted" | (string & {});
  text: string | null;
  attachments: Attachment[];
  metadata: Record<string, unknown>;
  /** When the change replaced it. */
  replacedAt: string;
}

export const toMessageVersion = (v: S["MessageVersion"]): MessageVersion => ({
  messageId: v.message_id,
  version: v.version,
  change: v.change,
  text: v.text,
  attachments: v.attachments.map(toAttachment),
  metadata: v.metadata,
  replacedAt: v.replaced_at,
});

/** What a report says: who, optionally which message, your app's reason, and a note. */
export interface ReportInput {
  reportedUserId: string;
  messageId?: string;
  /** Your app's own name for the reason, such as `spam`: 1 to 32 of a-z, 0-9, _ and -. */
  reason: string;
  /** The reporter's own words, up to 1,000 characters. */
  note?: string;
}

/** A page of reports, newest first. */
export interface ReportPage {
  data: Report[];
  hasMore: boolean;
}

export const toReport = (r: S["Report"]): Report => ({
  id: r.id,
  conversationId: r.conversation_id,
  reporterId: r.reporter_id,
  reporterDeleted: r.reporter_deleted,
  reportedUserId: r.reported_user_id,
  reportedUserDeleted: r.reported_user_deleted,
  messageId: r.message_id,
  reason: r.reason,
  note: r.note,
  message: r.message && toMessage(r.message),
  // A server from before message versions leaves the field out.
  messageVersions: (r.message_versions ?? []).map(toMessageVersion),
  context: r.context.map(toMessage),
  createdAt: r.created_at,
});

/**
 * One item of a user's data export: something the user wrote. A conversation names its
 * other members but none of their messages; a report leaves out the reported messages,
 * which are the other member's. New types may be added: keep a branch for types you do
 * not know.
 */
export type UserExportItem =
  | {
      type: "conversation";
      conversationId: string;
      state: S["ExportedConversation"]["state"];
      otherMemberIds: string[];
      joinedAt: string;
      leftAt: string | null;
      createdAt: string;
    }
  | {
      type: "message";
      messageId: string;
      conversationId: string;
      text: string | null;
      attachments: Attachment[];
      parentMessageId: string | null;
      metadata: Record<string, unknown>;
      mentionedUserIds: string[];
      mentionAll: boolean;
      createdAt: string;
      editedAt: string | null;
    }
  | { type: "reaction"; conversationId: string; messageId: string; kind: string; createdAt: string }
  | {
      type: "report";
      reportId: string;
      conversationId: string;
      reportedUserId: string;
      messageId: string | null;
      reason: string;
      note: string | null;
      createdAt: string;
    }
  | { type: "block"; blockedUserId: string; createdAt: string }
  /** An earlier version of one of their messages, kept for `messageVersionsDays`. */
  | ({ type: "message_version"; conversationId: string } & MessageVersion);

/** A page of a user's data export. */
export interface UserExportPage {
  /** The items of types this SDK version knows; the rest are left out. */
  data: UserExportItem[];
  /** Pass as `cursor` to read the next page; null on the last page. */
  nextCursor: string | null;
}

export const reportBody = (r: ReportInput, reporterId?: string): S["CreateReportRequest"] => ({
  reporter_id: reporterId,
  reported_user_id: r.reportedUserId,
  message_id: r.messageId,
  reason: r.reason,
  note: r.note,
});

export const toMessage = (m: WireMessage): Message => ({
  id: m.id,
  conversationId: m.conversation_id,
  seq: m.seq,
  version: m.version,
  clientMessageId: m.client_message_id,
  senderId: m.sender_id,
  type: m.type,
  // A server from before custom types leaves the field out.
  customType: m.custom_type ?? null,
  text: m.text,
  attachments: m.attachments.map(toAttachment),
  parentMessageId: m.parent_message_id,
  // A server from before quotes leaves the field out.
  parent: m.parent ? toMessageParent(m.parent) : null,
  metadata: m.metadata,
  mentionedUserIds: m.mentioned_user_ids,
  mentionAll: m.mention_all,
  // A server from before silent sends leaves the field out.
  silent: m.silent ?? false,
  moderation: m.moderation,
  moderationSkipped: m.moderation_skipped,
  createdAt: m.created_at,
  editedAt: m.edited_at,
  deletedAt: m.deleted_at,
  reactions: m.reactions.map(toReaction),
  // A server from before link previews leaves the field out.
  linkPreview: m.link_preview ? toLinkPreview(m.link_preview) : null,
  // A server from before AI replies leaves the field out.
  stream: m.stream ? { state: m.stream.state, finishReason: m.stream.finish_reason } : null,
});

const toMessageParent = (p: S["ReplyParent"] | S["HiddenReplyParent"]): MessageParent =>
  p.unavailable
    ? { id: p.id, unavailable: true }
    : {
        id: p.id,
        unavailable: false,
        seq: p.seq,
        version: p.version,
        senderId: p.sender_id,
        type: p.type,
        customType: p.custom_type ?? null,
        text: p.text,
        attachments: p.attachments.map(toAttachment),
        createdAt: p.created_at,
        editedAt: p.edited_at,
        deletedAt: p.deleted_at,
        moderation: p.moderation,
      };

/** How much of the parent's text a quote keeps, as the server cuts it. */
const QUOTE_TEXT_MAX = 300;

/**
 * The first QUOTE_TEXT_MAX characters of `text`, as the server counts them: by grapheme
 * cluster where the runtime can segment text (Hermes cannot), else by code point, so no
 * character is cut in half.
 */
export const cutQuoteText = (text: string): string => {
  if (typeof Intl.Segmenter !== "function")
    return Array.from(text).slice(0, QUOTE_TEXT_MAX).join("");
  let cut = "";
  let n = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (n++ === QUOTE_TEXT_MAX) break;
    cut += segment;
  }
  return cut;
};

/** The quote of `m` a reply to it shows: what the server's summary of it holds. */
export const quoteOf = (m: Message): QuotedMessage => {
  const deleted = m.deletedAt !== null;
  return {
    id: m.id,
    unavailable: false,
    seq: m.seq,
    version: m.version,
    senderId: m.senderId,
    type: m.type,
    customType: m.customType,
    text: deleted || m.text === null ? null : cutQuoteText(m.text),
    attachments: deleted ? [] : m.attachments,
    createdAt: m.createdAt,
    editedAt: m.editedAt,
    deletedAt: m.deletedAt,
    moderation: m.moderation,
  };
};

/**
 * A quote's version. A missing one is older than any; an unavailable one is newer than any
 * summary: a parent the reader may no longer see (removed by the history limit, from before
 * they joined) stays so, and its last summary must not show again.
 */
const quoteVersion = (p: MessageParent | null | undefined): number =>
  p === null || p === undefined ? -1 : p.unavailable ? Number.MAX_SAFE_INTEGER : p.version;

/** Whether quote `p` is newer than `held`, two quotes of the same parent. */
export const isNewerQuote = (
  p: MessageParent | null | undefined,
  held: MessageParent | null | undefined,
): boolean => quoteVersion(p) > quoteVersion(held);

export const toLinkPreview = (p: S["LinkPreview"]): LinkPreview => ({
  url: p.url,
  title: p.title,
  description: p.description,
  siteName: p.site_name,
  image: p.image
    ? {
        url: p.image.url,
        width: p.image.width,
        height: p.image.height,
        expiresAt: p.image.expires_at,
      }
    : null,
});

const toReaction = (r: S["Reaction"]): Reaction => ({
  kind: r.kind,
  userId: r.user_id,
  createdAt: r.created_at,
});

export const toReactionChange = (c: S["ReactionChange"]): ReactionChange => ({
  message: toMessage(c.message),
  reaction: toReaction(c.reaction),
});

export const toConversationEventPage = (p: WireConversationEventPage): ConversationEventPage => ({
  data: p.data.map((e) => ({
    version: e.version,
    kind: e.kind,
    message: toMessage(e.data),
    createdAt: e.created_at,
  })),
  hasMore: p.has_more,
  version: p.version,
});

/** The body of an edit: the fields given change, the others keep their value. */
export const toWireEdit = (e: MessageEdit): S["UpdateMessageRequest"] => {
  const body: S["UpdateMessageRequest"] = {};
  if (e.text !== undefined) body.text = e.text;
  if (e.metadata !== undefined) body.metadata = e.metadata;
  return body;
};

/**
 * Options of a write that changes state. Each such call sends an `Idempotency-Key`: a
 * new UUID v4 per call unless you pass one, and the same one on the SDK's own retries,
 * so a retry after a lost answer gets the first answer instead of repeating the write.
 * Pass your own key to retry across calls or processes, such as after a restart; PingSpan
 * keeps it 24 hours, scoped to your environment and the caller.
 */
export interface WriteOptions {
  idempotencyKey?: string;
}

/** The spec's IdempotencyKey: 1 to 255 visible ASCII characters. */
const IDEMPOTENCY_KEY = /^[!-~]{1,255}$/;

/**
 * The policy of a write that changes state: the caller's idempotency key, or a new one. A
 * key fetch cannot send, such as one with a line break or a non-Latin-1 character, would
 * otherwise fail as a network error that may have been applied, after every retry.
 *
 * @internal
 */
export const keyed = (opts?: WriteOptions): RequestPolicy => {
  const key = opts?.idempotencyKey ?? uuidv4();
  if (!IDEMPOTENCY_KEY.test(key))
    throw new ChatError(
      "idempotencyKey must be 1 to 255 visible ASCII characters, such as a UUID.",
      "invalid_request",
      400,
    );
  return { headers: { "Idempotency-Key": key }, keyGenerated: opts?.idempotencyKey === undefined };
};

/** An edit changes the text, the metadata or both. */
export type MessageEdit =
  | { text: string; metadata?: Record<string, unknown> }
  | { text?: string; metadata: Record<string, unknown> };

export const toMessagePage = (p: WireMessagePage): MessagePage => ({
  data: p.data.map(toMessage),
  hasMore: p.has_more,
});

/** A page read around a message, which always carries `has_older` and `has_newer`. */
export const toMessageWindow = (p: WireMessagePage): MessageWindow => ({
  data: p.data.map(toMessage),
  hasOlder: p.has_older ?? false,
  hasNewer: p.has_newer ?? false,
});

export const toMember = (m: WireMember): Member => ({
  userId: m.user_id,
  role: m.role,
  send: m.send,
  readSeq: m.read_seq,
  deliveredSeq: m.delivered_seq,
  mutedUntil: m.muted_until,
  hidden: m.hidden,
  unreadCount: m.unread_count,
  mentionCount: m.mention_count,
  unreadFromSeq: m.unread_from_seq,
  status: m.status,
  notify: m.notify,
  joinedAt: m.joined_at,
});

export const toConversation = (c: WireConversation): Conversation => ({
  id: c.id,
  type: c.type,
  name: c.name,
  history: c.history,
  send: c.send,
  state: c.state,
  frozenReason: c.frozen_reason,
  expiresAt: c.expires_at,
  key: c.key,
  members: c.members.map(toMember),
  requestMessageLimit: c.request_message_limit,
  lastSeq: c.last_seq,
  version: c.version,
  lastMessage: c.last_message && toMessage(c.last_message),
  metadata: c.metadata,
  createdAt: c.created_at,
  updatedAt: c.updated_at,
});

export const toMemberPage = (p: S["MemberPage"]): MemberPage => ({
  data: p.data.map(toMember),
  nextCursor: p.next_cursor,
});

export const toConversationPage = (p: S["ConversationPage"]): ConversationPage => ({
  data: p.data.map(toConversation),
  nextCursor: p.next_cursor,
});

/** What a send does when the pre-send hook gives no decision in time. */
export type FailMode = S["FailMode"];

export interface BeforeSendHook {
  url: string;
  timeoutMs: number;
  failMode: FailMode;
  contextMessages: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * A sample message for `hooks.beforeSend.test`, checked as a send would check it: text,
 * files or both, and metadata. Without text or files, the sample says "Hello from
 * PingSpan". Files must be ready uploads or name an allowed host; nothing is attached or
 * stored, and an upload the test names still attaches to one real message later.
 */
export interface BeforeSendHookTestSample {
  text?: string;
  attachments?: UploadedAttachmentInput[];
  metadata?: Record<string, unknown>;
}

export interface BeforeSendHookTestResult {
  /** True when the hook answered a valid decision in time. */
  ok: boolean;
  /**
   * The `att_` ids the sample's files had in the hook's request, in the order sent, to
   * match the decision's `attachment_labels` to them.
   */
  attachmentIds: string[];
  decision?: S["BeforeSendDecision"];
  /** Why the answer could not be used, when ok is false. */
  error?: S["BeforeSendHookTestResult"]["error"];
  /** The hook's HTTP status, when it answered. */
  status?: number;
  latencyMs: number;
}

/** What a delete does when the pre-delete hook gives no decision in time. */
export type DeleteFailMode = S["DeleteFailMode"];

export interface BeforeDeleteHook {
  url: string;
  timeoutMs: number;
  failMode: DeleteFailMode;
  /** Also ask about deletes made with a secret key, the dashboard, the CLI or an agent. */
  secretKeyDeletes: boolean;
  /** Also ask before PingSpan releases a closed view-once or timed file. */
  scheduledRemovals: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BeforeDeleteHookTestResult {
  /** True when the hook answered a valid decision in time. */
  ok: boolean;
  decision?: S["BeforeDeleteDecision"];
  /** Why the answer could not be used, when ok is false. */
  error?: S["BeforeDeleteHookTestResult"]["error"];
  /** The hook's HTTP status, when it answered. */
  status?: number;
  latencyMs: number;
}

/** An event type a webhook endpoint can subscribe to. */
export type WebhookEventType = S["WebhookEventType"];

export interface WebhookEndpoint {
  id: string;
  url: string;
  /** The event types it receives; empty means every type. */
  events: WebhookEventType[];
  enabled: boolean;
  /** `failing` when PingSpan disabled it after 3 days of failures, `manual` when you did. */
  disabledReason: S["WebhookEndpoint"]["disabled_reason"];
  /** When its current run of failures started, or null after a success. */
  failingSince: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What an endpoint answered to a signed sample event (`webhookEndpoints.test`). */
export interface WebhookEndpointTestResult {
  /** True when the endpoint answered a 2xx within 10 seconds. */
  ok: boolean;
  /** The sample's id, which its `webhook-id` header also carries. */
  eventId: string;
  /** The endpoint's HTTP status, or null when it gave none. */
  status: number | null;
  /** Why the endpoint gave no status, or null when it answered. */
  error: S["WebhookEndpointTestResult"]["error"];
  latencyMs: number;
}

/** One event's delivery to one endpoint. */
export interface WebhookDelivery {
  endpointId: string;
  state: S["WebhookDelivery"]["state"];
  attempts: number;
  /** When the next attempt is due, while pending. */
  nextAttemptAt: string | null;
  /** Your endpoint's HTTP status on the last attempt, if it answered. */
  lastStatus: number | null;
  /** Why the last attempt failed without a status: timeout, unreachable or blocked_address. */
  lastError: string | null;
  deliveredAt: string | null;
}

/** An event sent to your endpoints, with its raw data and its deliveries. */
export interface WebhookEventRecord {
  id: string;
  type: WebhookEventType;
  createdAt: string;
  data: Record<string, unknown>;
  deliveries: WebhookDelivery[];
}

/** A page of events, newest first. Pass the last id as `before` to read older ones. */
export interface WebhookEventPage {
  data: WebhookEventRecord[];
  hasMore: boolean;
}

/**
 * A webhook listener's ticket, for the command line's `pingspan listen`: open a
 * WebSocket to `url` with the protocols `listen.v1` and `ticket.<ticket>` within
 * `expiresIn` seconds. Each `event` frame carries the request an endpoint would get,
 * signed with `secret`, which stays the same for you and this environment.
 */
export interface WebhookListener {
  url: string;
  ticket: string;
  secret: string;
  expiresIn: number;
}

/** An ES256 public key as a JWK (RFC 7517) on P-256. */
export type PublicJwk = S["PublicJwk"];

/** A key that verifies your user tokens. */
export interface SigningKey {
  /** The RFC 7638 thumbprint of the key: the `kid` header of the tokens it signs. */
  kid: string;
  /** `managed` keys sign the tokens `tokens.create` mints; `registered` keys are your own. */
  type: S["SigningKey"]["type"];
  /** A `retiring` managed key verifies tokens until you delete it, but signs no new ones. */
  status: S["SigningKey"]["status"];
  publicKey: PublicJwk;
  createdAt: string;
}

/**
 * The environment's connection to a bucket of yours: new managed files go there
 * instead of PingSpan's store. Its secret key is never returned.
 */
export interface StorageConnection {
  store: S["StorageStore"];
  bucket: string;
  /** The Cloudflare account id of an R2 bucket; null for another store. */
  accountId: string | null;
  /** An R2 bucket's jurisdiction; null for another store. */
  jurisdiction: S["StorageConnection"]["jurisdiction"];
  /** An S3 bucket's AWS region; null for another store. */
  region: string | null;
  /** The id of the key PingSpan uses; null for S3. */
  accessKeyId: string | null;
  /** The role PingSpan assumes to reach an S3 bucket; null for another store. */
  roleArn: string | null;
  /** `failing` while the bucket refuses PingSpan, for `failingReason`. */
  state: S["StorageConnection"]["state"];
  failingReason: S["StorageFailingReason"] | null;
  failingSince: string | null;
  /** When the bucket, or its current keys, were connected. */
  connectedAt: string;
}

/** What a newly connected bucket's settings will do that you may not want. */
export interface StorageWarning {
  /** `noncurrent_versions_kept`: deleted files keep old versions in the bucket. */
  code: S["StorageWarning"]["code"];
  message: string;
}

/** What the role you create for PingSpan in your AWS account must trust. */
export interface StorageRoleTrust {
  /** PingSpan's AWS role, the principal of your role's trust policy; null with no S3. */
  awsPrincipal: string | null;
  /** The `sts:ExternalId` your role's trust policy requires; the environment's own. */
  externalId: string;
}

/**
 * The keys PingSpan signs a media service's links with, without their secret:
 * `cloudflareImages` for Images, `cloudflareStream` for Stream.
 */
export interface MediaService {
  service: MediaServiceName;
  cloudflareImages: {
    accountHash: string;
    /** The named variant served as an attachment's `url`. */
    variant: string;
    /** The named variant served as `thumbnailUrl`; null for none. */
    thumbnailVariant: string | null;
    /** More sizes: each size name and the named variant served under it in `variants`. */
    variants: Record<string, string>;
    /** The base of the signed links on your own domain; null for `https://imagedelivery.net`. */
    deliveryBaseUrl: string | null;
  } | null;
  cloudflareStream: { customerCode: string; keyId: string } | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A media service's keys to set. For Images: the account hash of your imagedelivery.net
 * links, the URL signing key and the named variants to serve. For Stream: your
 * customer-<code>.cloudflarestream.com code and a signing key's `id` and `pem`, as
 * Cloudflare's keys API returns them.
 *
 * With `testKey`, an image id or video uid of a file that requires signed links, PingSpan
 * fetches the file's signed links before saving, and fails with
 * `media_service_check_failed`, saving nothing, when the service refuses them.
 */
export type MediaServiceInput = (
  | {
      service: "cloudflare_images";
      accountHash: string;
      signingKey: string;
      variant: string;
      thumbnailVariant?: string;
      /**
       * Up to 5 more sizes, such as `{ bubble: "w400", full: "w1600" }`: each name (lowercase
       * letters, digits, `_`) maps to a named variant of the account, served as that name in
       * an attachment's `variants`.
       */
      variants?: Record<string, string>;
      /**
       * Serves the signed links from your own domain:
       * `https://<domain>/cdn-cgi/imagedelivery` for a zone in the same Cloudflare account
       * as the images. Leave it out for `https://imagedelivery.net`.
       */
      deliveryBaseUrl?: string;
    }
  | {
      service: "cloudflare_stream";
      customerCode: string;
      keyId: string;
      privateKey: string;
    }
) & { testKey?: string };

/** A Cloudflare Images or Stream file to register to the user who uploaded it. */
export interface MediaFileInput {
  storage: MediaServiceName;
  /** The image id or video uid, as a send names it in an attachment's `key`. */
  key: string;
  /** Your id of the user who uploaded it. */
  ownerUserId: string;
  /**
   * `processing` while Cloudflare still encodes it, so a message can name it now and its
   * members see a placeholder until `mediaFiles.setState` marks it ready. Omitted, a new
   * registration is ready and an existing one keeps its state.
   */
  state?: MediaFileState;
}

/** Whether a message or a report still uses a media service file, as of the call. */
export interface MediaReference {
  storage: MediaServiceName;
  key: string;
  /** True while a message attaches it or a report holds it: delete the file only when false. */
  referenced: boolean;
  /** The message that attaches it, and its conversation; null when none does. */
  conversationId: string | null;
  messageId: string | null;
  /** Until when a report holds it; null when none does. */
  heldUntil: string | null;
}

/** A file's registration to its owner, usable once until `expiresAt`. */
export interface MediaFileRegistration {
  storage: MediaServiceName;
  key: string;
  ownerUserId: string;
  /** Ready unless registered `processing` or marked failed. */
  state: MediaFileState;
  registeredAt: string;
  /** When an unused registration goes: 24 hours after it was made. */
  expiresAt: string;
}

/**
 * A bucket to connect: S3 through a role you create (see `storageConnection.roleTrust`),
 * R2 or Cloud Storage with a key scoped to the bucket. With `browserOrigin`, PingSpan checks
 * that the bucket's CORS rule lets that origin upload.
 */
export type StorageConnectionInput =
  | { store: "s3"; region: string; bucket: string; roleArn: string; browserOrigin?: string }
  | {
      store: "r2";
      accountId: string;
      jurisdiction?: "default" | "eu";
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      browserOrigin?: string;
    }
  | {
      store: "gcs";
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      browserOrigin?: string;
    };

/** When a sender may make a change to their own message; a secret key makes any change at any time. */
export type MessageChangeMode = S["MessageChangeMode"];

/** The environment a secret key belongs to. Its `id` is the tenant id user tokens carry as `tid`. */
export interface Environment {
  id: string;
  /** Test and live environments share nothing; their keys start with sk_test_ and sk_live_. */
  mode: S["Environment"]["mode"];
  /**
   * @deprecated Use `messageEditMode`, `messageEditTimeLimitSeconds`, `messageDeleteMode`
   * and `messageDeleteTimeLimitSeconds`. Describes editing only: 0 when it is off, 86,400
   * with no time limit, else the edit time limit, 86,400 at most.
   */
  messageEditWindowSeconds: number;
  /**
   * When a sender may edit their own message: `off` never, `any_time` with no time limit,
   * `time_limit` for `messageEditTimeLimitSeconds` after sending, as a new environment has it.
   */
  messageEditMode: MessageChangeMode;
  /** The edit time limit while `messageEditMode` is `time_limit`: 1 to 604,800 seconds, 900 unless changed. */
  messageEditTimeLimitSeconds: number;
  /** When a sender may delete their own message for everyone, as `messageEditMode` for edits. */
  messageDeleteMode: MessageChangeMode;
  /** The delete time limit while `messageDeleteMode` is `time_limit`: 1 to 604,800 seconds, 900 unless changed. */
  messageDeleteTimeLimitSeconds: number;
  /** The hosts external attachments may point at; with none, they are refused. */
  attachmentAllowedHosts: string[];
  /** The largest managed file createFile accepts, in bytes; at most 50 MB, the default. */
  attachmentMaxBytes: number;
  /**
   * How long a signed link to an attachment lasts, in seconds, from the read that signed
   * it: 60 to 86,400, the default. Read the message again for new links once they expire.
   */
  attachmentLinkTtlSeconds: number;
  /**
   * How many days a report keeps its message's uploaded files, even when the message is
   * deleted or a user erased; 0 keeps none. 180 unless changed.
   */
  reportRetentionDays: number;
  /**
   * How a sender reads their own files that have a view policy: `member`, the default,
   * opens them as every member does; `full` gives the sender their links in every read.
   */
  viewPolicySenderAccess: S["Environment"]["view_policy_sender_access"];
  /**
   * How many days a closed view-policy file stays, readable only through a report; 0
   * removes it at the close. 7 unless changed, at most 30.
   */
  viewPolicyReportDays: number;
  /**
   * Whether a user token's send may name only the Cloudflare Images and Stream files your
   * server registered to that user (`server.mediaFiles.register`), each once within 24
   * hours; others fail with `media_file_not_registered`. Secret-key sends are not checked.
   * Off unless changed.
   */
  mediaFilesRequireOwner: boolean;
  /**
   * How many days an edit or a delete keeps the message's earlier content, for safety
   * reviews (`server.messages.versions`) and reports; 0 keeps none, the default. At most 90.
   * Needs the Pro plan or higher (`plan_upgrade_required` below it).
   */
  messageVersionsDays: number;
  /**
   * How many days a delete keeps the message's uploaded files, readable only by your server
   * through a report's copy of its versions and `server.messages.versions`; 0 deletes them
   * with the message, the default. At most 30 and at most `messageVersionsDays`. Needs the
   * Pro plan or higher (`plan_upgrade_required` below it).
   */
  deletedMessageFilesDays: number;
  /**
   * How many messages one user may send in a minute with a user token or over the socket;
   * 0 turns the limit off. Over it, a send fails with `send_limit_exceeded`.
   */
  sendLimitPerMinute: number;
  /** How many messages one user may send in a UTC day, counted the same way; 0 is off. */
  sendLimitPerDay: number;
  /**
   * Whether sends are paused. In a live environment, because the organization reached its
   * monthly limit, or a payment of it is disputed; a send then fails with
   * `usage_limit_reached` until the limit or the month changes, or with `payment_disputed`
   * until the dispute ends. In a test environment, because the organization's test
   * environments sent 25,000 messages this month; a send fails with `test_limit_reached`
   * until the month ends.
   */
  sendsPaused: boolean;
  /**
   * Whether clients see which users are online. Off, sockets show no one
   * online and a client's follow is refused with `presence_disabled`.
   */
  presenceEnabled: boolean;
  /**
   * Whether PingSpan previews the first https link of each message. Off, no
   * new message gets a preview and `linkPreview` lookups answer null.
   */
  linkPreviews: boolean;
  /**
   * The unread total a push puts on the app icon: `messages`, or
   * `conversations`, how many of the user's conversations are unread. Every push carries
   * all the totals either way. It may gain values.
   */
  pushBadge: "messages" | "conversations" | (string & {});
  /**
   * How many days of message history the environment keeps; `null` keeps it all. Free
   * plans keep 90 days, starting 30 days after a downgrade; older messages are deleted
   * daily. Paid plans keep everything.
   */
  historyDays: number | null;
  /**
   * The most webhook endpoints the environment may have, from its plan: 5 on Free, 10 on
   * Pro, 20 on Scale and on a contract. A create past it fails with
   * `webhook_endpoint_limit_reached`.
   */
  webhookEndpointLimit: number;
}

/** What a secret key may call. `mcp_test` keys exist in test environments only. */
export type ApiKeyScope = S["ApiKeyScope"];

/** A secret API key's record. The secret itself is shown only when the key is created. */
export interface ApiKey {
  id: string;
  scope: ApiKeyScope;
  name: string | null;
  /** The secret's last four characters, to tell keys apart. */
  last4: string;
  status: S["ApiKey"]["status"];
  createdAt: string;
  revokedAt: string | null;
  /** When the key last authenticated a request, to the minute. */
  lastUsedAt: string | null;
}

/** A push service: `apns` for iOS, `fcm` for Android. */
export type PushPlatform = S["PushPlatform"];

/**
 * `message`, `message_hidden` for a recipient who hides previews, or `message_request` for
 * a message request the recipient has not accepted.
 */
export type PushTemplateKind = S["PushTemplateKind"];

/** One app build's connection to APNs or FCM. Its key is never returned. */
export interface PushProvider {
  name: string;
  platform: PushPlatform;
  /** The APNs settings, or null for an FCM provider. */
  apns: {
    keyId: string;
    teamId: string;
    bundleId: string;
    environment: S["ApnsEnvironment"];
  } | null;
  /** What the service account shows, or null for an APNs provider. */
  fcm: { projectId: string; clientEmail: string } | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A saved notification payload: the environment's when `provider` is null, else an
 * override for that provider. Its string values are Mustache templates.
 */
export interface PushTemplate {
  kind: PushTemplateKind;
  platform: PushPlatform;
  provider: string | null;
  /** The template's language, or null for the one users whose language has none get. */
  locale: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** A template rendered with sample values, as a device would get it. */
export interface PushTemplatePreview {
  /** Which template was rendered: the request's, the provider's, the environment's or the default. */
  source: S["PushTemplatePreview"]["source"];
  /** That template as written, before the sample values: a new template can start from it. */
  template: Record<string, unknown>;
  /** The sample values, by their Mustache names. */
  variables: S["PushTemplateVariables"];
  payload: Record<string, unknown>;
}

/**
 * One install of the app, registered for pushes. The app registers it at every start;
 * one unseen for 60 days is removed, and a user keeps the 25 most recently seen.
 */
export interface Device {
  /** The id the app chose for the install. */
  id: string;
  /** The push provider it registered with. */
  provider: string;
  platform: PushPlatform;
  /** The device token APNs or FCM gave the app. */
  token: string;
  /** Whether its message pushes wake the app on iOS, as registered (`backgroundSync`). */
  backgroundSync: boolean;
  createdAt: string;
  /** The latest registration. */
  lastSeenAt: string;
}

/**
 * A device registration's body. `background_sync` is left out unless given: a server from
 * before background sync refuses the field, and one after it takes its absence as off.
 */
export const toWireRegistration = (d: {
  provider: string;
  token: string;
  backgroundSync?: boolean;
}): Omit<S["RegisterDeviceRequest"], "background_sync"> &
  Partial<Pick<S["RegisterDeviceRequest"], "background_sync">> => ({
  provider: d.provider,
  token: d.token,
  ...(d.backgroundSync === undefined ? {} : { background_sync: d.backgroundSync }),
});

export const toDevice = (d: S["Device"]): Device => ({
  id: d.id,
  provider: d.provider,
  platform: d.platform,
  token: d.token,
  // A server from before background sync does not say it.
  backgroundSync: d.background_sync ?? false,
  createdAt: d.created_at,
  lastSeenAt: d.last_seen_at,
});

/**
 * One entry of the push log: a decision a push made for a member's device, or a push
 * provider's answer. `outcome` is `sending` until the provider's answer updates the
 * same entry, so read it again for the answer (one that stays `sending` may have
 * reached the device, or never gone out if the server stopped mid-job), `sent`, `skipped` (with why in
 * `reason`), `retrying`, `dropped` after the last retry or a retry too late (`reason` `late`), `rejected`, or `invalid_token`
 * when the device was removed; new outcomes may be added, so treat one you do not know
 * as informational.
 */
export interface PushLogEntry {
  id: string;
  /**
   * What the push was for: a new `message`, a `test` push, or the silent push a `read`
   * sends to the member's devices that show a push for the conversation.
   */
  kind: S["PushLogEntry"]["kind"];
  /** The conversation pushed or read; null for a test push. */
  conversationId: string | null;
  /** The message pushed; null for a test push or a read's. */
  messageId: string | null;
  /** The member, or null once the user is deleted. */
  userId: string | null;
  deviceId: string;
  /** The device's push provider when the push ran. */
  provider: string;
  /** 0 for the first try, then the retry's number. */
  attempt: number;
  outcome: S["PushLogEntry"]["outcome"];
  /** Why it was skipped, or the provider's answer; null when sending or sent. */
  reason: string | null;
  /** How long the provider took to answer, for a push that reached it. */
  latencyMs: number | null;
  /** The language of the template the push used, or null for one without a language. */
  locale: string | null;
  /** When the push was decided; its answer keeps it, and the log is in this order. */
  createdAt: string;
}

/** A page of the push log, newest first. */
export interface PushLogPage {
  data: PushLogEntry[];
  hasMore: boolean;
}

/**
 * One entry of the request log (kept 30 days): a REST request of the environment's secret
 * keys, user tokens or agents, or a socket frame that failed. It has the request's
 * outcome, never its body. `id` is the request id its answer carried, the `requestId` of
 * a `ChatError`.
 */
export interface RequestLogEntry {
  id: string;
  /** When the request arrived, to the millisecond; the log is in this order. */
  createdAt: string;
  /** `http` or `socket`; new sources may be added, so treat one you do not know as informational. */
  source: S["RequestLogEntry"]["source"];
  /** The HTTP method; null for a socket frame. */
  method: string | null;
  /** The HTTP path, without its query string; null for a socket frame. */
  path: string | null;
  /** The operationId of the path, such as `sendMessage`; null for a socket frame. */
  operation: string | null;
  /** The socket frame's type, such as `send`; null for an HTTP request. */
  frame: string | null;
  /** The conversation a failed socket frame named. */
  conversationId: string | null;
  status: number;
  /** The error the request was answered with; null when it succeeded. */
  error: { code: string; message: string; param: string | null } | null;
  durationMs: number;
  caller: {
    /** `secret_key`, `user`, `agent` or `cli`; new types may be added. */
    type: S["RequestLogCaller"]["type"];
    /** The secret key that called, while it exists. */
    key: { id: string; name: string | null; last4: string } | null;
    /** The user whose token or socket made the request. */
    userId: string | null;
    /** The command line's computer, for a `cli` caller. */
    computer: string | null;
  };
  userAgent: string | null;
}

/** A page of the request log, newest first. */
export interface RequestLogPage {
  data: RequestLogEntry[];
  hasMore: boolean;
}

/**
 * What an hour or day counts: the billable messages stored and the conversations started,
 * which are not billed.
 */
export interface UsageCounts {
  messages: number;
  conversations: number;
}

/** The counts of one hour or day, starting at `start` (UTC). */
export interface UsageBucket extends UsageCounts {
  start: string;
}

/**
 * The environment's billable messages and new conversations in each hour or day of a
 * range, `from` included and `to` not, and the range's totals. Every bucket of the range
 * is listed, empty ones too.
 */
export interface Usage {
  granularity: S["Usage"]["granularity"];
  from: string;
  to: string;
  totals: UsageCounts;
  data: UsageBucket[];
}

/**
 * How many users were active in the last 24 hours, 7 days and 30 days before
 * `countedAt`: a user is active when their client opened or closed a realtime connection
 * in the window. Counted every hour; `countedAt` is null and every count 0 before the
 * environment's users are first active.
 */
export interface ActiveUsers {
  countedAt: string | null;
  last24Hours: number;
  last7Days: number;
  last30Days: number;
}

/**
 * The bytes of managed files the environment stores now, counted from each file's
 * creation until it is removed. A test environment stores up to `storageLimitBytes` (1 GB)
 * on its own; a live environment's is null, and its uploads pause (`uploadsPaused`) while
 * its organization's live environments store as many bytes as the plan allows.
 */
export interface Storage {
  storedBytes: number;
  storageLimitBytes: number | null;
  uploadsPaused: boolean;
}

/** Which messages push to a user: all, only those that mention them, or none. */
export type PushLevel = "all" | "mentions" | "none";

/**
 * A user's push settings, across every conversation. A member's `notify` on one
 * conversation wins over `notify` here, and a mute silences a conversation.
 */
export interface PushSettings {
  /** Pushes to the user leave out the sender and the message. */
  hidePreviews: boolean;
  /**
   * The user's language, a BCP 47 tag such as `pt-BR`, or null. Pushes use the template
   * saved for it, falling back to `pt`, then the template without a language.
   */
  locale: string | null;
  /** Which messages push in the conversations the user is in. */
  notify: PushLevel;
  /** Messages of message requests the user has not accepted push to them. */
  messageRequests: boolean;
  /** No message pushes until this ISO time; null when not paused. */
  pausedUntil: string | null;
}

/**
 * A push settings change: the fields given, at least one; the rest keep their value.
 * A null `locale` clears it and a null `pausedUntil` ends a pause.
 */
export interface PushSettingsUpdate {
  hidePreviews?: boolean;
  locale?: string | null;
  notify?: PushLevel;
  messageRequests?: boolean;
  pausedUntil?: string | null;
}

export const toPushSettings = (s: S["PushSettings"]): PushSettings => ({
  hidePreviews: s.hide_previews,
  locale: s.locale,
  notify: s.notify,
  messageRequests: s.message_requests,
  pausedUntil: s.paused_until,
});

export const fromPushSettingsUpdate = (u: PushSettingsUpdate): S["UpdatePushSettingsRequest"] => ({
  hide_previews: u.hidePreviews,
  locale: u.locale,
  notify: u.notify,
  message_requests: u.messageRequests,
  paused_until: u.pausedUntil,
});
