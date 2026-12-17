// @pingspan/sdk: for devices (browser, React Native, Node). Uses a user token, never the API key.
//
// Implements the chat.v1 delivery rules from the API reference:
//  - keep last_seq per conversation and drop events already held (exactly-once effect),
//  - fetch any seq gap over REST before emitting,
//  - keep the latest version per message and drop an edit already held; after a
//    reconnect, read the change feed for the edits made while offline,
//  - acknowledge received messages at most once per half second per conversation, with
//    the highest seq, so a fast stream of messages costs a few ack frames,
//  - reconnect with exponential backoff and full jitter, resending unacknowledged sends
//    with the same client_message_id so retries never duplicate,
//  - when the server sends `reconnect` before it closes (1012, 4008, 4009, 4029), wait its
//    retry_after_ms instead of the first backoff step, then reconnect and catch up,
//  - when a frame is refused with rate_limited, hold it and every later frame, and send
//    them again one per retry_after_ms, in the order they were made, on the same
//    connection, or with the resends of the next one,
//  - on close code 4001 (token_expired, or token_revoked when the signing key was deleted),
//    reconnect with a new token from the token function, or stop and report it when the
//    token is a fixed string,
//  - on close code 4003 user_deactivated, agent_user, environment_deleted or
//    environment_clearing, stop and report it: no token renews it.

import { Composer } from "./composer.js";
import { ConversationState } from "./conversation-state.js";
import { ChatError, isServerCredential, SecretKeyInClientError } from "./errors.js";
import type { components } from "./gen/openapi.js";
import {
  apiPath,
  backoffMs,
  type HttpOptions,
  LOCAL_API_URL,
  MAX_BACKOFF_MS,
  type RequestPolicy,
  request,
} from "./http.js";
import { Inbox, type WireInboxUpdate } from "./inbox.js";
import { ownOf } from "./inbox-marks.js";
import { isOwnWrite, type OwnWrite, toLocal } from "./inbox-writes.js";
import { LinkPreviews, lookupUrl } from "./link-previews.js";
import { notify } from "./listeners.js";
import { LiveReplies } from "./live-replies.js";
import { Presence, type PresenceSettings, toPresenceSettings } from "./presence.js";
import { query } from "./query.js";
import {
  type ChatStore,
  MemoryStore,
  type SyncPosition,
  storeFor,
  underlyingStore,
} from "./store.js";
import {
  FAILED_OPENS_BEFORE_FALLBACK,
  FallbackSocket,
  INITIAL_TRANSPORT,
  LongPollSocket,
  nextTransport,
  OPEN_TIMEOUT_MS,
  PROBE_INTERVAL_MS,
  type SocketLike,
  type Transport,
  type TransportEvent,
  type TransportState,
  webSocket,
} from "./transport.js";
import {
  type AgentState,
  type AgentStatus,
  type AttachmentInput,
  type Conversation,
  type ConversationEventPage,
  type ConversationPage,
  type Device,
  fromPushSettingsUpdate,
  isLocal,
  isNewerQuote,
  isStreaming,
  keyed,
  type Member,
  type MemberPage,
  type Message,
  type MessageContent,
  type MessageDelta,
  type MessageEdit,
  type MessagePage,
  type MessageParent,
  type MessageWindow,
  type OpenedAttachment,
  type PushSettings,
  type PushSettingsUpdate,
  type QuotedMessage,
  quoteOf,
  type ReactionChange,
  type Report,
  type ReportInput,
  replyIdOf,
  reportBody,
  toConversation,
  toConversationEventPage,
  toConversationPage,
  toDevice,
  toLinkPreview,
  toMember,
  toMemberPage,
  toMessage,
  toMessagePage,
  toMessageWindow,
  toOpenedAttachment,
  toPushSettings,
  toReactionChange,
  toReport,
  toWireAttachments,
  toWireEdit,
  toWireRegistration,
  type WriteOptions,
} from "./types.js";
import { toUnreadCounts, type UnreadCounts } from "./unread.js";
import { type ManagedFile, type UploadInput, uploadFile, uriName } from "./upload.js";
import { uuidv4, uuidv7, uuidv7Time } from "./uuid.js";
import {
  type Dispatched,
  type EditBase,
  isConversation,
  isCounts,
  isMark,
  isMessage,
  type MembershipUpdate,
  type Outcome,
  type QueuedMark,
  type QueuedReadAll,
  type QueuedSend,
  type QueuedWrite,
  type WriteError,
  WriteQueue,
  type WriteResult,
  type WriteTarget,
} from "./write-queue.js";

type S = components["schemas"];
type WireMessage = S["Message"];
type WireReactionChange = S["ReactionChange"];
/** The `member.read` and `member.delivered` frames' payload (README, socket protocol). */
interface WireReadReceipt {
  conversation_id: string;
  user_id: string;
  seq: number;
}
/** Where the client's connection stands, as `state` and `connection.changed` give it. */
export type ConnectionState = "connecting" | "connected" | "offline";

/** The close code Core sends when the socket's user token expires (README). */
const TOKEN_EXPIRED = 4001;
/** How often collected acks go out: as often as Core stores them. */
const ACK_INTERVAL_MS = 500;
/**
 * The most ack frames sent per interval: 10 a second, half of the socket's 20 frames a
 * second, leaving the rest for sends, reads, typing and pings.
 */
const ACKS_PER_INTERVAL = 5;
/** The close code for a socket that may not stay open, such as a deactivated user's. */
const FORBIDDEN = 4003;
/** The longest delay a timer takes; a longer one overflows and fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How many times a catch-up is tried again for a pushed message history did not reach yet. */
const CATCH_UP_TRIES = 5;
/**
 * The refusals no retry gets past, by code: a socket closes with the code as its 4003
 * reason, and a token function's server may refuse with it too.
 */
const STOPPING: Record<string, { message: string; status: number }> = {
  user_deactivated: {
    message: "The user is deactivated. Your server can reactivate it with users.setFlags.",
    status: 403,
  },
  agent_user: {
    message: "The user is an agent, so only your server acts as it, with the secret key.",
    status: 403,
  },
  environment_deleted: {
    message: "The app this environment belongs to is being deleted, so it takes no connections.",
    status: 403,
  },
  // Its users are deleted with the rest of its test data, so no token gets back in.
  environment_clearing: {
    message:
      "This test environment's data is being deleted, so it takes no connections. Its users are gone; create them again once it ends.",
    status: 409,
  },
};
const STOPPING_CODES = new Set(Object.keys(STOPPING));
/**
 * How long after a ping that reconnectNow() sends the socket has to show it is alive,
 * when the network changed under a socket that looked connected.
 */
const LIVENESS_CHECK_MS = 5_000;

/** The `message.delta` frame's payload. */
interface WireDelta {
  conversation_id: string;
  message_id: string;
  offset: number;
  text: string;
}

/** The `agent_status` frame's payload: `state` null once the reply ended. */
interface WireAgentStatus {
  conversation_id: string;
  message_id: string;
  user_id: string;
  state: AgentState | null;
  label: string | null;
}

/**
 * What the server answers about a reply: a sync's or getReply's reply as it is now, or a
 * stop's ended reply with its stored message.
 */
type ReplyAnswer = S["Reply"] | S["ReplyAnswer"];

/** The `typing` frame's payload (API reference, chat.v1). */
interface WireTyping {
  conversation_id: string;
  user_id: string;
  state: TypingState;
}

/**
 * How often typing() refreshes a `start`. Core forwards at most one per 2 seconds per
 * conversation, a `stop` in between included; refreshing a little slower keeps
 * network jitter from making Core drop one, and two refreshes still fit in the expiry.
 */
const TYPING_INTERVAL_MS = 3_000;
/** A `start` not refreshed within this long has ended (API reference, chat.v1). */
const TYPING_EXPIRY_MS = 6_000;

/**
 * A device id's form (openapi.yaml `DeviceId`): not only dots, which URLs read as path
 * segments. The server refuses a hello with another.
 */
const DEVICE_ID = /^(?!\.+$)[A-Za-z0-9_.:@-]{1,128}$/;

/**
 * Per store (the underlying one, see underlyingStore), the client that started using it
 * last: one client reads and writes it at a time.
 */
const holders = new WeakMap<ChatStore, ChatClient>();
/** Orders the clients' first uses of their stores, across the awaits of promised ones. */
let claims = 0;

/** The largest page `listMessages` returns (openapi.yaml). */
const MAX_PAGE = 200;
/** Message writes a conversation keeps to try again while its store fails (see #save). */
const MAX_UNSAVED_WRITES = 100;

export interface ChatClientOptions {
  /**
   * A user token, or a function that fetches a fresh one from your backend. The function
   * is called for every connect and API call, so the client survives token expiry; a
   * fixed token ends the connection for good when it expires.
   */
  token: string | (() => Promise<string>);
  /** Defaults to ws://localhost:4000/v1 */
  wsUrl?: string;
  /** Defaults to http://localhost:8080/v1 (used for gap fetches). */
  apiUrl?: string;
  /**
   * `auto` (the default) connects over a WebSocket and, where a network blocks them,
   * over HTTP long-polling with the same frames: after a socket fails to bring the
   * server's welcome twice in a row, or within 5 seconds, if a long-poll session opens. On
   * long-polling it tries a WebSocket again every 10 minutes and on `reconnectNow()`, and
   * moves back once one is welcomed. `websocket` never falls back.
   */
  transport?: "auto" | "websocket";
  /**
   * Where long-poll sessions open. Defaults to `${apiUrl}/realtime`, which the API host
   * routes to the realtime server.
   */
  longPollUrl?: string;
  /**
   * The id this install registers for pushes with (`registerDevice`): 1 to 128 letters,
   * digits or `_ - . : @`, kept for the install. The socket names it, so a push skips the
   * device when it already showed the message in the foreground. Without it, the client
   * names the store's `deviceId()` when the store has one, as @pingspan/react-native's does.
   */
  deviceId?: string;
  /**
   * Where the client keeps the messages it delivered and where each conversation's delivery
   * continues. Defaults to a MemoryStore, which lasts as long as the client; a store that
   * outlives the app, such as @pingspan/react-native's, lets `stored()` show a
   * conversation without the network and a restarted app catch up from where it stopped.
   * One client uses a store at a time: the first connect(), conversation(), send or read
   * of a new client takes it over, and the client before it reads and writes it no more.
   * A promise of a store, such as `openSQLiteStore()`'s, works too: the client waits for it
   * where it needs the store, so it can be created before the store opens. Clients given
   * the same promise, or the store it opened, use one store. One that rejects fails each store call,
   * reported as `store.error`.
   */
  store?: ChatStore | Promise<ChatStore>;
  /**
   * Keeps the files on the device a send attaches (`{ file: { uri } }`) until the send
   * uploads them, which may be after a restart: an image picker's file is often
   * temporary. `@pingspan/react-native/expo-file-system` gives one. Without it, the send
   * keeps the URI as given.
   */
  files?: FileKeeper;
  /**
   * The user the token is for. Pass it with a store that outlives the app: the client then
   * clears a store another user left, as when an app ended without signOut(), before it
   * shows anything from it. It does so on the first connect(), conversation(), send or read,
   * never in the constructor.
   */
  userId?: string;
}

/**
 * Keeps a file on the device while its send waits in the queue: `keep` copies it where the
 * app keeps files and answers the copy's URI, with the original's media type when the
 * keeper can tell it (an Android `content://` file has no extension to tell it by later);
 * `release` removes a copy once its send was stored or discarded.
 */
export interface FileKeeper {
  keep(uri: string): Promise<KeptFile>;
  release(uri: string): Promise<void>;
  /**
   * Where a copy kept on an earlier run is now, called as the saved queue is read: iOS
   * moves an app's folders when the app is updated, so a copy's saved URI can go stale.
   * Without it, saved URIs are used as they are.
   */
  locate?(uri: string): string;
}

/** A copy a FileKeeper made: its URI, and the original's media type when known. */
export interface KeptFile {
  uri: string;
  contentType?: string;
}

/** Whether the app is on screen, as `setAppState` tells the server. */
export type AppState = "foreground" | "background";

interface Pending {
  frame: { op: string; ref: string; d: unknown };
  /** Receives the reply's `d`, which the op's caller maps. */
  resolve: (d: unknown) => void;
  reject: (e: Error) => void;
  /** About now (sendFrameNow): fails when its connection ends, never sent on the next one. */
  now?: true;
}

type Listener<T> = (value: T) => void;

/** What each ChatClient event passes to its listeners. */
interface ClientEvents {
  "connection.changed": ConnectionState;
  /**
   * The connection moved to long-polling, where the network blocks WebSockets, or back.
   * Count it to see how many of your users sit behind such networks.
   */
  "transport.changed": Transport;
  error: ChatError;
  /**
   * A store call failed. Delivery goes on without it, so what the store holds may be
   * behind what was emitted; after a failed write the store keeps its position from
   * before it, so the next run with this store catches up from there.
   */
  "store.error": unknown;
}

/**
 * A member read the conversation up to `seq`: a read receipt. `userId` is another member,
 * or you, when you read on another device.
 */
export interface ReadReceipt {
  conversationId: string;
  userId: string;
  seq: number;
}

type TypingState = "start" | "stop";

/**
 * Another member started or stopped typing. A `stop` also comes on its own when a `start`
 * is not refreshed within 6 seconds, so a member whose device went away stops typing.
 */
export interface TypingEvent {
  conversationId: string;
  userId: string;
  state: TypingState;
}

/**
 * What the agent writing an AI reply is doing changed: `status` is what it does now, or
 * null once the reply ended or its agent stopped saying.
 */
export interface AgentStatusEvent {
  conversationId: string;
  messageId: string;
  status: AgentStatus | null;
}

/**
 * Another member's devices received the conversation up to `seq`, or that member sent the
 * message at `seq`: a delivery receipt. Your own devices acknowledge every message they
 * receive, so the other members get yours.
 */
export type DeliveryReceipt = ReadReceipt;

/** A message: by its id, or by its client_message_id while its send is still queued. */
export type MessageRef = string | { clientMessageId: string };

/**
 * Where a message stands, for the app to draw as it likes. A send the server has not
 * stored yet is `queued` (saved on the device, waiting for the connection or for the wait
 * the server asked for), `sending` (on the wire, answer not back yet) or `failed` (the
 * server refused it; retry or discard it). A stored message is `sent`, `delivered` once
 * another member's device received it, and `read` once another member read it.
 */
export type MessageStatus = "queued" | "sending" | "failed" | "sent" | "delivered" | "read";

/**
 * A send the server has not stored yet, with its status and, when `failed`, why. Show it
 * after the messages delivered; `message.sent` names the message it became once it is
 * stored. A clientMessageId is unique per sender only: another member's message can carry
 * the same one, so match a stored message to a send by `message.sent`, never by its
 * clientMessageId.
 */
export interface LocalMessage {
  clientMessageId: string;
  conversationId: string;
  /** What the message is in your app, as the send set it, or null. */
  customType: string | null;
  text: string | null;
  attachments: AttachmentInput[];
  parentMessageId: string | null;
  /**
   * The quote of the message it replies to, taken when the send was queued from the
   * messages `handle.state` shows, then the store, never the network; null when neither
   * held it, or it replies to nothing. `handle.state` keeps it current.
   */
  parent: MessageParent | null;
  mentionedUserIds: string[];
  mentionAll: boolean;
  metadata: Record<string, unknown>;
  status: Extract<MessageStatus, "queued" | "sending" | "failed">;
  error: WriteError | null;
  /**
   * The seq of the newest message the conversation held when the send was queued or last
   * retried, or of a send of yours stored ahead of it in the queue after that;
   * `handle.state` shows a failed send right after it, so messages that arrive later show
   * below it. Null when the conversation was not read yet, or for a send an
   * SDK version before it queued: such a send shows at the end.
   */
  afterSeq: number | null;
}

/** A queued send the server stored: `message` is what it became. */
export interface SentMessage {
  clientMessageId: string;
  message: Message;
}

/**
 * One of your reactions the server has not answered yet: add `kind` to `message` (or take
 * it off, when `added` is false) in what the app shows, as yours, until `reaction.sent` or
 * `reaction.unsent` names `writeId`. `handle.state` does this itself.
 */
export interface PendingReaction {
  writeId: string;
  conversationId: string;
  /** The message: its id, or a send's clientMessageId while that send was queued. */
  message: MessageRef;
  kind: string;
  added: boolean;
  status: Extract<MessageStatus, "queued" | "sending">;
  /** When the reaction was made, on this device. */
  createdAt: string;
}

/** The server applied one of your pending reactions: `message` is the message after it. */
export interface SentReaction {
  writeId: string;
  message: Message;
}

/**
 * One of your deletes the server has not answered yet: show `message` deleted (a
 * tombstone) in what the app shows until `delete.sent` or `delete.unsent` names `writeId`.
 * `handle.state` does this itself.
 */
export interface PendingDelete {
  writeId: string;
  conversationId: string;
  /** The message: its id, or a send's clientMessageId while that send was on its way. */
  message: MessageRef;
  status: Extract<MessageStatus, "queued" | "sending">;
  /** When the delete was made, on this device. */
  createdAt: string;
}

/** The server applied one of your pending deletes: `message` is its tombstone. */
export interface SentDelete {
  writeId: string;
  message: Message;
}

/**
 * One of your edits of a message the server has not answered yet: show `edit` on `message`
 * (its text, its metadata or both) in what the app shows until `edit.sent` or
 * `edit.unsent` names `writeId`. `handle.state` does this itself. An edit of a send still
 * queued rewrites the send instead, and is never pending itself.
 */
export interface PendingEdit {
  writeId: string;
  conversationId: string;
  /** The message: its id, or a send's clientMessageId while that send was on its way. */
  message: MessageRef;
  edit: MessageEdit;
  status: Extract<MessageStatus, "queued" | "sending">;
  /** When the edit was made, on this device. */
  createdAt: string;
}

/** The server applied one of your pending edits: `message` is the message after it. */
export interface SentEdit {
  writeId: string;
  message: Message;
}

/** The server refused a queued write for good; undo what the app showed for it. */
export interface FailedWrite {
  write: QueuedWrite;
  error: ChatError;
}

interface Waiter {
  resolve: (r: WriteResult | null) => void;
  reject: (e: Error) => void;
}

/** What each ConversationHandle event passes to its listeners. */
interface ConversationEvents {
  "message.new": Message;
  /**
   * A message you hold was edited, its attachments relabeled, or its links renewed
   * (renewLinks()); this is it as it is now.
   */
  "message.updated": Message;
  /** A message you hold was deleted for everyone; this is its tombstone, with the same seq. */
  "message.deleted": Message;
  /** A member reacted to a message you hold; `message` is the message after it. */
  "reaction.added": ReactionChange;
  /** A member removed a reaction to a message you hold; `message` is the message after it. */
  "reaction.removed": ReactionChange;
  "member.read": ReadReceipt;
  "member.delivered": DeliveryReceipt;
  typing: TypingEvent;
  /**
   * An AI reply streaming in the conversation grew: its new text, live only and
   * never stored. Deltas join without overlap; one from offset 0 replaces the text, after
   * the client repaired a gap. `handle.state` shows the text in the reply's message.
   */
  "message.delta": MessageDelta;
  /** The agent writing an AI reply is doing something else, or stopped saying. */
  "agent.status": AgentStatusEvent;
  /** The conversation's state, expiry or metadata changed, as you see it now. */
  "conversation.updated": Conversation;
  /** The conversation was deleted for every member; it takes no more sends or reads. */
  "conversation.deleted": { conversationId: string };
  /**
   * The server's history no longer has what this device held of the conversation, as
   * after a restore of the service's data: what the store held of it is deleted, and
   * load() shows it as it is now.
   */
  "history.reset": { conversationId: string };
  /**
   * A message replies quote changed: it was edited, relabeled or deleted, whether you hold
   * it or not. Update the `parent` of each reply whose `parentMessageId` is its `id`, as
   * `handle.state` does; this is the newest quote of it.
   */
  "quote.updated": QuotedMessage;
  /** A send was queued, merged with an edit, or changed status; see pending(). */
  "message.pending": LocalMessage;
  /**
   * A queued send left the queue without being sent: it was discarded, or deleted before
   * it went. Remove it from what the app shows; this is the send as it last was.
   */
  "message.unsent": LocalMessage;
  /**
   * A queued send was stored: replace the send shown for `clientMessageId` with `message`.
   * `message.new` brings the message too, before or after this.
   */
  "message.sent": SentMessage;
  /** The server refused a queued write for good: undo what the app showed for it. */
  "write.failed": FailedWrite;
  /** One of your reactions was queued or changed status; see pendingReactions(). */
  "reaction.pending": PendingReaction;
  /**
   * The server applied one of your pending reactions: stop showing it as pending, and show
   * `message`. `reaction.added` or `reaction.removed` brings the change too, before or
   * after this.
   */
  "reaction.sent": SentReaction;
  /**
   * One of your pending reactions left the queue unapplied: the server refused it (then
   * `write.failed` came first), it was discarded, or the opposite reaction cancelled it.
   * Stop showing it; this is the reaction as it last was.
   */
  "reaction.unsent": PendingReaction;
  /** One of your deletes was queued or changed status; see pendingDeletes(). */
  "delete.pending": PendingDelete;
  /**
   * The server applied one of your pending deletes: stop showing it as pending, and show
   * `message`, its tombstone. `message.deleted` brings it too, before or after this.
   */
  "delete.sent": SentDelete;
  /**
   * One of your pending deletes left the queue unapplied: the server refused it (then
   * `write.failed` came first, with the server's reason), or it was discarded. Show the
   * message again; this is the delete as it last was.
   */
  "delete.unsent": PendingDelete;
  /** One of your edits of a stored message was queued or changed status; see pendingEdits(). */
  "edit.pending": PendingEdit;
  /**
   * The server applied one of your pending edits: stop showing it as pending, and show
   * `message`. `message.updated` brings it too, before or after this.
   */
  "edit.sent": SentEdit;
  /**
   * One of your pending edits stopped waiting unapplied: the server refused it (then
   * `write.failed` came first, with the server's reason, and it stays failed in the queue
   * for retry() or discard()), or it was discarded. Show the message as it is again.
   */
  "edit.unsent": PendingEdit;
}

/** The error an open fails with when its socket closes before the server said welcome. */
const closedBeforeWelcome = (code: number): ChatError =>
  new ChatError(`WebSocket closed before welcome (code ${code}).`, "connect_failed", code);

/** The key of the upload of attachment `i` of send `id` (see `#uploads`). */
const uploadKey = (id: string, i: number): string => `${id} ${i}`;

export class ChatClient {
  readonly #token: () => Promise<string>;
  readonly #renewable: boolean;
  readonly #wsUrl: string;
  readonly #longPollUrl: string;
  /** False when the app asked for WebSockets only. */
  readonly #fallBack: boolean;
  #transport: TransportState = INITIAL_TRANSPORT;
  /** The next try of a WebSocket while on long-polling; null otherwise. */
  #probeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Closes the WebSocket a probe has open, before its welcome; null when none is. */
  #endProbe: (() => void) | null = null;
  #probing = false;
  readonly #http: HttpOptions;
  /** @internal The app's file keeper (`files`), or null. */
  readonly files: FileKeeper | null;
  /**
   * The files a queued send uploaded in this run, by send and attachment (`uploadKey`),
   * until the send leaves the queue: a replay within the hour attaches the same file
   * instead of uploading it again.
   */
  readonly #uploaded = new Map<string, { file: ManagedFile; until: number }>();
  readonly #deviceId: string | undefined;
  /** The device id the socket names: the option's, or the store's once read; see deviceId(). */
  #helloDeviceId: string | undefined;
  #deviceIdRead: Promise<string | undefined> | null = null;
  readonly #store: ChatStore;
  readonly #userId: string | undefined;
  /** The `sub` of the latest token read, or null before one was. */
  #tokenUser: string | null;
  /**
   * Set once a token function returned another user's token. Kept apart from #failure,
   * which signOut() replaces, so no request goes out with that token even after it.
   */
  #userChanged: ChatError | null = null;
  /**
   * Whether the store may be read: it holds this user's data or none (see `userId`). Null
   * until the first connect(), conversation(), send or read needs it (see storeOwned()).
   */
  #storeOwned: Promise<boolean> | null = null;
  /**
   * This client's own owner check, kept after a release replaces #storeOwned, so an older
   * client's signOut() can wait for it; null until the first use.
   */
  #claimed: Promise<boolean> | null = null;
  /** When this client started using its store (`claims`), for the holder of a promised one. */
  #claimSeq = 0;
  /** Set by signOut(): handles opened since read and write nothing in the store. */
  #signedOut = false;
  /** The write queue's store writes in flight, which a release waits for. */
  readonly #queueWrites = new Set<Promise<unknown>>();
  /** signOut()'s clear of the store, which a release waits for; null until it starts. */
  #clearing: Promise<void> | null = null;
  /**
   * signOut()'s close of the handles it took out of #conversations, whose saves a release
   * waits for; null until it starts.
   */
  #handlesClosing: Promise<unknown> | null = null;
  readonly #writes: WriteQueue;
  /** Per queued write id, the callers waiting for its answer. */
  readonly #waiting = new Map<string, Waiter[]>();
  /** The app state last set, sent again after every reconnect; null until set. */
  #appState: AppState | null = null;
  #ws: SocketLike | null = null;
  #state: ConnectionState = "offline";
  /** Ends the reconnect loop's backoff early; null while it is not waiting one out. */
  #endBackoff: (() => void) | null = null;
  /** Ends the reconnect loop's wait for the server's advised delay: only disconnect() does. */
  #endAdvisedWait: (() => void) | null = null;
  /** Waits that end with the connection they started on: see waitOnConnection(). */
  readonly #connectionWaits = new Set<() => void>();
  #stopped = false;
  /** Why the client stopped for good; connect() and sends fail with it from then on. */
  #failure: ChatError | null = null;
  #attempt = 0;
  #connection = 0;
  /** The wait the server advised in its last `reconnect` frame, for the next reconnect. */
  #advisedWaitMs: number | null = null;
  /**
   * Refs of frames refused with rate_limited, and of frames made after the first of them,
   * in the order they were made; sent one per wait so they keep that order.
   */
  #held: string[] = [];
  #heldTimer: ReturnType<typeof setTimeout> | null = null;
  /** The held frame sent again and not yet answered; the next waits for its reply. */
  #heldInFlight: string | null = null;
  /** The wait between held frames: the retry_after_ms of the latest refusal. */
  #heldWaitMs = 1_000;
  /** Bumped by connect() and by each reconnect loop, so only the newest one opens. */
  #reconnectRun = 0;
  /** Counts disconnect() calls: an opening still waiting for its token when one comes stops. */
  #disconnects = 0;
  #nextRef = 1;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  /** Frames heard on the current socket, so a ping can tell whether anything came back. */
  #frames = 0;
  /** #frames when the heartbeat sent its last ping, or null before its first. */
  #framesAtPing: number | null = null;
  /** The check reconnectNow() started on a socket that looks connected. */
  #aliveCheck: ReturnType<typeof setTimeout> | null = null;
  /** The connect() whose opening is in flight, for a call that overlaps it. */
  #connecting: { done: Promise<void>; disconnects: number } | null = null;
  /** The highest received seq per conversation not yet acknowledged to the server. */
  readonly #acks = new Map<string, number>();
  #ackTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #pending = new Map<string, Pending>();
  readonly #conversations = new Map<string, ConversationHandle>();
  /**
   * The saves of released handles still on their way (see forgetHandle()), each with its
   * conversation's id.
   */
  readonly #releasedSaves = new Map<Promise<void>, string>();
  /** Set once a newer client took the store over: see storeTakenOver. */
  #storeTakenOver = false;
  readonly #inbox = new Inbox(this);
  readonly #presence = new Presence(this);
  readonly #linkPreviews = new LinkPreviews(async (link) => {
    const url = lookupUrl(link);
    const r = await this.rest<S["LinkPreviewResult"]>("GET", `/link_preview${query({ url })}`);
    return r.link_preview ? toLinkPreview(r.link_preview) : null;
  });
  readonly #listeners: { [E in keyof ClientEvents]: Set<Listener<ClientEvents[E]>> } = {
    "connection.changed": new Set(),
    "transport.changed": new Set(),
    error: new Set(),
    "store.error": new Set(),
  };

  constructor(opts: ChatClientOptions) {
    const t = opts.token;
    if (typeof t === "string" && isServerCredential(t)) throw new SecretKeyInClientError();
    this.#tokenUser = typeof t === "string" ? tokenSubject(t) : null;
    this.#token =
      typeof t === "string"
        ? async () => t
        : () => {
            // The same promise, read on the side: a token read takes no extra tick.
            // As `await t()` took it: a function that returns the token itself works too.
            const token = Promise.resolve(t());
            token.then(
              (read) => {
                const known = this.userId;
                const sub = tokenSubject(read);
                // A token for someone else: this client's queue, store and socket are the
                // first user's, so nothing more goes out with it. It runs before the
                // caller's await resumes, which then finds the client stopped.
                if (sub !== null && known !== null && sub !== known) {
                  this.#userChanged ??= userChanged(known, sub);
                  if (!this.#failure) this.#stopFor(this.#userChanged);
                  return;
                }
                this.#tokenUser = sub ?? this.#tokenUser;
                // The reactions shown as this user's can show now, or as the new user's.
                if (this.userId !== null && this.userId !== known)
                  for (const handle of this.#conversations.values()) handle.userKnown();
              },
              () => undefined,
            );
            return token;
          };
    this.#renewable = typeof t !== "string";
    this.#wsUrl = opts.wsUrl ?? "ws://localhost:4000/v1";
    this.#http = {
      baseUrl: opts.apiUrl ?? LOCAL_API_URL,
      // A token function can answer a server credential too: it never leaves the device.
      credential: async () => {
        const token = await this.#token();
        if (isServerCredential(token)) throw new SecretKeyInClientError();
        if (this.#userChanged) throw this.#userChanged;
        return token;
      },
    };
    this.files = opts.files ?? null;
    this.#longPollUrl = opts.longPollUrl ?? `${this.#http.baseUrl}/realtime`;
    this.#fallBack = (opts.transport ?? "auto") === "auto";
    if (opts.deviceId !== undefined && !DEVICE_ID.test(opts.deviceId))
      throw new Error("deviceId must be 1 to 128 letters, digits or the characters _ - . : @.");
    this.#deviceId = opts.deviceId;
    this.#helloDeviceId = opts.deviceId;
    // Nothing here touches the store or the network, like TanStack Query's QueryClient: a
    // framework may create a client and throw it away, as React does with a state
    // initializer under StrictMode, and that client must not clear the store the kept one
    // uses. The store is first read on connect(), conversation(), a send or a read.
    this.#store = storeFor(opts.store ?? new MemoryStore());
    this.#userId = opts.userId;
    const owned = ownedWrites(
      this.#store,
      () => this.storeOwned(),
      (write) => {
        this.#queueWrites.add(write);
        void write.finally(() => this.#queueWrites.delete(write)).catch(() => undefined);
      },
    );
    this.#writes = new WriteQueue({
      store: {
        ...owned,
        writes: async () => (await owned.writes()).map((w) => located(w, this.files)),
      },
      connected: () => this.#state === "connected",
      dispatch: (w) => this.#dispatch(w),
      backoffMs,
      changed: (w, outcome) => this.#writeChanged(w, outcome),
      reportStoreError: (e) => this.reportStoreError(e),
    });
  }

  /**
   * Takes the store over from the client that used it before, if any: that client stops
   * writing to it, and the store work it started ends before this one reads or clears
   * anything. Without this, a page load of the old user still in flight when a new
   * user's client checks the store's owner would save the old user's messages into a
   * store now marked as the new user's. Then checks the owner (see `userId`).
   */
  async #claim(): Promise<boolean> {
    this.#claimSeq = ++claims;
    // Before any await for a store given as it is: the client after this one must find
    // this one. A promised store is known once it opens; a client given that store itself
    // that started using it meanwhile is newer, so this one yields to it and uses nothing.
    // A client that took the store over to clear it at sign-out is not one to yield to:
    // this one waits for that clear in its release instead.
    const known = this.#holderKey();
    const key = "then" in known ? await known : known;
    const previous = holders.get(key);
    if (
      previous !== undefined &&
      previous !== this &&
      !previous.#signedOut &&
      previous.#claimSeq > this.#claimSeq
    ) {
      return false;
    }
    holders.set(key, this);
    if (previous !== undefined && previous !== this) await previous.#release();
    return this.#userId === undefined ? true : this.#own(this.#userId);
  }

  /** The store this client's holder entry is under: synchronous for a store given as it is. */
  #holderKey(): ChatStore | Promise<ChatStore> {
    return underlyingStore(this.#store);
  }

  /**
   * When a newer client starts using this client's store: this client reads and writes
   * nothing in it from then on, whichever user the newer one is for. Stops every read and
   * write of the store, then resolves once the writes already
   * started, and the owner check, have ended. The newer client's own check comes next.
   */
  async #release(): Promise<void> {
    // Closes the released handles too, which are out of #conversations: see storeTakenOver.
    this.#storeTakenOver = true;
    // A check already started ends first: it may be clearing the store or marking it.
    const owned = this.#storeOwned;
    this.#storeOwned = Promise.resolve(false);
    await Promise.allSettled([
      ...[...this.#conversations.values()].map((c) => c.close()),
      ...this.#releasedSaves.keys(),
      ...this.#queueWrites,
      owned,
      this.#handlesClosing,
      this.#clearing,
    ]);
  }

  /**
   * The install's id: the `deviceId` option, or else the store's `deviceId()` (read once it
   * gave an answer), or undefined when neither gives one. A store that fails to give one
   * reports `store.error` and resolves undefined; the next call reads it again.
   */
  deviceId(): Promise<string | undefined> {
    // The handler runs after the assignment, even for a store that throws at once.
    this.#deviceIdRead ??= this.#readDeviceId().catch((e: unknown) => {
      // A failure is not kept: the next connect or registerDevice reads the store again, so
      // a store that failed once (still locked, busy) does not leave the install unnamed.
      this.#deviceIdRead = null;
      this.reportStoreError(e);
      return undefined;
    });
    return this.#deviceIdRead;
  }

  async #readDeviceId(): Promise<string | undefined> {
    if (this.#deviceId !== undefined || this.#store.deviceId === undefined) return this.#deviceId;
    const id = await this.#store.deviceId();
    if (id === undefined) return undefined;
    if (!DEVICE_ID.test(id))
      throw new Error(`The store's deviceId ${JSON.stringify(id)} is not a valid device id.`);
    this.#helloDeviceId = id;
    return id;
  }

  /**
   * Clears the store, first releasing the copies the file keeper made for the sends it
   * keeps: a queue this client never read, or another user's, goes with the store, and
   * their files must not stay on the device.
   */
  async #clearStore(): Promise<void> {
    if (this.files !== null) {
      const saved = await this.#store.writes().catch(() => []);
      for (const w of saved) {
        const at = located(w, this.files);
        if (at.kind === "send") this.releaseKept(at);
      }
    }
    await this.#store.clear();
  }

  /** Clears a store another user's data is in, and marks it this user's. */
  async #own(userId: string): Promise<boolean> {
    try {
      const owner = await this.#store.owner();
      if (owner === userId) return true;
      if (owner !== null) await this.#clearStore();
      await this.#store.saveOwner(userId);
      return true;
    } catch (e) {
      // A store whose owner is unknown may hold another user's messages: leave it unread.
      this.reportStoreError(e);
      return false;
    }
  }

  get state(): ConnectionState {
    return this.#state;
  }

  /** How the connection travels: `websocket`, or `long_poll` where a network blocks them. */
  get transport(): Transport {
    return this.#transport.mode;
  }

  /** @internal Counts welcomes, so work tied to one connection can tell when it ended. */
  get connection(): number {
    return this.#connection;
  }

  /**
   * `connection.changed` reports every state change. `error` reports a failure the client
   * cannot recover from; it has stopped reconnecting, and its queued sends, later sends and
   * later connect() calls reject with the same error. Today that is `token_expired` or
   * `token_revoked` for a fixed token, `user_deactivated`, `agent_user`,
   * `environment_deleted`, `environment_clearing`, `user_changed` when a token function
   * returns another user's token, or the reason of any other refusal the server closes
   * the socket with (code 4003), which a newer server may add.
   */
  on<E extends keyof ClientEvents>(event: E, fn: Listener<ClientEvents[E]>): () => void {
    const listeners: Set<Listener<ClientEvents[E]>> = this.#listeners[event];
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /**
   * Opens the socket and resolves once the server has said welcome. A call while
   * connected does nothing, and one while another call is opening waits for that opening.
   * After an `error` it
   * rejects with that error: a fixed token that expired never works again, so create a new
   * client with a new token instead. A disconnect() while the token is read or before the
   * server says welcome cancels it: it rejects with `connect_cancelled`, which is not a
   * failure, and opens no socket. A token function that fails rejects it too, and the
   * client then keeps trying with backoff, as after a socket that closed before welcome.
   */
  async connect(): Promise<void> {
    if (this.#failure) throw this.#failure;
    // Connected already: the working socket stays.
    if (this.#state === "connected" && this.#ws !== null && !this.#stopped) return;
    // An opening in flight that no disconnect() cancelled: this call waits for it too, so
    // every caller hears how it ended. One whose socket already closed has set the state to
    // offline first, so a listener that answers "offline" with connect() opens anew.
    const opening = this.#connecting;
    if (
      opening !== null &&
      opening.disconnects === this.#disconnects &&
      this.#state === "connecting"
    )
      return opening.done;
    const entry = { done: this.#connectNow(), disconnects: this.#disconnects };
    this.#connecting = entry;
    void entry.done
      .finally(() => {
        if (this.#connecting === entry) this.#connecting = null;
      })
      .catch(() => undefined);
    return entry.done;
  }

  async #connectNow(): Promise<void> {
    this.#stopped = false;
    // The first connect starts the store's work: the read of the queued writes, which checks
    // the store's owner first. The welcome's drain waits for it.
    void this.#writes.load();
    // A reconnect loop waiting its turn leaves the opening to this call.
    const run = ++this.#reconnectRun;
    try {
      await this.#open();
    } catch (e) {
      // A token function that failed opened no socket, so no close starts the reconnect
      // loop and the state stays at connecting: start the loop here, unless disconnect(),
      // a newer connect() or a close's own loop took over.
      if (
        !this.#stopped &&
        this.#state === "connecting" &&
        run === this.#reconnectRun &&
        !(e instanceof SecretKeyInClientError) &&
        !(e instanceof ChatError && e.code === "connect_cancelled")
      ) {
        // As in the loop: a token server that refuses the user never succeeds.
        if (e instanceof ChatError && STOPPING_CODES.has(e.code)) this.#stopFor(e);
        else void this.#reconnect();
      }
      throw e;
    }
  }

  async disconnect(): Promise<void> {
    this.#stopped = true;
    this.#disconnects++;
    // The reconnect loop's timer would only keep the process awake to find it stopped.
    this.#endBackoff?.();
    this.#endAdvisedWait?.();
    this.#advisedWaitMs = null;
    this.#releaseHeld();
    this.#stopHeartbeat();
    // Collected acks stay for the next connect(); the timer would only find the client offline.
    if (this.#ackTimer !== null) clearTimeout(this.#ackTimer);
    this.#ackTimer = null;
    // A wait for the server's pace ends with the socket; the next welcome drains again.
    this.#writes.interrupt();
    this.#presence.pause();
    this.#inbox.pause();
    this.#stopProbes();
    this.#endProbe?.();
    this.#ws?.close(1000);
    this.#ws = null;
    this.#setState("offline");
    for (const c of this.#conversations.values()) c.endTyping();
  }

  /**
   * Disconnects and deletes what the store holds, so the next user of the device sees
   * none of it. Sends not yet answered reject with `signed_out`, as do later sends and
   * connect() calls. Create a new client for the next user.
   */
  async signOut(): Promise<void> {
    // First, so a handle opened from here on saves nothing. The frames still queued are
    // discarded, not sent: their sends reject, as do later sends and connects.
    this.#signedOut = true;
    this.#inbox.unread.stop();
    this.#linkPreviews.stop();
    this.#fail(
      new ChatError("Signed out: create a new client for the next user.", "signed_out", 0),
    );
    await this.disconnect();
    const handles = [...this.#conversations.values()];
    this.#conversations.clear();
    // A save already queued finishes first, so none lands after the store is cleared. A
    // failed one must not keep the store from being cleared.
    // A newer client's release waits for them too: they are out of #conversations now.
    this.#handlesClosing = Promise.allSettled([
      ...handles.map((c) => c.close()),
      ...this.#releasedSaves.keys(),
    ]);
    await this.#handlesClosing;
    // Their callers were answered with `signed_out` above; the queue goes with the store,
    // and the copies of the files its sends kept go with it.
    for (const w of await this.#writes.forget()) if (w.kind === "send") this.releaseKept(w);
    // The queue saves nothing after forget(), but a save it started may still be on its
    // way: a store may run a clear while a write is in flight, so that save would land
    // after the clear and give this user's writes to the next one.
    await Promise.allSettled([...this.#queueWrites]);
    // An owner check a handle started ends first, so it clears and marks nothing after this
    // clear. One never started stays so: the store is cleared without it.
    await this.#storeOwned;
    const key = await this.#holderKey();
    const holder = holders.get(key);
    // A newer client for another user cleared what this user left on its first use: the
    // store is its user's now, not this one's to clear. Its check ends first, so the
    // store holds nothing of this user once this resolves; a check that failed cleared
    // nothing and reads nothing, so this client clears the store itself.
    if (
      holder !== undefined &&
      holder !== this &&
      this.#userId !== undefined &&
      holder.#userId !== undefined &&
      holder.#userId !== this.#userId &&
      holder.#claimed !== null &&
      (await holder.#claimed)
    )
      return;
    // Otherwise the store may hold this user's data, even when another client for the same
    // user, or one told no user, uses it: take it over, so that client writes nothing more
    // into it, and clear it. The release is part of the clear a newer client's release
    // waits for, so a client that starts using the store meanwhile checks the owner only
    // after this clear, not before it.
    holders.set(key, this);
    this.#claimSeq = ++claims;
    this.#clearing = (async () => {
      if (holder !== undefined && holder !== this) await holder.#release();
      await this.#clearStore();
    })();
    await this.#clearing;
    // Cleared: the next client has nothing of this one to wait for, and the store no longer
    // keeps this client alive.
    if (holders.get(key) === this) holders.delete(key);
  }

  /**
   * The signed-in user's conversations, by last activity, newest first: their inbox, with
   * each conversation's unread count on the user's own member. Conversations the user hid
   * are left out unless `includeHidden` is true. `status` `pending` lists the message
   * requests waiting for the user instead, and `declined` the ones they declined. Pass
   * `nextCursor` back as `cursor` for the next page.
   */
  async listConversations(
    q: {
      limit?: number;
      cursor?: string;
      includeHidden?: boolean;
      status?: "accepted" | "pending" | "declined";
    } = {},
  ): Promise<ConversationPage> {
    const { data } = await request<S["ConversationPage"]>(
      this.#http,
      "GET",
      `/me/conversations${query(q)}`,
    );
    return toConversationPage(data);
  }

  /**
   * Block a user: your conversations with them freeze, and no new one starts in either
   * direction until you unblock. You see the conversations frozen with frozenReason
   * `blocked`; they see them frozen with no reason. Safe to repeat. Not queued: offline it
   * fails with `offline`.
   */
  async block(userId: string): Promise<void> {
    await this.onlineOnly(() => request<null>(this.#http, "PUT", apiPath`/me/blocks/${userId}`));
  }

  /**
   * Remove your block of a user. New conversations can start again; the ones it froze
   * stay frozen until the app's server makes them active. Safe to repeat. Not queued:
   * offline it fails with `offline`.
   */
  async unblock(userId: string): Promise<void> {
    await this.onlineOnly(() => request<null>(this.#http, "DELETE", apiPath`/me/blocks/${userId}`));
  }

  /**
   * @internal Runs a write that is never queued, because others see it at once and a
   * refusal later would be hard to undo (block, unblock, leave): a network error while the
   * client is not connected fails with `offline`, so the app can say so. It may still
   * have reached the server (`mayHaveApplied`); repeating it is safe.
   */
  async onlineOnly<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e) {
      if (!(e instanceof ChatError) || e.code !== "network_error" || this.#state === "connected")
        throw e;
      throw new ChatError(
        "You are offline: this change is not queued. Try again once connected.",
        "offline",
        0,
        e.requestId,
        e.docUrl,
        e.mayHaveApplied,
        e.retryAfterMs,
        e.idempotencyKey,
        e.keyGenerated,
      );
    }
  }

  /**
   * Reconnects now instead of after the rest of the backoff, as when the device's network
   * comes back. Only a backoff is cut short: a wait the server asked for (`rate_limited`,
   * a `reconnect` frame) is kept, and a client that is connecting or disconnected does
   * nothing. A connected client pings its socket and reconnects when nothing comes back
   * within 5 seconds, since a network change can leave a socket that looks open but
   * reaches no one.
   */
  reconnectNow(): void {
    this.#endBackoff?.();
    // A connected socket may not have survived the change: it shows it within seconds.
    this.#checkAlive();
    // A new network may let WebSockets through.
    void this.#probe();
  }

  /**
   * Resolves true once every write the user made has been answered, or false after
   * `timeoutMs`. Failed writes wait for the user and do not count. An app going to the
   * background waits on it for a few seconds before it disconnects, so a message sent
   * just before reaches the other person now rather than when the app comes back.
   */
  writesSettled(timeoutMs: number): Promise<boolean> {
    return this.#writes.settled(timeoutMs);
  }

  /** Whether the app is on screen, as `setAppState` last said: `foreground` until then. */
  get appState(): AppState {
    return this.#appState ?? "foreground";
  }

  /**
   * Tell the server whether the app is on screen. A push skips this device when it showed
   * the message in the foreground; in the background it gets pushes like a closed app.
   * Call it on every app state change; the client says it again after each reconnect. A
   * new connection starts in the foreground.
   */
  setAppState(state: AppState): void {
    this.#appState = state;
    // Acks collected so far belong to the state they were received in. Only an interval's
    // worth goes now: flushing them all could empty the socket's frame bucket,
    // and Core drops a refused app_state, leaving it with the old state. The rest go out
    // paced, under the new state.
    this.#flushAcks();
    this.sendNow("app_state", { state });
  }

  /**
   * Register this install for pushes with the token APNs or FCM gave it, under the
   * client's `deviceId` unless `deviceId` is given. Call it at every app start and when
   * the token changes: a device unseen for 60 days is removed, and a user keeps the 25
   * most recently seen. A token belongs to one device, so registering it moves it here
   * from any other user or device. `created` is false when it refreshed the device.
   * `backgroundSync` makes its message pushes wake the app on iOS too, to catch up in
   * the background (`content-available`); say it at every registration, since one without
   * it turns it off.
   */
  async registerDevice(d: {
    provider: string;
    token: string;
    deviceId?: string;
    backgroundSync?: boolean;
  }): Promise<Device & { created: boolean }> {
    const id = d.deviceId ?? (await this.deviceId());
    if (id === undefined)
      throw new Error("registerDevice needs a deviceId, here or in the options.");
    const { status, data } = await request<S["Device"]>(
      this.#http,
      "PUT",
      apiPath`/me/devices/${id}`,
      toWireRegistration(d),
    );
    return { ...toDevice(data), created: status === 201 };
  }

  /** The signed-in user's devices, the most recently seen first. */
  async listDevices(): Promise<Device[]> {
    const { data } = await request<S["DeviceList"]>(this.#http, "GET", "/me/devices");
    return data.data.map(toDevice);
  }

  /** Stop pushes to a device, such as this one at sign-out. Safe to repeat. */
  async removeDevice(deviceId: string): Promise<void> {
    await request<null>(this.#http, "DELETE", apiPath`/me/devices/${deviceId}`);
  }

  /**
   * Uploads a file to PingSpan's storage for the signed-in user to send: pick it, upload
   * it at once (with `onProgress` for a progress bar), then `send({ attachments: [{ fileId:
   * file.id }] })`. Answers it `ready`, with an image's preview made. Needs the network,
   * unlike the send, which the write queue keeps until it goes. A file no message
   * attaches within an hour is removed. Fails with `file_too_large` over the environment's
   * cap, and `storage_limit_reached` while the environment is at its storage limit.
   */
  upload(input: UploadInput): Promise<ManagedFile> {
    return uploadFile(this.#http, input);
  }

  /** The signed-in user's push settings. */
  async pushSettings(): Promise<PushSettings> {
    const { data } = await request<S["PushSettings"]>(this.#http, "GET", "/me/push_settings");
    return toPushSettings(data);
  }

  /**
   * Change the signed-in user's push settings: the fields given, at least one; the rest
   * keep their value. Use it for an app's notification settings screen: `notify` none
   * turns off message pushes, `messageRequests` false turns off those of requests, and
   * `pausedUntil` pauses them all for a while. Set `locale` to the language the app shows
   * (its language, script and region, as `new Intl.Locale(lang)` gives them), so pushes
   * use that language's templates; null clears it.
   */
  async updatePushSettings(s: PushSettingsUpdate): Promise<PushSettings> {
    const body = fromPushSettingsUpdate(s);
    const { data } = await request<S["PushSettings"]>(
      this.#http,
      "PATCH",
      "/me/push_settings",
      body,
    );
    return toPushSettings(data);
  }

  /** The signed-in user's presence settings. */
  async presenceSettings(): Promise<PresenceSettings> {
    const { data } = await request<S["PresenceSettings"]>(
      this.#http,
      "GET",
      "/me/presence_settings",
    );
    return toPresenceSettings(data);
  }

  /**
   * Change the signed-in user's presence settings. `invisible: true` shows the user
   * offline to everyone, with no last active time, 15 seconds after the change; the user
   * still sees the others.
   */
  async updatePresenceSettings(s: { invisible?: boolean }): Promise<PresenceSettings> {
    const body: S["UpdatePresenceSettingsRequest"] = { invisible: s.invisible };
    const { data } = await request<S["PresenceSettings"]>(
      this.#http,
      "PATCH",
      "/me/presence_settings",
      body,
    );
    return toPresenceSettings(data);
  }

  /**
   * Whether the users the app follows are online: follow the users a screen shows, and
   * the client keeps their presence current, across reconnects.
   */
  get presence(): Presence {
    return this.#presence;
  }

  /**
   * The previews of the links the user writes: follow the composer's first
   * https link (`firstLink(text)`) while it shows, and `linkPreviews.state` holds its
   * preview once the user paused. Send with `skipLinkPreview` when they dismissed it.
   */
  get linkPreviews(): LinkPreviews {
    return this.#linkPreviews;
  }

  /**
   * The signed-in user's inbox, kept current: call `inbox.sync()` once to load it, and it
   * then follows `inbox.updated` events and catches up after every reconnect.
   */
  get inbox(): Inbox {
    return this.#inbox;
  }

  /**
   * Marks every conversation read for the signed-in user, as a "Clear all" or
   * "Mark all read" button does, and resolves with the unread totals after it: every
   * conversation the inbox shows, not hidden, is read up to its latest message, and any
   * `markUnread()` mark is cleared. One request, whatever the number of conversations.
   *
   * Queued like a read, saved with the queue, and shown at once: the inbox shows every
   * conversation it holds read, and its unread totals count none of them, offline
   * included. Totals read without the inbox synced change when the server answers. The server reads up to the latest message it holds when the write reaches
   * it. The other members' devices get your `member.read` receipts shortly after, in
   * batches, not with the answer. When the server refuses it, it leaves the queue, the
   * inbox shows the conversations as the server holds them, and the promise rejects.
   */
  markAllRead(): Promise<UnreadCounts> {
    return this.enqueue({
      kind: "readAll",
      id: uuidv7(),
      conversationId: "",
      state: "queued",
      error: null,
      upTo: this.#inbox.readAllTargets(),
      idempotencyKey: uuidv4(),
    });
  }

  /**
   * The handle of a conversation: the same one on every call until it is released (see
   * `ConversationHandle.release()`), which a session opening many conversations needs to
   * keep its memory bounded.
   */
  conversation(id: string): ConversationHandle {
    let c = this.#conversations.get(id);
    if (!c) {
      c = new ConversationHandle(id, this);
      this.#conversations.set(id, c);
    }
    return c;
  }

  /**
   * @internal A released handle leaves: nothing reaches it from here on. Its saves already
   * queued still land, so sign-out and a newer client wait for them as for those of the
   * handles still held.
   */
  forgetHandle(handle: ConversationHandle, saving: Promise<void>) {
    if (this.#conversations.get(handle.id) === handle) this.#conversations.delete(handle.id);
    this.#releasedSaves.set(saving, handle.id);
    const done = () => this.#releasedSaves.delete(saving);
    saving.then(done, done);
  }

  /**
   * @internal The saves still on their way of the released handles of a conversation: a
   * newer handle of it reads the store after them, so a deletion one queued cannot land
   * after the newer handle saved.
   */
  releasedSaves(id: string): Promise<unknown> {
    const of = [...this.#releasedSaves].filter(([, c]) => c === id).map(([saving]) => saving);
    return Promise.allSettled(of);
  }

  /**
   * @internal Whether a newer client took the store over: every handle of this client,
   * released ones included, reads and writes nothing in it from then on.
   */
  get storeTakenOver(): boolean {
    return this.#storeTakenOver;
  }

  /**
   * @internal A released handle used again comes back, unless a newer one took its place
   * or the user signed out. Returns whether it did.
   */
  reopenHandle(handle: ConversationHandle): boolean {
    if (this.#signedOut || this.#conversations.has(handle.id)) return false;
    this.#conversations.set(handle.id, handle);
    return true;
  }

  // ---- internals used by ConversationHandle ----

  /**
   * Sends a queued edit with its key and the version it was made on. When that version
   * moved (412 version_mismatch), the message is read again: if its text and metadata are
   * still what the edit was made from (only a reaction moved it), the edit goes again on
   * the new version, with a new key since its precondition changed; if they already are
   * what the edit asks for, an earlier attempt applied it. Otherwise the refusal stands,
   * and the app shows the message as the server has it.
   */
  async #sendEdit(w: Extract<QueuedWrite, { kind: "edit" }>, path: string): Promise<Message> {
    const patch = (version: number | null, key: string) => {
      const headers: Record<string, string> = { "Idempotency-Key": key };
      if (version !== null) headers["If-Match"] = `"${version}"`;
      return this.rest<WireMessage>("PATCH", path, toWireEdit(w.edit), { headers });
    };
    let version = w.version;
    let key = w.idempotencyKey;
    for (let attempt = 0; ; attempt++) {
      try {
        return toMessage(await patch(version, key));
      } catch (e) {
        if (!(e instanceof ChatError) || e.code !== "version_mismatch" || w.base === null) throw e;
        if (attempt >= MAX_EDIT_REREADS) throw e;
        const now = toMessage(await this.rest<WireMessage>("GET", path));
        if (sameContent(now, applyEdit(w.base, w.edit))) return now;
        if (!sameContent(now, w.base)) throw e;
        version = now.version;
        key = uuidv4();
      }
    }
  }

  /** @internal */
  get store(): ChatStore {
    return this.#store;
  }

  /**
   * @internal Resolves with whether the store may be read and written (see `userId`). The
   * first call checks the store's owner and clears a store another user left, so this is
   * a method, not a getter a debugger or inspector could run on a client never used. After
   * signOut() a check never started stays so: the store belongs to the next user. Once a
   * newer client used the store, it resolves with false.
   */
  storeOwned(): Promise<boolean> {
    if (this.#storeOwned === null && this.#signedOut) return Promise.resolve(false);
    if (this.#storeOwned === null) {
      this.#claimed = this.#claim();
      this.#storeOwned = this.#claimed;
    }
    return this.#storeOwned;
  }

  /** @internal Whether signOut() was called. */
  get signedOut(): boolean {
    return this.#signedOut;
  }

  /**
   * The user this client acts for: the `userId` option, else the `sub` of the user token
   * once the client read one (at the first connect or request), else null. Your pending
   * reactions show as this user's.
   */
  get userId(): string | null {
    return this.#userId ?? this.#tokenUser;
  }

  /**
   * @internal Waits `ms`, or less: until connection `connection` ends, by a drop, a
   * reconnect or disconnect(). Resolves true when that connection is still the current one,
   * so a retry loop stops instead of keeping a timer for a connection that is gone.
   */
  waitOnConnection(ms: number, connection: number): Promise<boolean> {
    const current = () => this.#state === "connected" && this.connection === connection;
    if (!current()) return Promise.resolve(false);
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.#connectionWaits.delete(end);
        resolve(current());
      };
      // A longer delay overflows the timer, which then fires at once: a Retry-After that
      // large would retry in a tight loop instead of waiting.
      const timer = setTimeout(end, Math.min(ms, MAX_TIMER_MS));
      this.#connectionWaits.add(end);
    });
  }

  /** Ends every wait of waitOnConnection(): the connection they started on is over. */
  #endConnectionWaits() {
    for (const end of [...this.#connectionWaits]) end();
  }

  /** @internal */
  reportStoreError(e: unknown) {
    // A listener that throws must not break the handle's chain of store writes, which
    // would drop every later save.
    notify(this.#listeners["store.error"], e);
  }

  /**
   * @internal Queues a write and resolves with the server's answer to it: your member
   * after a read, an unread mark or a membership change, the conversation after an accept
   * or a decline, the message after any other write.
   */
  enqueue(w: Extract<QueuedWrite, { kind: "accept" | "decline" }>): Promise<Conversation>;
  enqueue(w: QueuedMark): Promise<Member>;
  enqueue(w: QueuedReadAll): Promise<UnreadCounts>;
  enqueue(w: Exclude<QueuedWrite, QueuedMark | QueuedReadAll>): Promise<Message | null>;
  enqueue(w: QueuedWrite): Promise<WriteResult | null> {
    // A send that never enters the queue as itself, failed or joining the one queued with
    // its client_message_id, releases the copies made for it: no outcome will.
    const unqueued = () => {
      if (w.kind === "send") this.releaseKept(w);
    };
    if (this.#failure) {
      unqueued();
      return Promise.reject(this.#failure);
    }
    return new Promise((resolve, reject) => {
      this.#wait(w.id, { resolve, reject });
      this.#writes.add(w).then(
        (m) => {
          if (m.action === "joined") unqueued();
        },
        (e: unknown) => {
          unqueued();
          reject(e);
        },
      );
    });
  }

  /** @internal */
  queuedWrites(conversationId: string): Promise<QueuedWrite[]> {
    return this.#writes.list(conversationId);
  }

  /**
   * @internal The changes of your member queued (reads, unread marks, membership changes,
   * accepts, declines and reads of every conversation), of every conversation, in order.
   */
  async queuedMarks(): Promise<(QueuedMark | QueuedReadAll)[]> {
    return (await this.#writes.list()).filter(
      (w): w is QueuedMark | QueuedReadAll =>
        (isMark(w) || w.kind === "readAll") && w.state !== "failed",
    );
  }

  /**
   * @internal Your sends and edits (failed ones too), and the deletes not failed, of every
   * conversation, in order: what the inbox shows on its entries.
   */
  async queuedOwnWrites(): Promise<OwnWrite[]> {
    return (await this.#writes.list()).filter(
      (w): w is OwnWrite => isOwnWrite(w) && (w.kind !== "delete" || w.state !== "failed"),
    );
  }

  /** @internal */
  retryWrite(
    id: string,
    at?: { conversationId: string; afterSeq: number | null },
  ): Promise<boolean> {
    return this.#writes.retry(id, at);
  }

  /** @internal */
  discardWrite(id: string, conversationId?: string): Promise<boolean> {
    return this.#writes.discard(id, conversationId);
  }

  #wait(id: string, waiter: Waiter) {
    const waiters = this.#waiting.get(id) ?? [];
    waiters.push(waiter);
    this.#waiting.set(id, waiters);
  }

  /** Answers the callers waiting for a write: a message or member, null, or an error. */
  #settle(id: string, answer: WriteResult | null | Error) {
    const waiters = this.#waiting.get(id) ?? [];
    this.#waiting.delete(id);
    for (const w of waiters)
      if (answer instanceof Error) w.reject(answer);
      else w.resolve(answer);
  }

  #writeChanged(w: QueuedWrite, outcome: Outcome) {
    this.#emitWriteChanged(w, outcome);
    this.#conversations.get(w.conversationId)?.writesMoved();
  }

  /**
   * @internal Whether a write of the conversation is queued or sending: a released handle
   * stays until they settle, so their outcomes reach it.
   */
  writesBusy(conversationId: string): boolean {
    return this.#writes.busy(conversationId);
  }

  #emitWriteChanged(w: QueuedWrite, outcome: Outcome) {
    const handle = this.#conversations.get(w.conversationId);
    if (isOwnWrite(w)) this.#inbox.writeChanged(w, outcome);
    switch (outcome.kind) {
      case "succeeded": {
        const m = outcome.result;
        if (w.kind === "readAll") {
          if (isCounts(m)) this.#inbox.readAllApplied(w, m);
          else this.#inbox.readAllGone(w);
          this.#settle(w.id, m);
          return;
        }
        if (!isMessage(m)) {
          const own = isConversation(m) ? ownOf(m.members) : isCounts(m) ? undefined : m;
          if (isMark(w) && own) this.#inbox.markApplied(w, own);
          else if (isMark(w)) this.#inbox.markGone(w);
          this.#settle(w.id, m);
          return;
        }
        // The handle emits its own send as message.new, as it does a live one, and names
        // the message the send became.
        if (w.kind === "send") {
          this.#releaseFiles(w);
          handle?.receive(m);
          handle?.writeSent(w, m);
        } else {
          // The next edit of the message is made on the version this reply gave.
          handle?.noteReply(m);
          if (w.kind === "reaction") handle?.reactionSent(w, m);
          if (w.kind === "delete") handle?.deleteSent(w, m);
          if (w.kind === "edit") handle?.editSent(w, m);
        }
        this.#settle(w.id, m);
        return;
      }
      case "refused": {
        const error =
          outcome.cause instanceof ChatError
            ? outcome.cause
            : new ChatError(w.error?.message ?? "refused", w.error?.code ?? "unknown", 0);
        // A refused reaction, delete or change of your member leaves the queue next, as
        // `dropped`.
        if (w.kind === "send" || w.kind === "edit") handle?.writeChanged(w);
        handle?.writeFailed({ write: w, error });
        // A refused edit stays failed in the queue, but no longer shows on its message;
        // after `write.failed`, as a refused reaction's or delete's unsent event.
        if (w.kind === "edit") handle?.editUnsent(w);
        this.#settle(w.id, error);
        return;
      }
      case "merged": {
        // An edit folded into a queued send is answered with the message the send stores.
        for (const waiter of this.#waiting.get(w.id) ?? []) this.#wait(outcome.into.id, waiter);
        this.#waiting.delete(w.id);
        return;
      }
      case "dropped":
        if (w.kind === "reaction") handle?.reactionUnsent(w);
        if (w.kind === "delete") handle?.deleteUnsent(w);
        if (isMark(w)) this.#inbox.markGone(w);
        if (w.kind === "readAll") this.#inbox.readAllGone(w);
        return;
      case "cancelled":
      case "discarded":
        if (w.kind === "send") {
          this.#releaseFiles(w);
          handle?.writeRemoved(w);
        }
        // A write that cancelled a queued one out was never pending itself.
        if (w.kind === "reaction" && (outcome.kind === "discarded" || outcome.queued))
          handle?.reactionUnsent(w);
        // A failed edit stopped showing when it was refused: no second `edit.unsent`.
        if (w.kind === "edit" && w.state !== "failed") handle?.editUnsent(w);
        // A delete queued while its send was on the wire leaves with that send when a later
        // delete cancels it, once a deferral took the send off the wire.
        if (w.kind === "delete" && (outcome.kind === "discarded" || outcome.queued))
          handle?.deleteUnsent(w);
        if (isMark(w)) this.#inbox.markGone(w);
        if (w.kind === "readAll") this.#inbox.readAllGone(w);
        this.#settle(
          w.id,
          w.kind === "send" || w.kind === "readAll" || isMark(w)
            ? new ChatError(
                w.kind === "send"
                  ? "The send was discarded before the server stored it."
                  : "The change was discarded before the server applied it.",
                "write_discarded",
                0,
              )
            : null,
        );
        return;
      default:
        if (isMark(w)) this.#inbox.markQueued(w);
        if (w.kind === "readAll") this.#inbox.readAllQueued(w);
        handle?.writeChanged(w);
    }
  }

  /** Sends a queued write and maps the answer; never rejects. */
  async #dispatch(w: QueuedWrite): Promise<Dispatched> {
    try {
      return { ok: true, result: await this.#send(w) };
    } catch (e) {
      const error =
        e instanceof ChatError
          ? e
          : new ChatError(e instanceof Error ? e.message : String(e), "unknown", 0);
      // The client's own failure (signed out, a token that cannot renew) is no refusal by
      // the server, which may hold the write; it stays queued for a later client. An error
      // answer the server gave after a lost attempt is a refusal, not a deferral.
      const deferred =
        error === this.#failure ||
        error.retryable ||
        (error.mayHaveApplied && error.status < 400) ||
        error.code === "idempotency_key_in_use";
      // Whether the server may hold it: no answer came, or it is still working on it.
      const held =
        error === this.#failure || error.mayHaveApplied || error.code === "idempotency_key_in_use";
      return {
        ok: false,
        deferred,
        held,
        retryAfterMs: error.retryAfterMs,
        error: { code: error.code, message: error.message },
        cause: error,
      };
    }
  }

  /** The request for a queued write: the socket for a send or a read, REST for the rest. */
  async #send(w: QueuedWrite): Promise<WriteResult> {
    if (w.kind === "readAll") {
      // Keyed, so a retry after a lost answer reads nothing newer than the first attempt did.
      const c = await this.rest<S["UnreadCounts"]>("POST", "/me/read", undefined, {
        headers: { "Idempotency-Key": w.idempotencyKey },
        keyGenerated: true,
      });
      return toUnreadCounts(c);
    }
    if (w.kind === "read")
      return toMember(
        (await this.sendFrame("read", {
          conversation_id: w.conversationId,
          seq: w.seq,
        })) as S["Member"],
      );
    if (w.kind === "unread") {
      const body: S["MarkUnreadRequest"] = w.seq === null ? {} : { seq: w.seq };
      // Keyed, so a retry after a lost answer cannot mark again from a newer latest message.
      return toMember(
        await this.rest<S["Member"]>(
          "POST",
          apiPath`/conversations/${w.conversationId}/unread`,
          body,
          {
            headers: { "Idempotency-Key": w.idempotencyKey },
            keyGenerated: true,
          },
        ),
      );
    }
    if (w.kind === "membership") {
      const u = w.update;
      const body: S["UpdateMembershipRequest"] = {};
      if (u.mutedUntil !== undefined) body.muted_until = u.mutedUntil;
      if (u.hidden !== undefined) body.hidden = u.hidden;
      if (u.notify !== undefined) body.notify = u.notify;
      if (u.hidden === true && u.seenSeq != null) body.seen_seq = u.seenSeq;
      return toMember(
        await this.rest<S["Member"]>(
          "PATCH",
          apiPath`/conversations/${w.conversationId}/members/me`,
          body,
        ),
      );
    }
    if (w.kind === "accept" || w.kind === "decline")
      return toConversation(
        await this.rest<S["Conversation"]>(
          "POST",
          apiPath`/conversations/${w.conversationId}/${w.kind}`,
        ),
      );
    if (w.kind === "send") {
      const attachments = toWireAttachments(await this.#uploads(w)) ?? [];
      if (w.attachments.some(isLocal)) await this.#writes.onWire(w.id);
      return toMessage(
        (await this.sendFrame("send", {
          conversation_id: w.conversationId,
          client_message_id: w.id,
          text: w.text,
          attachments,
          parent_message_id: w.parentMessageId,
          // Only when set, so a send without mentions reaches a server that predates them.
          ...(w.mentionedUserIds?.length ? { mentioned_user_ids: w.mentionedUserIds } : {}),
          ...(w.mentionAll ? { mention_all: true } : {}),
          ...(w.skipLinkPreview ? { skip_link_preview: true } : {}),
          ...(w.customType ? { custom_type: w.customType } : {}),
          metadata: w.metadata,
        })) as WireMessage,
      );
    }
    if (!("messageId" in w.target))
      throw new ChatError(
        "The message was not sent, so the write was not either.",
        "message_not_sent",
        0,
      );
    const path = apiPath`/conversations/${w.conversationId}/messages/${w.target.messageId}`;
    switch (w.kind) {
      case "edit":
        return this.#sendEdit(w, path);
      case "delete":
        return toMessage(await this.rest<WireMessage>("DELETE", path));
      case "reaction":
        return toMessage(
          await this.rest<WireMessage>(
            w.added ? "PUT" : "DELETE",
            `${path}/reactions/${encodeURIComponent(w.reaction)}`,
          ),
        );
    }
  }

  /**
   * The send's attachments with each file on the device uploaded: created now,
   * not when the user picked it, since an unattached file expires an hour after creation.
   * A file uploaded earlier in this run is attached again while it has 10 minutes left. A
   * refused upload (too large, past the storage limit, unreadable) refuses the send; a
   * network error keeps it queued, and says the server holds no send.
   */
  async #uploads(w: QueuedSend): Promise<AttachmentInput[]> {
    const attachments = w.attachments;
    if (!attachments.some(isLocal)) return attachments;
    const out: AttachmentInput[] = [];
    for (const [i, a] of attachments.entries()) {
      if (!isLocal(a)) {
        out.push(a);
        continue;
      }
      // By send and place, not by URI: a file attaches to one message once, so the same
      // URI twice, or in two sends, needs a file each.
      const key = uploadKey(w.id, i);
      let cached = this.#uploaded.get(key);
      // Measured on this device's clock from the upload's own lifetime, so a device clock
      // behind the server's never attaches a file the server already removed.
      if (cached === undefined || cached.until - Date.now() < 10 * 60_000) {
        const started = Date.now();
        let file: ManagedFile;
        try {
          file = await this.upload({ file: a.file, name: a.name, contentType: a.contentType });
        } catch (e) {
          if (!(e instanceof ChatError)) throw e;
          // Nothing of the send reached the server: it stays queued, free to merge. The
          // upload's key was made up, which makes its own error not `retryable` even for a
          // 5xx or a lost answer; judged as a keyless request, those defer the send.
          const deferral = new ChatError(
            e.message,
            e.code,
            e.status,
            e.requestId,
            e.docUrl,
            false,
            e.retryAfterMs,
          );
          // An unreadable answer (mayHaveApplied) concerns the upload, not the send: thrown
          // as it is, it would mark the send as one the server may hold.
          throw deferral.retryable || e.mayHaveApplied ? deferral : e;
        }
        const lifetime = Date.parse(file.expiresAt) - Date.parse(file.createdAt);
        cached = {
          file,
          until: started + (Number.isFinite(lifetime) ? lifetime : 0),
        };
        this.#uploaded.set(key, cached);
      }
      out.push({
        fileId: cached.file.id,
        ...(a.viewPolicy ? { viewPolicy: a.viewPolicy } : {}),
      });
    }
    return out;
  }

  /** Releases the copies a send's files kept and forgets their uploads: the send left the queue. */
  #releaseFiles(w: QueuedSend) {
    for (const i of w.attachments.keys()) this.#uploaded.delete(uploadKey(w.id, i));
    this.releaseKept(w);
  }

  /** @internal Releases the copies the file keeper made for `w`; a failing keeper is ignored. */
  releaseKept(w: QueuedSend) {
    const keeper = this.files;
    if (keeper === null) return;
    for (const uri of w.kept ?? [])
      void Promise.resolve()
        .then(() => keeper.release(uri))
        .catch(() => undefined);
  }

  /** @internal */
  sendFrame(op: string, d: unknown): Promise<unknown> {
    if (this.#failure) return Promise.reject(this.#failure);
    const ref = String(this.#nextRef++);
    return new Promise((resolve, reject) => {
      const p: Pending = { frame: { op, ref, d }, resolve, reject };
      this.#pending.set(ref, p);
      // If offline the frame stays queued and is sent on reconnect; behind a refused frame
      // it waits its turn.
      if (this.#held.length > 0 || this.#heldInFlight !== null) this.#held.push(ref);
      else if (this.#state === "connected") this.#ws?.send(JSON.stringify(p.frame));
    });
  }

  /**
   * @internal Sends a frame that has a reply, such as a stop, on this connection only: it is
   * about now, so it fails as `offline` when the client is not connected, or when the
   * connection ends before the reply (it may have applied), and is never sent again.
   */
  sendFrameNow(op: string, d: unknown): Promise<unknown> {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#state !== "connected" || this.#ws === null)
      return Promise.reject(new ChatError("The client is not connected.", "offline", 0));
    const ref = String(this.#nextRef++);
    return new Promise((resolve, reject) => {
      const p: Pending = { frame: { op, ref, d }, resolve, reject, now: true };
      this.#pending.set(ref, p);
      if (this.#held.length > 0 || this.#heldInFlight !== null) this.#held.push(ref);
      else this.#ws?.send(JSON.stringify(p.frame));
    });
  }

  /** Fails the frames sendFrameNow() sent on the connection that just ended. */
  #failNowFrames() {
    for (const [ref, p] of this.#pending) {
      if (!p.now) continue;
      this.#pending.delete(ref);
      p.reject(
        new ChatError("The connection closed before the server answered.", "offline", 0, {
          mayHaveApplied: true,
        }),
      );
    }
  }

  /**
   * @internal Sends a frame that has no reply, such as typing, only while connected: it
   * is about now, so it is never queued for a later connection. Returns whether it was sent.
   */
  sendNow(op: string, d: unknown): boolean {
    if (this.#state !== "connected" || this.#ws === null) return false;
    this.#ws.send(JSON.stringify({ op, d }));
    return true;
  }

  /**
   * @internal This device has the conversation's messages up to `seq`. Acks are sent at
   * most once per half second, as Core stores them, one per conversation with
   * its highest seq and a few conversations at a time, so receiving fast never runs into
   * the socket's frame limit. Acks collected while offline go out after the next welcome.
   */
  ack(conversationId: string, seq: number) {
    const held = this.#acks.get(conversationId);
    if (held === undefined || seq > held) this.#acks.set(conversationId, seq);
    // The first ack after a quiet interval goes out at once, so the receipt reaches Core
    // before the push decision (1.5 s after the send); the ones that follow it collect.
    if (this.#ackTimer === null) this.#flushAcks();
  }

  /**
   * Sends up to `max` collected acks while connected, and leaves the rest for the next
   * interval, so a catch-up across many conversations stays within the socket's frame
   * limit. Offline, keeps them all for the next welcome.
   */
  #flushAcks(max = ACKS_PER_INTERVAL) {
    if (this.#state !== "connected" || this.#ws === null) return;
    let sent = 0;
    for (const [conversation_id, seq] of this.#acks) {
      if (sent >= max) break;
      this.#ws.send(JSON.stringify({ op: "ack", d: { conversation_id, seq } }));
      this.#acks.delete(conversation_id);
      sent++;
    }
    if (sent === 0) return;
    this.#ackTimer ??= setTimeout(() => {
      this.#ackTimer = null;
      this.#flushAcks();
    }, ACK_INTERVAL_MS);
  }

  /** @internal */
  rest<T>(method: string, path: string, body?: unknown, policy?: RequestPolicy): Promise<T> {
    return request<T>(this.#http, method, path, body, policy).then(({ data }) => data);
  }

  /** @internal */
  fetchLatest(conversationId: string, limit: number): Promise<Message[]> {
    return request<S["MessagePage"]>(
      this.#http,
      "GET",
      apiPath`/conversations/${conversationId}/messages` + query({ limit }),
    ).then(({ data }) => data.data.map(toMessage));
  }

  /** @internal The page of up to `limit` messages before `beforeSeq`, ascending by seq. */
  fetchBefore(conversationId: string, beforeSeq: number, limit: number): Promise<MessagePage> {
    return request<S["MessagePage"]>(
      this.#http,
      "GET",
      apiPath`/conversations/${conversationId}/messages` + query({ beforeSeq, limit }),
    ).then(({ data }) => toMessagePage(data));
  }

  /** @internal */
  fetchAfter(conversationId: string, afterSeq: number, limit = MAX_PAGE): Promise<MessagePage> {
    return request<S["MessagePage"]>(
      this.#http,
      "GET",
      apiPath`/conversations/${conversationId}/messages` + query({ afterSeq, limit }),
    ).then(({ data }) => toMessagePage(data));
  }

  /**
   * @internal The window of up to `limit` messages around a message, by its id or its seq,
   * ascending by seq.
   */
  fetchAround(
    conversationId: string,
    around: string | number,
    limit: number,
  ): Promise<MessageWindow> {
    const at = typeof around === "string" ? { aroundMessageId: around } : { aroundSeq: around };
    return request<S["MessagePage"]>(
      this.#http,
      "GET",
      apiPath`/conversations/${conversationId}/messages` + query({ ...at, limit }),
    ).then(({ data }) => toMessageWindow(data));
  }

  /** @internal One message as it is now. */
  fetchMessage(conversationId: string, messageId: string): Promise<Message> {
    return request<S["Message"]>(
      this.#http,
      "GET",
      apiPath`/conversations/${conversationId}/messages/${messageId}`,
    ).then(({ data }) => toMessage(data));
  }

  /** @internal */
  fetchEvents(conversationId: string, afterVersion: number): Promise<ConversationEventPage> {
    return request<S["ConversationEventPage"]>(
      this.#http,
      "GET",
      apiPath`/conversations/${conversationId}/events` + query({ afterVersion, limit: MAX_PAGE }),
    ).then(({ data }) => toConversationEventPage(data));
  }

  #setState(s: ConnectionState) {
    if (s === this.#state) return;
    this.#state = s;
    if (s !== "connected") this.#failNowFrames();
    // Any change ends the connection a wait started on: "connected" again is a new one.
    this.#endConnectionWaits();
    notify(this.#listeners["connection.changed"], s);
  }

  async #open(): Promise<void> {
    // Read before the state change: a listener that answers "connecting" with disconnect()
    // must cancel this opening too.
    const disconnects = this.#disconnects;
    this.#setState("connecting");
    const token = await this.#token();
    if (isServerCredential(token)) throw new SecretKeyInClientError();
    // A token for another user stops the client before this call resumes: the opening
    // ends with that error. A signOut() meanwhile is a disconnect(), caught just below.
    if (this.#userChanged) throw this.#userChanged;
    // The socket names the install, which a store may still be opening to give.
    if (this.#helloDeviceId === undefined && this.#store.deviceId !== undefined) {
      await this.deviceId();
    }
    // disconnect() came while the token was read: open nothing, even when a connect()
    // after it runs its own opening.
    if (disconnects !== this.#disconnects)
      throw new ChatError("Disconnected before the socket opened.", "connect_cancelled", 0);

    await new Promise<void>((resolve, reject) => {
      const ws = this.#socket(token);
      // Only the newest socket is the client's: one it replaces is closed, so it neither
      // lingers open nor leaves the call that opened it waiting.
      const replaced = this.#ws;
      this.#ws = ws;
      // The heartbeat was the replaced socket's.
      this.#stopHeartbeat();
      replaced?.close(1000);
      // The replaced socket's close skips the onclose that ends the write queue's backoff:
      // end it here, so the new socket's welcome drains at once.
      if (replaced) this.#writes.socketClosed();
      ws.onopen = () => ws.send(this.#hello());
      this.#attach(ws, disconnects, false, resolve, reject);
    });
  }

  #hello(): string {
    return JSON.stringify({
      op: "hello",
      ref: "0",
      d: { sdk: "ts/0.1.0", device_id: this.#helloDeviceId },
    });
  }

  /**
   * Handles `ws`'s frames and close as the client's connection: its welcome starts the
   * connection, and its close starts the reconnect. `resolve` and `reject` settle the
   * opening that waits for the welcome.
   */
  #attach(
    ws: SocketLike,
    disconnects: number,
    welcomedBefore: boolean,
    resolve: () => void,
    reject: (e: Error) => void,
  ) {
    let welcomed = welcomedBefore;

    ws.onmessage = (ev) => {
      if (this.#ws === ws) this.#frames++;
      const frame = JSON.parse(String(ev.data));
      // Advice or a welcome from a socket this client already replaced is about that
      // socket only; its replies still settle the frames it took.
      if ((frame.op === "reconnect" || frame.op === "welcome") && this.#ws !== ws) return;
      if (frame.op === "welcome") {
        welcomed = true;
        this.#advisedWaitMs = null;
        // The resends below include every held frame, in the order they were made.
        this.#releaseHeld();
        this.#attempt = 0;
        this.#connection++;
        // A probe's socket that takes over a long-poll session starts a new connection
        // without a state change: the old connection's waits end here, so its catch-up
        // retries do not hold this connection's catch-up and live messages behind them.
        this.#endConnectionWaits();
        // A frame about now went out on the connection before, which a probe's socket may
        // replace without going offline: it fails rather than going out again. Before the
        // state change, so a stop a "connected" listener sends on this socket stays pending.
        this.#failNowFrames();
        this.#setState("connected");
        this.#startHeartbeat(ws, frame.d.heartbeat_ms ?? 25_000);
        this.#scheduleProbe();
        if (this.#appState)
          ws.send(JSON.stringify({ op: "app_state", d: { state: this.#appState } }));
        this.#flushAcks();
        // Resend anything not yet acknowledged; same client_message_id, so no duplicates.
        for (const p of this.#pending.values()) ws.send(JSON.stringify(p.frame));
        // Messages sent while offline are not replayed over the socket, so fetch them now
        // instead of waiting for the next live message to reveal the gap. Conversations on
        // screen ask first, so their requests are not queued behind the others'.
        const handles = [...this.#conversations.values()];
        for (const c of handles) if (c.isObserved) c.catchUp();
        for (const c of handles) if (!c.isObserved) c.catchUp();
        this.#inbox.catchUp();
        this.#presence.resubscribe();
        // Queued writes go one at a time, at the server's pace, not all at once.
        void this.#writes.drain();
        resolve();
        return;
      }
      this.#onFrame(frame);
    };

    ws.onclose = (ev) => {
      // A socket disconnect() or a newer open replaced: the heartbeat, if any, is the
      // current socket's, but whoever waits on this one's welcome must still hear.
      if (this.#ws !== ws) {
        if (!welcomed)
          reject(
            disconnects !== this.#disconnects
              ? new ChatError("Disconnected before the socket welcomed.", "connect_cancelled", 0)
              : closedBeforeWelcome(ev.code),
          );
        return;
      }
      this.#stopHeartbeat();
      this.#ws = null;
      // The write queue's backoff ends with the socket; a wait the server asked for is kept.
      // The next welcome drains again.
      this.#writes.socketClosed();
      // Recorded before any listener runs, so one that reacts to "offline" by calling
      // connect() or send() already gets the terminal error.
      const terminal = this.#stopped ? null : this.#terminalClose(ev);
      if (terminal) {
        const failure = this.#stopFor(terminal);
        if (!welcomed) reject(failure);
        return;
      }
      this.#setState("offline");
      if (!welcomed) reject(closedBeforeWelcome(ev.code));
      // A listener that answered "offline" with connect() is already opening the next
      // socket; a reconnect loop now would open another over it.
      if (this.#stopped || ev.code === FORBIDDEN || this.#state !== "offline") return;
      void this.#reconnect();
    };
  }

  /**
   * The connection to open: a WebSocket, falling back to a long-poll session as the
   * `transport` option says, or a long-poll session once the client moved there.
   */
  #socket(token: string): SocketLike {
    // The token rides in the subprotocol header, not the URL, so it stays out of proxy logs.
    const ws = () => webSocket(this.#wsUrl, ["chat.v1", `bearer.${token}`]);
    if (!this.#fallBack) return ws();
    const longPoll = () => new LongPollSocket(this.#longPollUrl, token);
    // A session that fails to open sends the next attempt back to sockets, so a network
    // that now blocks long-polling, or lets sockets through again, never strands the client.
    if (this.#transport.mode === "long_poll")
      return new LongPollSocket(this.#longPollUrl, token, () =>
        this.#moveTransport("long_poll_failed"),
      );
    const last = this.#transport.failedOpens + 1 >= FAILED_OPENS_BEFORE_FALLBACK;
    return new FallbackSocket(ws, longPoll, last, (e) => this.#moveTransport(e));
  }

  #moveTransport(event: TransportEvent) {
    const before = this.#transport.mode;
    this.#transport = nextTransport(this.#transport, event);
    if (this.#transport.mode === before) return;
    if (this.#transport.mode === "websocket") this.#stopProbes();
    notify(this.#listeners["transport.changed"], this.#transport.mode);
  }

  /** On long-polling, tries a WebSocket again after PROBE_INTERVAL_MS. */
  #scheduleProbe() {
    this.#stopProbes();
    // A stopped client would only be kept awake to find itself stopped, as the reconnect
    // loop's timer would.
    if (this.#transport.mode !== "long_poll" || this.#stopped) return;
    this.#probeTimer = setTimeout(() => {
      this.#probeTimer = null;
      void this.#probe();
    }, PROBE_INTERVAL_MS);
  }

  #stopProbes() {
    if (this.#probeTimer) clearTimeout(this.#probeTimer);
    this.#probeTimer = null;
  }

  /**
   * On long-polling, opens a WebSocket to see whether the network lets it through now. A
   * socket counts only once the server's welcome came through it, since a proxy may
   * complete the upgrade and then hold every frame. Welcomed, it becomes the client's
   * connection and the long-poll session closes; one that fails leaves the session as it
   * is until the next try.
   */
  async #probe(): Promise<void> {
    if (this.#transport.mode !== "long_poll" || this.#probing || this.#stopped) return;
    if (this.#state !== "connected") return;
    this.#probing = true;
    const disconnects = this.#disconnects;
    let token: string;
    try {
      token = await this.#token();
      // A token function can answer a server credential too: it never leaves the device.
      if (isServerCredential(token)) throw new SecretKeyInClientError();
    } catch {
      this.#probing = false;
      this.#scheduleProbe();
      return;
    }
    // disconnect() during the token read: open nothing, or the server would count a
    // session the client no longer wants.
    if (disconnects !== this.#disconnects || this.#state !== "connected") {
      this.#probing = false;
      return;
    }
    const ws = webSocket(this.#wsUrl, ["chat.v1", `bearer.${token}`]);
    const failed = () => {
      if (this.#endProbe === failed) this.#endProbe = null;
      clearTimeout(timer);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.close(1000);
      this.#probing = false;
      this.#scheduleProbe();
    };
    const timer = setTimeout(failed, OPEN_TIMEOUT_MS);
    this.#endProbe = failed;
    ws.onopen = () => ws.send(this.#hello());
    ws.onclose = failed;
    ws.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data));
      // The client moved on meanwhile: disconnected, or no longer on its session.
      const current = this.#state === "connected" && disconnects === this.#disconnects;
      if (frame.op !== "welcome" || !current || this.#transport.mode !== "long_poll") {
        failed();
        return;
      }
      clearTimeout(timer);
      this.#probing = false;
      this.#endProbe = null;
      this.#moveTransport("websocket_opened");
      const session = this.#ws;
      this.#ws = ws;
      this.#attach(
        ws,
        disconnects,
        false,
        () => undefined,
        () => undefined,
      );
      session?.close(1000);
      ws.onmessage?.(ev);
    };
  }

  /** The error a close ends the client with, or null when it may reconnect. */
  #terminalClose(ev: { code: number; reason: string }): ChatError | null {
    if (ev.code === FORBIDDEN) {
      // A socket that may not stay open never may: a reason this SDK does not know yet
      // stops the client too, named by its reason, instead of leaving it offline.
      const known = STOPPING_CODES.has(ev.reason) ? STOPPING[ev.reason] : undefined;
      return known
        ? new ChatError(known.message, ev.reason, known.status)
        : new ChatError(
            `The server refused the connection for good (${ev.reason || "no reason given"}).`,
            ev.reason || "forbidden",
            403,
          );
    }
    if (ev.code !== TOKEN_EXPIRED || this.#renewable) return null;
    return ev.reason === "token_revoked"
      ? new ChatError(
          "The key that signed the user token was deleted. Pass a token function to renew it.",
          "token_revoked",
          401,
        )
      : new ChatError(
          "The user token expired. Pass a token function to renew it.",
          "token_expired",
          401,
        );
  }

  /**
   * Stops for good, as #fail, ends everything a disconnect() ends, and tells the `error`
   * listeners.
   */
  #stopFor(e: ChatError): ChatError {
    const failure = this.#fail(e);
    // disconnect() runs to its end at once: it awaits nothing.
    void this.disconnect();
    notify(this.#listeners.error, failure);
    return failure;
  }

  /** Stops for good: no reconnect, and queued sends, later sends and connects reject with `e`. */
  #fail(e: ChatError): ChatError {
    this.#stopped = true;
    this.#failure = e;
    this.#stopProbes();
    this.#releaseHeld();
    for (const p of this.#pending.values()) p.reject(e);
    this.#pending.clear();
    for (const id of [...this.#waiting.keys()]) this.#settle(id, e);
    return e;
  }

  /**
   * Waits `ms`, or less when disconnect() ends the wait. reconnectNow() ends it too, unless
   * it is a wait the server asked for.
   */
  #backoffWait(ms: number, advised = false): Promise<void> {
    let end: (() => void) | null = null;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      end = () => {
        clearTimeout(timer);
        resolve();
      };
      if (advised) this.#endAdvisedWait = end;
      else this.#endBackoff = end;
    }).finally(() => {
      // A newer reconnect loop's wait may hold the slot by now; only this wait's own goes.
      if (this.#endBackoff === end) this.#endBackoff = null;
      if (this.#endAdvisedWait === end) this.#endAdvisedWait = null;
    });
  }

  async #reconnect() {
    const run = ++this.#reconnectRun;
    while (!this.#stopped && this.#state !== "connected" && run === this.#reconnectRun) {
      // The server's advice replaces the first backoff step; it is already spread out.
      const advised = this.#advisedWaitMs;
      this.#advisedWaitMs = null;
      if (advised === null) await this.#backoffWait(backoffMs(this.#attempt++));
      else await this.#backoffWait(Math.min(advised, MAX_BACKOFF_MS), true);
      // disconnect(), connect() or a newer reconnect loop during the wait decides instead.
      // A token function that failed leaves the state at connecting: this loop retries it.
      if (this.#stopped || run !== this.#reconnectRun) return;
      try {
        await this.#open();
      } catch (e) {
        // A token function whose server refuses the user as deactivated, or the
        // environment as being deleted, never succeeds, so stop as a 4003 close does; any
        // other failure keeps trying.
        if (e instanceof ChatError && STOPPING_CODES.has(e.code) && !this.#stopped)
          this.#stopFor(e);
      }
    }
  }

  /**
   * Holds a frame refused with rate_limited, in order among the held ones, and sends the
   * held frames again one at a time: each after the latest refusal's `waitMs`, and only
   * once the one before it was answered, so a frame refused again cannot be overtaken by
   * the next. Frames already on the wire when the first refusal came may still overtake
   * the refused one.
   */
  #hold(ref: string, waitMs: number) {
    if (!this.#held.includes(ref)) {
      this.#held.push(ref);
      this.#held.sort((a, b) => Number(a) - Number(b));
    }
    this.#heldWaitMs = waitMs;
    this.#sendHeldLater();
  }

  /** Sends the first held frame after the wait, unless one is waiting or in flight. */
  #sendHeldLater() {
    if (this.#heldTimer || this.#heldInFlight !== null || this.#held.length === 0) return;
    this.#heldTimer = setTimeout(() => {
      this.#heldTimer = null;
      if (this.#state !== "connected") return;
      const next = this.#held.shift();
      const p = next === undefined ? undefined : this.#pending.get(next);
      if (next !== undefined && p) {
        this.#heldInFlight = next;
        this.#ws?.send(JSON.stringify(p.frame));
      } else this.#sendHeldLater();
    }, this.#heldWaitMs);
  }

  /** Forgets the held order: the next welcome resends every pending frame in order. */
  #releaseHeld() {
    if (this.#heldTimer) clearTimeout(this.#heldTimer);
    this.#heldTimer = null;
    this.#heldInFlight = null;
    this.#held = [];
  }

  #onFrame(frame: {
    op: string;
    ref?: string;
    ok?: boolean;
    d?: unknown;
    error?: {
      code: string;
      message: string;
      status?: number;
      retry_after_ms?: number;
      request_id?: string;
    };
  }) {
    switch (frame.op) {
      case "reply": {
        const ref = frame.ref;
        const p = ref ? this.#pending.get(ref) : undefined;
        if (!ref || !p) return;
        const answeredHeld = ref === this.#heldInFlight;
        if (answeredHeld) this.#heldInFlight = null;
        if (!frame.ok && frame.error?.code === "rate_limited") {
          this.#hold(ref, frame.error.retry_after_ms ?? 1_000);
          return;
        }
        // The held frame went through or failed for good: the next held one may go.
        if (answeredHeld) this.#sendHeldLater();
        this.#pending.delete(ref);
        if (frame.ok) p.resolve(frame.d);
        else
          p.reject(
            new ChatError(
              frame.error?.message ?? "send failed",
              frame.error?.code ?? "unknown",
              frame.error?.status ?? 0,
              frame.error?.request_id ?? null,
              null,
              false,
              frame.error?.retry_after_ms ?? null,
            ),
          );
        return;
      }
      case "reconnect": {
        // Followed by the close; an unknown reason waits like any other.
        const d = frame.d as Partial<S["SocketReconnect"]> | undefined;
        const ms = d?.retry_after_ms;
        if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) this.#advisedWaitMs = ms;
        return;
      }
      case "message.new": {
        const m = toMessage(frame.d as WireMessage);
        this.ack(m.conversationId, m.seq);
        this.#conversations.get(m.conversationId)?.receive(m);
        return;
      }
      case "message.updated":
      case "message.deleted": {
        const m = toMessage(frame.d as WireMessage);
        this.#conversations.get(m.conversationId)?.receiveChange(frame.op, m);
        return;
      }
      case "reaction.added":
      case "reaction.removed": {
        const c = toReactionChange(frame.d as WireReactionChange);
        this.#conversations.get(c.message.conversationId)?.receiveReaction(frame.op, c);
        return;
      }
      case "member.read": {
        const d = frame.d as WireReadReceipt;
        const r = { conversationId: d.conversation_id, userId: d.user_id, seq: d.seq };
        this.#conversations.get(d.conversation_id)?.receiveRead(r);
        this.#inbox.receiveRead(r);
        return;
      }
      case "member.delivered": {
        const d = frame.d as WireReadReceipt;
        const r = { conversationId: d.conversation_id, userId: d.user_id, seq: d.seq };
        this.#conversations.get(d.conversation_id)?.receiveDelivered(r);
        this.#inbox.receiveDelivered(r);
        return;
      }
      case "typing": {
        const d = frame.d as WireTyping;
        if (d.state !== "start" && d.state !== "stop") return; // a newer state: ignore it
        this.#conversations
          .get(d.conversation_id)
          ?.receiveTyping({ conversationId: d.conversation_id, userId: d.user_id, state: d.state });
        return;
      }
      case "message.delta": {
        const d = frame.d as WireDelta;
        this.#conversations.get(d.conversation_id)?.receiveDelta({
          conversationId: d.conversation_id,
          messageId: d.message_id,
          offset: d.offset,
          text: d.text,
        });
        return;
      }
      case "agent_status": {
        const d = frame.d as WireAgentStatus;
        this.#conversations.get(d.conversation_id)?.receiveAgentStatus(
          d.state === null
            ? { messageId: d.message_id, state: null }
            : {
                conversationId: d.conversation_id,
                messageId: d.message_id,
                userId: d.user_id,
                state: d.state,
                label: d.label,
              },
        );
        return;
      }
      case "inbox.updated":
        this.#inbox.receive(frame.d as WireInboxUpdate);
        return;
      case "presence":
        this.#presence.receive(frame.d as S["Presence"]);
        return;
      case "presence_switched":
        this.#presence.switched((frame.d as S["SocketPresenceSwitched"]).enabled);
        return;
      case "conversation.updated": {
        const c = toConversation(frame.d as S["Conversation"]);
        this.#conversations.get(c.id)?.receiveUpdate(c);
        return;
      }
      case "conversation.deleted": {
        const id = (frame.d as { conversation_id: string }).conversation_id;
        this.#conversations.get(id)?.receiveDeleted();
        return;
      }
      default:
        return; // pong and future ops: ignore unknown frames, per the versioning rules
    }
  }

  /**
   * Pings `ws` every `ms`. Core answers each ping with a pong, so a socket that heard
   * nothing in the interval since the last ping is half-open, as after a network change
   * the device did not notice: it is dropped, and the client reconnects.
   */
  #startHeartbeat(ws: SocketLike, ms: number) {
    this.#stopHeartbeat();
    // Each poll shows the session is alive; a ping would only add a request.
    if (this.#transport.mode === "long_poll") return;
    this.#framesAtPing = null;
    this.#heartbeat = setInterval(() => {
      if (this.#ws !== ws) return;
      if (this.#framesAtPing === this.#frames) {
        this.#dropDead(ws);
        return;
      }
      this.#framesAtPing = this.#frames;
      this.#ping(ws);
    }, ms);
  }

  /**
   * Sends a ping with a ref: Core drops a frame it refuses under the socket's limit when
   * it has no ref to answer, so a ping without one could go unanswered on a
   * live socket, which would then be dropped as dead. With a ref, a refused ping is
   * answered with `rate_limited`, which counts as a frame heard.
   */
  #ping(ws: SocketLike) {
    ws.send(JSON.stringify({ op: "ping", ref: String(this.#nextRef++), d: {} }));
  }

  #stopHeartbeat() {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
    if (this.#aliveCheck) clearTimeout(this.#aliveCheck);
    this.#aliveCheck = null;
  }

  /**
   * After a network change on a socket that looks connected: pings it, and drops it when
   * nothing comes back within LIVENESS_CHECK_MS, instead of waiting for the heartbeat.
   */
  #checkAlive() {
    const ws = this.#ws;
    if (this.#state !== "connected" || ws === null || this.#transport.mode === "long_poll") return;
    if (this.#aliveCheck !== null) return;
    const before = this.#frames;
    this.#ping(ws);
    this.#aliveCheck = setTimeout(() => {
      this.#aliveCheck = null;
      if (this.#ws === ws && this.#frames === before) this.#dropDead(ws);
    }, LIVENESS_CHECK_MS);
  }

  /**
   * Treats `ws` as closed now: a half-open socket may take minutes to report its close,
   * and its close handler starts the reconnect.
   */
  #dropDead(ws: SocketLike) {
    const onclose = ws.onclose;
    ws.onclose = null;
    ws.onmessage = null;
    ws.close(1000);
    onclose?.({ code: 1006, reason: "" });
  }
}

export class ConversationHandle {
  /**
   * Highest seq emitted to listeners or returned by load() or stored(), or null before the
   * first message. The position a store saved is not one, since it may be where delivery
   * started with nothing shown: after a restart, stored() or load() gives it.
   */
  lastSeq: number | null = null;
  /**
   * Where delivery starts; see Start. Only #begin, #startAt, #lower and #resetHistory
   * change it.
   */
  #start: Start = { state: "none", earliest: null };
  /** The latest load(), which gives a handle with no position its start. */
  #pageLoad: Promise<unknown> | null = null;
  /**
   * The clientMessageIds of sends made before this handle had a start, until their
   * messages are emitted: one whose answer comes after a later message was shown is
   * emitted then, below the position, rather than dropped as history.
   */
  readonly #earlySends = new Set<string>();
  /**
   * Pushed messages past the end of history, by seq: emitted in order once history
   * reaches the seq before each (see #retryLagging).
   */
  readonly #lagging = new Map<number, Message>();
  /** The connection whose catch-ups retry for #lagging, or null while none does. */
  #laggingFor: number | null = null;
  /** The latest version held of each message, to drop a change already held. */
  readonly #versions = new Map<string, number>();
  /** The pages of history after a seq being read, for #pageAfter. */
  readonly #pagesAfter = new Map<number, Promise<MessagePage>>();
  /** The text and metadata of each message at the version held, for an edit's base. */
  readonly #bases = new Map<string, EditBase>();
  /**
   * The message each of your writes' replies gave, newest version only: an edit made
   * before the change's own frame arrives is made on it, not on the older version held.
   */
  readonly #replies = new Map<string, Message>();
  /**
   * The change-feed version this handle holds every change up to, or null before it has a
   * position: the catch-up after a reconnect reads the feed after it. A conversation's
   * versions have no gaps, so a live change whose version is the position plus one moves
   * it. Live frames can arrive out of version order, so any higher version means a change
   * in between is not seen yet, and the feed is read from the position.
   */
  #feedVersion: number | null = null;
  /** load() and stored() calls in flight. */
  #loading = 0;
  /**
   * The newest change of each message that came while a load() or stored() was in flight,
   * emitted or not. The server or the store may have answered from before it, so the
   * answer returns it instead.
   */
  readonly #loadChanges = new Map<string, Message>();
  /** Messages held only from loadBefore(): their changes update the store, never add to it. */
  readonly #olderOnly = new Set<string>();
  /**
   * The newest quote known of each message a held reply quotes: from the
   * replies' own summaries, then from the parent's changes, held or not, which keep it
   * current and come as `quote.updated`.
   */
  readonly #quotes = new Map<string, MessageParent>();
  /** The turn of the last send still looking up its quote, which later sends wait for. */
  #quoting: Promise<void> | null = null;
  #state: ConversationState | null = null;
  #composer: Composer | null = null;
  /** The composer's draft saves, in order; close() waits for them as for #saving. */
  #draftSaving: Promise<void> = Promise.resolve();
  readonly #listeners: { [E in keyof ConversationEvents]: Set<Listener<ConversationEvents[E]>> } = {
    "message.new": new Set(),
    "message.updated": new Set(),
    "message.deleted": new Set(),
    "reaction.added": new Set(),
    "reaction.removed": new Set(),
    "member.read": new Set(),
    "member.delivered": new Set(),
    typing: new Set(),
    "message.delta": new Set(),
    "agent.status": new Set(),
    "conversation.updated": new Set(),
    "conversation.deleted": new Set(),
    "history.reset": new Set(),
    "quote.updated": new Set(),
    "message.pending": new Set(),
    "message.unsent": new Set(),
    "message.sent": new Set(),
    "write.failed": new Set(),
    "reaction.pending": new Set(),
    "reaction.sent": new Set(),
    "reaction.unsent": new Set(),
    "delete.pending": new Set(),
    "delete.sent": new Set(),
    "delete.unsent": new Set(),
    "edit.pending": new Set(),
    "edit.sent": new Set(),
    "edit.unsent": new Set(),
  };
  /** Reads the position the store saved, before any delivery of this handle. */
  readonly #restored: Promise<void>;
  #queue: Promise<void>;
  /** The store writes of this handle, in order; each waits for the one before it. */
  #saving: Promise<void> = Promise.resolve();
  /** Set at sign-out, or when a newer client takes the store over: the handle saves nothing more. */
  #closedHere = false;
  /**
   * Closed here, or the client's store was taken over by a newer client: a released handle
   * is out of the client when that happens, so it reads this from the client.
   */
  get #closed(): boolean {
    return this.#closedHere || this.client.storeTakenOver;
  }
  set #closed(closed: boolean) {
    this.#closedHere = closed;
  }
  /** The uses retain() holds; the last one to end frees the handle. */
  #uses = 0;
  /** Released while writes of the conversation were in flight: freed once they settle. */
  #freeWhenIdle = false;
  /**
   * Freed by release() or the end of its last use: out of the client, so nothing reaches
   * it, and it saves nothing more until a retain() opens it again.
   */
  #released = false;
  /**
   * A deletion of what the store holds failed: the store may mix two histories, so no
   * position is saved again in this run.
   */
  #writeFailed = false;
  /**
   * The message writes queued or failed, oldest first; each is tried again before any
   * newer one, and no position is saved while one waits (see #save).
   */
  #unsaved: ((store: ChatStore) => Promise<void>)[] = [];
  /** A position restored from the store, not checked yet against the server's history. */
  #checkHistory = false;
  /** Listeners added with on(), which ConversationState's own do not count in. */
  #externalListeners = 0;
  /** Whether a UI subscribes to the handle's ConversationState. */
  #stateObserved = false;
  /**
   * When this device last sent a typing `start`, on the monotonic clock, so a change of
   * the wall clock cannot hold starts back; null before the first one.
   */
  #typingSince: number | null = null;
  /** Whether the last typing frame this device sent was a `start`. */
  #typing = false;
  /**
   * The connection the last `start` went out on. Core remembers starts per socket, so
   * after a reconnect the next keystroke sends one at once and a stop has one to end.
   */
  #typingConnection = 0;
  /** Per typing member, the timer that ends their `start` when it is not refreshed. */
  readonly #typingExpiry = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Per member, the highest read and delivery receipt emitted. Core publishes receipts
   * from different processes, so a lower one can arrive after a higher one of its kind;
   * it is dropped. The two are kept apart: a read that moves the delivery receipt is
   * followed by its own `member.delivered`, which an app drawing delivery needs.
   */
  readonly #receipts = new Map<string, { read: number; delivered: number }>();
  /** The two highest receipts of each kind, for status(); null after one moved. */
  #highest: { read: TopTwo; delivered: TopTwo } | null = null;
  /** The AI replies streaming here: their text so far and their agents' status. */
  readonly #live = new LiveReplies();
  /** The replies a sync is on its way for, so a burst of gaps asks once. */
  readonly #syncing = new Set<string>();

  constructor(
    readonly id: string,
    readonly client: ChatClient,
  ) {
    // A handle opened after sign-out must not fill the store again.
    this.#closed = client.signedOut;
    this.#restored = this.#restore();
    this.#queue = this.#restored;
    // After sign-out there is no user to read the conversation for. A client a newer one
    // took the store from (#closed through storeTakenOver) still reads it from the server.
    if (!client.signedOut)
      this.#enqueue(client.connection, async () => {
        await this.#begin();
      });
  }

  /**
   * Continues from the position the store saved, if the handle has none yet, and then
   * catches up on what changed since: a store that outlived the app holds a position from
   * an earlier run.
   */
  async #restore() {
    if (this.#closed) return;
    if (!(await this.client.storeOwned())) {
      this.#closed = true;
      return;
    }
    // A released handle of this conversation may still be saving, a deletion included.
    await this.client.releasedSaves(this.id);
    let saved: SyncPosition | null;
    try {
      saved = await this.client.store.position(this.id);
    } catch (e) {
      this.client.reportStoreError(e);
      return;
    }
    // A newer client took the store over during the read: what it read may be its user's.
    if (saved === null || this.#position !== null || this.#closed) return;
    this.#startAt(saved.lastSeq, saved.feedVersion, "store");
    this.#checkHistory = true;
    this.catchUp();
  }

  /**
   * The latest messages the store holds of this conversation (50 unless `limit` says
   * otherwise), ascending by seq, without the network: show them at once, then load() or
   * live delivery brings the rest. They count as held, so their edits and deletes are
   * emitted, including those made while the app was closed.
   */
  async stored(opts: { limit?: number } = {}): Promise<Message[]> {
    // After sign-out the store holds nothing of this user, or is being cleared.
    if (this.#closed) return [];
    await this.#restored;
    // The writes queued for what was already emitted land first, so none is missing.
    await this.#saving;
    // A message after the position, such as one whose position save failed or one emitted
    // while the store is read, is left to delivery, which emits it as `message.new`;
    // showing it here too would show it twice. So the position is read before the store.
    const at = this.#position;
    // A change that comes during the read is of a message not held yet, so it is not
    // emitted; the store may answer from before it, so it is kept as for a load().
    this.#loading++;
    let held: Message[];
    try {
      held = await this.client.store.messages(this.id, opts.limit ?? 50);
    } finally {
      if (--this.#loading === 0) this.#loadChanges.clear();
    }
    // Signed out, or a newer client took the store over, during the read: what the store
    // answered may be the next user's.
    if (this.#closed) return [];
    // Without a position nothing continues after what the store holds, so showing it could
    // leave a hole before the first live message: load() brings the latest page instead.
    if (at === null) return [];
    const kept = held.filter((m) => m.seq <= at);
    const msgs = kept.map((m) => this.#newest(m));
    for (const m of msgs) this.#hold(m);
    // A change kept during the read is held now, so its live delivery saves nothing: the
    // store gets it here instead, or it would keep the older copy.
    const changed = msgs.filter((m, i) => m !== kept[i]);
    if (changed.length > 0) this.#save((store) => store.saveChanges(changed));
    const last = msgs.at(-1);
    if (last && (this.lastSeq === null || last.seq > this.lastSeq)) this.lastSeq = last.seq;
    return msgs;
  }

  /**
   * Marks a use of this handle, such as a screen showing the conversation, until the
   * returned function is called. When the last use ends, the handle is freed as by
   * release(). The React hooks hold one while a component shows the conversation, so a
   * handle your own code keeps while they may unmount needs a use of its own.
   *
   * A use of a handle already freed opens it again and catches up on what it missed (its
   * messages, and the conversation read again for updates, receipts and a deletion),
   * unless `client.conversation(id)` has given out a newer handle since: that one then
   * hears the conversation, and this one stays freed.
   */
  retain(): () => void {
    this.#uses++;
    this.#freeWhenIdle = false;
    if (this.#released && this.client.reopenHandle(this)) {
      this.#released = false;
      this.catchUp();
      void this.#refresh();
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.#uses === 0) this.#free();
    };
  }

  /**
   * Frees the handle once nothing uses it and the writes of the conversation in flight
   * have settled: now, or when the last retain() ends or the last of those writes
   * settles. A long session that opens many conversations calls it when one closes, as
   * the client keeps every handle it gave out until then. A freed handle hears nothing
   * more: no events, no catch-up, no saves to the store. Its writes and reads still work,
   * but their events reach the conversation's newer handle: the next
   * `client.conversation(id)` gives one, which reads the conversation again.
   */
  release(): void {
    if (this.#uses === 0) this.#free();
  }

  #free() {
    if (this.#released) return;
    // The outcomes of writes in flight reach only the handle the client holds: the handle
    // that shows them as pending stays until they settle.
    if (this.client.writesBusy(this.id)) {
      this.#freeWhenIdle = true;
      return;
    }
    this.#released = true;
    this.stopTyping();
    this.endTyping();
    this.client.forgetHandle(this, this.#saving);
  }

  /**
   * Reads the conversation again for a handle opened again: while it was freed, no update,
   * deletion or receipt reached it. One that cannot be read now waits for the next.
   */
  async #refresh() {
    try {
      this.receiveUpdate(await this.get());
    } catch (e) {
      if (e instanceof ChatError && e.code === "not_found") this.receiveDeleted();
    }
  }

  /** @internal After each outcome of a write of this conversation. */
  writesMoved() {
    if (!this.#freeWhenIdle || this.#uses > 0) return;
    // The outcome's own steps, such as a send's message.new and the save of its message,
    // run on this handle's queue: the handle is freed after them, or they would save nothing.
    const free = () => {
      if (!this.#freeWhenIdle || this.#uses > 0) return;
      this.#freeWhenIdle = false;
      this.#free();
    };
    void this.#queue.then(free, free);
  }

  /**
   * @internal At sign-out, or when a newer client takes the store over: saves nothing
   * more, and resolves once the saves queued are done.
   */
  close(): Promise<void> {
    this.#closed = true;
    return Promise.all([this.#saving, this.#draftSaving]).then(() => undefined);
  }

  /**
   * Queues a store write, then saves the position as it is now, so the store never holds
   * a position past messages it did not save. Catch-up continues after the saved
   * position, so a position saved past a failed write would leave its messages out of the
   * store for good: a failed message write is tried again before the next one, and the
   * position waits until it lands. The store copies keep only newer versions, so a write
   * tried late never undoes a newer one. A failed deletion of the conversation is not
   * tried again, as it would delete what was saved since: no position is saved after it,
   * and the next run catches up from the last one saved.
   */
  #save(write?: (store: ChatStore) => Promise<void>, deletes = false) {
    if (this.#closed) return;
    // A freed handle saves nothing, but the steps it had queued still move its position: a
    // position saved once a retain() opens it again would pass the writes skipped here and
    // leave them out of the store for good, so none is saved again in this run.
    if (this.#released) {
      if (write) this.#writeFailed = true;
      return;
    }
    const at = this.#position;
    const feedVersion = this.#feedVersion;
    const position = at === null || feedVersion === null ? null : { lastSeq: at, feedVersion };
    const store = this.client.store;
    // The deletion forgets what the store held: a write of that history still waiting to
    // be tried again would put its messages back after it. Emptied in place, so a save
    // queued before the deletion finds none of them; the writes queued after it go in a
    // list of their own, which no save queued before the deletion runs, as the deletion
    // would then remove them after they landed.
    if (deletes) {
      this.#unsaved.length = 0;
      this.#unsaved = [];
    }
    const unsaved = this.#unsaved;
    if (write && !deletes) unsaved.push(write);
    this.#saving = this.#saving
      .then(async () => {
        if (deletes && write)
          try {
            await write(store);
          } catch (e) {
            this.#writeFailed = true;
            throw e;
          }
        for (let next = unsaved[0]; next !== undefined; next = unsaved[0]) {
          await next(store);
          // A deletion during the write emptied the list: the head is no longer this write.
          if (unsaved[0] === next) unsaved.shift();
        }
        if (position && !this.#writeFailed) await store.savePosition(this.id, position);
      })
      .catch((e: unknown) => {
        // A store that keeps failing holds no more than these in memory.
        if (this.#unsaved.length > MAX_UNSAVED_WRITES) {
          this.#unsaved.length = 0;
          this.#writeFailed = true;
        }
        this.client.reportStoreError(e);
      });
  }

  /**
   * `message.new` emits each message after the handle's start once, in seq order, with
   * gaps fetched first, whatever order their pushes arrive in. The start is the position
   * the store saved, else the end of a load() called before the handle read it, else the
   * conversation's last message when the handle opened; the messages up to it are history,
   * which load() returns.
   * `message.updated` emits an edit of a message you hold, and `message.deleted` the
   * tombstone of one deleted for everyone, once per version, including the changes made
   * while the socket was down. `reaction.added` and `reaction.removed` report a reaction
   * change live, with the message after it; one made while the socket was down comes as
   * `message.updated`, with the message as it is now. A change of a message not emitted
   * yet is already in that message when `message.new` brings it. You hold the messages this
   * handle emitted and the ones load() or stored() returned; a change to any other message is not emitted,
   * since a later load() returns it as it is then.
   * `member.read` reports a read receipt as it happens: another member's, including the
   * one their reply carries, or yours when another of your devices marks read; your own
   * reply moves your receipt without one, as your inbox entry shows. `member.delivered`
   * reports that another member's devices received messages up to a seq. Each receipt is
   * emitted only when it moves past the last one of its kind emitted for that member, so
   * neither goes back even when Core's pushes arrive out of order. `typing` reports
   * another member starting or stopping to type, once per change. `conversation.updated`
   * reports a change of state, expiry or metadata, such as a freeze, and
   * `conversation.deleted` a delete for every member.
   * `reaction.pending` reports one of your reactions queued or on its way, to show on its
   * message at once; `reaction.sent` that the server applied it, with the message after
   * it, and `reaction.unsent` that it left the queue unapplied (refused, discarded or
   * cancelled out). `delete.pending`, `delete.sent` and `delete.unsent` do the same for
   * your deletes, which show as tombstones at once, and `edit.pending`, `edit.sent` and
   * `edit.unsent` for your edits of stored messages. `handle.state` shows them itself.
   */
  on<E extends keyof ConversationEvents>(
    event: E,
    fn: Listener<ConversationEvents[E]>,
  ): () => void {
    const listeners: Set<Listener<ConversationEvents[E]>> = this.#listeners[event];
    if (!listeners.has(fn)) this.#externalListeners++;
    listeners.add(fn);
    return () => {
      if (listeners.delete(fn)) this.#externalListeners--;
    };
  }

  /**
   * @internal on() for ConversationState, whose listeners stay after its view unmounts, so
   * they do not count as observing the conversation.
   */
  onInternal<E extends keyof ConversationEvents>(
    event: E,
    fn: Listener<ConversationEvents[E]>,
  ): () => void {
    const listeners: Set<Listener<ConversationEvents[E]>> = this.#listeners[event];
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /** @internal Whether an on() listener or a ConversationState subscriber observes the handle. */
  get isObserved(): boolean {
    return this.#externalListeners > 0 || this.#stateObserved;
  }

  /** @internal ConversationState's subscribers went from none to some, or back. */
  setStateObserved(observed: boolean) {
    this.#stateObserved = observed;
  }

  /**
   * The conversation as a UI shows it, kept current: its messages and queued sends with
   * their status, who is typing and the conversation itself, as one snapshot to read with
   * `get()` and `subscribe()`. Call its `start()` when the conversation is shown.
   */
  get state(): ConversationState {
    this.#state ??= new ConversationState(this);
    return this.#state;
  }

  /**
   * The conversation's message box: its text, the message it replies to, the one being
   * edited and the files to attach, with submit() to send. Its draft is kept in the
   * client's store. Call its `start()` when the box shows.
   */
  get composer(): Composer {
    this.#composer ??= new Composer({
      id: this.id,
      send: (m) => this.send(m),
      queued: async (id) => (await this.pending()).some((l) => l.clientMessageId === id),
      edit: (messageId, e) => this.edit(messageId, e),
      draft: async () => {
        await this.#restored;
        const store = this.client.store;
        if (this.#closed || store.draft === undefined) return null;
        // A store opened from a promise answers undefined when it keeps no drafts.
        const saved = (await store.draft(this.id)) ?? null;
        // Signed out, or a newer client took the store over, during the read: what the
        // store answered may be the next user's, as for stored().
        if (saved === null || this.#closed) return null;
        if (saved.replyTo === null) return saved;
        // The quote was saved as it was then: a newer one held here (the parent edited or
        // deleted since) shows in its place.
        const now = await this.#quoteFor(saved.replyTo.id).catch(() => null);
        if (this.#closed) return null;
        return now !== null && !now.unavailable && isNewerQuote(now, saved.replyTo)
          ? { ...saved, replyTo: now }
          : saved;
      },
      saveDraft: (draft) => {
        // Chained, so close() at sign-out waits for a save under way and none lands after
        // the store is cleared, and saves land in the order they were made.
        const saving = this.#draftSaving.then(async () => {
          await this.#restored;
          const store = this.client.store;
          if (this.#closed || store.saveDraft === undefined) return;
          await store.saveDraft(this.id, draft);
        });
        this.#draftSaving = saving.catch(() => undefined);
        return saving;
      },
    });
    return this.#composer;
  }

  /**
   * @internal The conversation as the client's inbox holds it, with the user's own queued
   * reads and unread marks applied, or null when the inbox holds none. No request.
   */
  heldConversation(): Conversation | null {
    return this.client.inbox.get(this.id)?.conversation ?? null;
  }

  /** The conversation, with your own member's private state and its latest message. */
  async get(): Promise<Conversation> {
    const c = toConversation(
      await this.client.rest<S["Conversation"]>("GET", apiPath`/conversations/${this.id}`),
    );
    // A status shown from the receipts moves with them.
    if (this.#learnReceipts(c)) this.#state?.receiptsLearned();
    return c;
  }

  /**
   * Where a message stands: a local message's own status, or for a stored one `read` when
   * another member read up to it, `delivered` when another member's device received it,
   * else `sent`. Meant for your own messages. It knows the receipts this handle heard live
   * and those get() and `conversation.updated` carried, so call get() once when you open
   * the conversation. In a group, `read` means at least one other member read it; use the
   * receipt events for read-by-everyone.
   */
  status(m: Message | LocalMessage): MessageStatus {
    if (!("seq" in m)) return m.status;
    // A list shows the status of every message on each receipt: the two highest receipts
    // of each kind answer for any sender, so a large group costs no scan per message.
    this.#highest ??= highestReceipts(this.#receipts);
    const { read, delivered } = this.#highest;
    if (othersHighest(read, m.senderId) >= m.seq) return "read";
    if (othersHighest(delivered, m.senderId) >= m.seq) return "delivered";
    return "sent";
  }

  /**
   * Keeps the members' receipts a conversation carries, without emitting them as receipt
   * events; whether any moved.
   */
  #learnReceipts(c: Conversation): boolean {
    let moved = false;
    for (const member of c.members) {
      const told = this.#receiptsOf(member.userId);
      if (member.readSeq > told.read || member.deliveredSeq > told.delivered) moved = true;
      told.read = Math.max(told.read, member.readSeq);
      told.delivered = Math.max(told.delivered, member.deliveredSeq);
    }
    return moved;
  }

  /**
   * Marks the conversation read up to `seq`, by default the last message this handle
   * emitted, and resolves with your member's new state. Read state never moves back, so a
   * lower seq changes nothing. Every member's devices get a `member.read` event.
   *
   * Queued like a send, saved with the queue, and shown at once: the inbox and its unread
   * totals show the conversation read while the read waits, offline included. Safe to call
   * for every message: reads queued in a row go as one, of the highest seq. A read that
   * reaches a `markUnread()` mark clears it, so while the user leaves the conversation
   * marked, read only when they open it again. When the server refuses it, it leaves the
   * queue, the inbox shows the conversation as the server holds it, and the promise rejects
   * with the `write.failed` error.
   */
  markRead(seq: number | undefined = this.lastSeq ?? undefined): Promise<Member> {
    if (seq === undefined)
      return Promise.reject(
        new ChatError(
          "Nothing to mark read yet: pass a seq, or load() or receive a message first.",
          "invalid_request",
          400,
        ),
      );
    return this.client.enqueue({
      kind: "read",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      seq,
    });
  }

  /**
   * Marks the conversation unread for you alone, from the message at `seq`, or from the
   * latest message when left out (the last one this handle emitted, else the server's
   * latest), and resolves with your member's new state: its
   * `unreadFromSeq` is the mark and its `unreadCount` counts from there. Your read receipt
   * does not move and the other members hear nothing; a hidden conversation shows again,
   * and your other devices' inbox gets the change. The next `markRead()` that reaches the
   * mark clears it, so call it when the user opens the conversation again, not on every
   * message shown while they leave it marked; a message you send clears it too.
   *
   * Queued in order with your reads, saved with the queue, and shown at once in the inbox
   * and its unread totals, offline included: a read asked for before it goes first, so it
   * cannot clear the mark. When the server refuses it, it leaves the queue, the inbox shows
   * the conversation as the server holds it, and the promise rejects with the
   * `write.failed` error.
   */
  markUnread(seq?: number): Promise<Member> {
    return this.client.enqueue({
      kind: "unread",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      // The latest message the user saw, so a mark sent later, after a reconnect brought
      // newer ones, still marks from it; the server's latest when the handle emitted none.
      seq: seq ?? this.lastSeq ?? null,
      idempotencyKey: uuidv4(),
    });
  }

  /**
   * Changes your own membership: `mutedUntil` (an ISO time, or null to unmute), `hidden`,
   * and `notify` (`all`, `mentions` for only the messages that mention you, or null to
   * follow your push settings' `notify`). Fields left out keep their value. A hide covers the messages up to
   * `seenSeq`, by default the last message this handle emitted, else the latest the inbox
   * shows for the conversation: when a message you can see
   * arrived after it, the conversation stays shown and the answer has `hidden` false.
   * Queued like a send, saved with the queue, and shown at once: the inbox and its unread
   * totals show the change offline too, and changes made in a row merge into one. When
   * the server refuses it, it leaves the queue, the inbox shows the conversation as the
   * server holds it, and the promise rejects (`write.failed`).
   */
  updateMembership(u: {
    mutedUntil?: string | null;
    hidden?: boolean;
    seenSeq?: number;
    notify?: "all" | "mentions" | null;
  }): Promise<Member> {
    const update: MembershipUpdate = {};
    if (u.mutedUntil !== undefined) update.mutedUntil = u.mutedUntil;
    if (u.hidden !== undefined) update.hidden = u.hidden;
    if (u.notify !== undefined) update.notify = u.notify;
    if (u.hidden === true) update.seenSeq = u.seenSeq ?? this.lastSeq ?? this.#inboxLatest();
    return this.client.enqueue({
      kind: "membership",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      update,
    });
  }

  /**
   * A page of the conversation's members: owners, then admins, then members. With
   * `blockedByMe`, only the members you block, so your app can tell you who in a group
   * you blocked. Pass `nextCursor` back as `cursor` for the next page.
   */
  async members(
    q: { limit?: number; cursor?: string; blockedByMe?: boolean } = {},
  ): Promise<MemberPage> {
    return toMemberPage(
      await this.client.rest<S["MemberPage"]>(
        "GET",
        apiPath`/conversations/${this.id}/members` + query(q),
      ),
    );
  }

  /**
   * The latest message the inbox shows for this conversation, or null when it holds none:
   * what a hide from an inbox row covers when the handle emitted no message, so a hide
   * that waits in the queue never covers messages that arrive before it goes out.
   */
  #inboxLatest(): number | null {
    const c = this.client.inbox.get(this.id)?.conversation;
    if (c === undefined) return null;
    const latest = Math.max(c.lastSeq, c.lastMessage?.seq ?? 0);
    return latest > 0 ? latest : null;
  }

  /**
   * Accepts the message request waiting for you: the conversation moves to your inbox,
   * and the other member sees your receipts, typing and presence from then on. Sending a
   * message accepts too. Works on a request you declined; accepting again changes nothing.
   * Queued like a send, saved with the queue, and shown at once: the inbox lists the
   * conversation as accepted offline too, and as the server holds it again when refused.
   */
  accept(): Promise<Conversation> {
    return this.client.enqueue({
      kind: "accept",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
    });
  }

  /**
   * Declines the message request waiting for you. The sender is not told: they still see
   * you as `pending`. The request leaves your requests list and its pushes stop; you can
   * still accept it later. Fails with `not_a_request` once you accepted. Queued and shown
   * at once like accept().
   */
  decline(): Promise<Conversation> {
    return this.client.enqueue({
      kind: "decline",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
    });
  }

  /**
   * Leaves a group: you keep reading what came before, get nothing after, and the group
   * leaves your conversation list. Leaving again changes nothing. A direct conversation
   * cannot be left (`not_a_group`). Not queued: offline it fails with `offline`.
   */
  async leave(): Promise<void> {
    await this.client.onlineOnly(() =>
      this.client.rest<null>("POST", apiPath`/conversations/${this.id}/leave`),
    );
  }

  /**
   * Loads the latest page of history (ascending by seq) and moves lastSeq to its end, so
   * live events continue from there and any gap is fetched automatically. Each message is
   * as it is now: a change that came while the request was in flight is on the page, and
   * is not emitted again.
   */
  load(opts: { limit?: number } = {}): Promise<Message[]> {
    const page = this.#load(opts.limit ?? 50);
    this.#pageLoad = page;
    return page;
  }

  async #load(limit: number): Promise<Message[]> {
    await this.#restored;
    // A page read before the start would end below it, and the messages in between would
    // be neither returned nor emitted.
    if (this.#start.state === "reading") await this.#start.read.catch(() => undefined);
    const started = this.#start.state !== "at";
    this.#loading++;
    let page: Message[];
    let msgs: Message[];
    try {
      page = await this.client.fetchLatest(this.id, limit);
      // A position from before the page (restored from the store, or held across a long
      // disconnect) leaves the messages in between unseen: they come first, as
      // `message.new`, so the store never holds the page past a hole.
      const first = page[0];
      const before = this.#position;
      if (first && before !== null && first.seq > before + 1)
        await this.#emitStored(first.seq, null);
      msgs = page.map((m) => this.#newest(m));
    } finally {
      if (--this.#loading === 0) this.#loadChanges.clear();
    }
    for (const m of msgs) this.#hold(m);
    const last = msgs.at(-1);
    // The server's page holds every change up to its highest version; a change merged in
    // from a frame may be newer than another still on its way. The page starts the feed
    // only for a handle that had no start: one that had may hold older messages whose
    // edits made meanwhile are not on the page, so its next catch-up still reads them.
    // Another load() started at the same time may have returned first.
    if (started && this.#start.state !== "at")
      this.#startAt(last?.seq ?? 0, Math.max(0, ...page.map((m) => m.version)), "page");
    if (last && (this.lastSeq === null || last.seq > this.lastSeq)) {
      this.lastSeq = last.seq;
      // This device has them now, as it has a live one, so the other members get a receipt.
      this.client.ack(this.id, last.seq);
    }
    this.#save((store) => store.saveMessages(msgs));
    return msgs;
  }

  /**
   * The page of up to `limit` messages (50 unless given, at most 200) before `seq`,
   * ascending by seq, and whether older ones exist: scrolling back from the oldest message
   * shown. The messages count as held, so their edits and deletes are emitted from then on.
   * The store keeps the latest messages only, so an older page is not saved.
   */
  async loadBefore(seq: number, opts: { limit?: number } = {}): Promise<MessagePage> {
    const limit = Math.min(opts.limit ?? 50, MAX_PAGE);
    return this.#holdOlder((id) => this.client.fetchBefore(id, seq, limit));
  }

  /**
   * The page of up to `limit` messages (50 unless given, at most 200) after `seq`,
   * ascending by seq, and whether newer ones exist: scrolling forward from the newest
   * message of a window loadAround() gave. The messages count as held, as loadBefore()'s
   * do, and the store does not keep them.
   */
  async loadAfter(seq: number, opts: { limit?: number } = {}): Promise<MessagePage> {
    const limit = Math.min(opts.limit ?? 50, MAX_PAGE);
    return this.#holdOlder((id) => this.client.fetchAfter(id, seq, limit));
  }

  /**
   * The window of history around a message, by its id or by its seq: up to `limit`
   * messages (50 unless given, at most 200), about half before it, ascending by seq, with
   * whether older and newer messages exist past it. One request. A message named by id
   * that you cannot see (a shadowed message of another member, one past the history
   * limit) rejects with `not_found`; a deleted one is in the window as its tombstone. The
   * messages count as held, as loadBefore()'s do, and the store does not keep them.
   */
  async loadAround(
    message: string | number,
    opts: { limit?: number } = {},
  ): Promise<MessageWindow> {
    const limit = Math.min(opts.limit ?? 50, MAX_PAGE);
    return this.#holdOlder((id) => this.client.fetchAround(id, message, limit));
  }

  /** Reads a page off the latest one, and holds its messages as loadBefore() does. */
  async #holdOlder<P extends { data: Message[] }>(read: (id: string) => Promise<P>): Promise<P> {
    await this.#restored;
    this.#loading++;
    let page: P;
    let msgs: Message[];
    try {
      page = await read(this.id);
      msgs = page.data.map((m) => this.#newest(m));
    } finally {
      if (--this.#loading === 0) this.#loadChanges.clear();
    }
    for (const m of msgs) {
      if (!this.#versions.has(m.id)) this.#olderOnly.add(m.id);
      this.#hold(m);
    }
    return { ...page, data: msgs };
  }

  /**
   * One message of this conversation by its id, with its `seq`: the copy the list shows,
   * else the one the device store holds (if the store can find one by id), else the
   * server's, in one request. A deleted message comes as its tombstone (`deletedAt` set,
   * `text` null). One you cannot see, such as a shadowed message of another member or one
   * past the history limit, rejects with `not_found`. Reading it loads no history, and the
   * message does not join the list.
   */
  async message(messageId: string): Promise<Message> {
    const shown = this.#state?.held(messageId);
    if (shown !== undefined) return shown;
    await this.#restored;
    if (!this.#closed) {
      // The writes queued for changes already emitted land first, so the store's copy is
      // not older than one this handle has seen; a change that comes during the read is
      // kept as for stored(), and returned instead.
      await this.#saving;
      let held: Message | null | undefined = null;
      this.#loading++;
      try {
        held = await this.client.store.message?.(this.id, messageId);
        if (held) held = this.#newest(held);
      } catch (e) {
        this.client.reportStoreError(e);
      } finally {
        if (--this.#loading === 0) this.#loadChanges.clear();
      }
      // Signed out, or a newer client took the store over, during the read: what the
      // store answered may be the next user's.
      if (held && !this.#closed) return held;
    }
    return this.#newest(await this.client.fetchMessage(this.id, messageId));
  }

  /** `m`, or the change to it that came since the server read it, if that is newer. */
  #newest(m: Message): Message {
    const c = this.#loadChanges.get(m.id);
    return c && c.version > m.version ? c : m;
  }

  /**
   * Sends a message: a text, attachments or both, or a `customType` with its content in
   * `metadata`, such as a shared location. `parentMessageId` makes it a reply to a
   * message of this conversation you can see. `mentionedUserIds` (up to 25 members) and
   * `mentionAll` (owners and admins only) mention members: they count it in their
   * `mentionCount`, and it pushes to them even when they chose `notify` `mentions`.
   * `skipLinkPreview` gives it no link preview, as when the user dismissed the one the
   * composer showed. The send goes into the write queue first,
   * so it survives being offline and an app restart: `message.pending` shows it at once
   * with status `queued`, then `sending` once it is on the wire. Resolves with the stored
   * message, which the handle also emits as `message.new` once, and names as `message.sent`. A refused send rejects, turns
   * `failed` and comes as `write.failed`; retry() or discard() it by its clientMessageId.
   * Sending again with the same clientMessageId never duplicates.
   */
  send(
    m: MessageContent & {
      clientMessageId?: string;
      parentMessageId?: string;
      mentionedUserIds?: string[];
      mentionAll?: boolean;
      metadata?: Record<string, unknown>;
      skipLinkPreview?: boolean;
    },
  ): Promise<Message> {
    const clientMessageId = m.clientMessageId ?? uuidv7();
    const sending = this.#send({ ...m, clientMessageId });
    if (this.#position === null) {
      this.#earlySends.add(clientMessageId);
      void sending.catch(() => this.#earlySends.delete(clientMessageId));
    }
    return sending;
  }

  async #send(
    m: MessageContent & {
      clientMessageId?: string;
      parentMessageId?: string;
      mentionedUserIds?: string[];
      mentionAll?: boolean;
      metadata?: Record<string, unknown>;
      skipLinkPreview?: boolean;
    },
  ): Promise<Message> {
    const w: QueuedSend = {
      kind: "send",
      id: m.clientMessageId ?? uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      text: m.text ?? null,
      attachments: m.attachments ?? [],
      parentMessageId: m.parentMessageId ?? null,
      parent: null,
      mentionedUserIds: m.mentionedUserIds ?? [],
      mentionAll: m.mentionAll ?? false,
      metadata: m.metadata ?? {},
      ...(m.skipLinkPreview ? { skipLinkPreview: true } : {}),
      ...(m.customType !== undefined ? { customType: m.customType } : {}),
      // Where the send shows if it fails: after the newest message the user could see.
      afterSeq: this.#position,
    };
    const quote = m.parentMessageId ? this.#quoteFor(m.parentMessageId) : null;
    const keeping = this.#keep(w);
    // A reply waits for its quote, and a send of files on the device for their copies,
    // before it is queued; the sends after it wait their turn, so the queue keeps the
    // order of the calls.
    if (quote !== null || keeping !== null || this.#quoting !== null) {
      const prior = this.#quoting;
      const turn = (async () => {
        if (prior !== null) await prior;
        if (quote !== null) w.parent = await quote;
        if (keeping !== null) await keeping;
      })();
      const settled = turn.then(
        () => undefined,
        () => undefined,
      );
      this.#quoting = settled;
      try {
        await turn;
      } finally {
        if (this.#quoting === settled) this.#quoting = null;
      }
    }
    const sent = await this.client.enqueue(w);
    if (sent === null) throw new ChatError("The send was discarded.", "write_discarded", 0);
    return sent;
  }

  /**
   * Copies the send's files on the device with the client's file keeper, into `w`, so
   * they outlive a picker's temporary file until the send uploads them; null when there is
   * nothing to keep. A copy that fails keeps the URI as given.
   */
  #keep(w: QueuedSend): Promise<void> | null {
    const keeper = this.client.files;
    if (keeper === null || !w.attachments.some(isLocal)) return null;
    return (async () => {
      const kept: string[] = [];
      const attachments: AttachmentInput[] = [];
      for (const a of w.attachments) {
        if (!isLocal(a)) {
          attachments.push(a);
          continue;
        }
        const copy = await Promise.resolve()
          .then(() => keeper.keep(a.file.uri))
          .catch(() => null);
        if (copy === null) attachments.push(a);
        else {
          kept.push(copy.uri);
          // The copy is named by the keeper: the upload is named and typed after the file
          // picked.
          const name = a.name ?? uriName(a.file.uri) ?? undefined;
          const contentType = a.contentType ?? (copy.contentType || undefined);
          attachments.push({
            ...a,
            ...(name === undefined ? {} : { name }),
            ...(contentType === undefined ? {} : { contentType }),
            file: { uri: copy.uri },
          });
        }
      }
      w.attachments = attachments;
      if (kept.length > 0) w.kept = kept;
    })();
  }

  /**
   * Queues a write that is not a send after the sends still looking up their quote, so an
   * edit, delete or reaction of a reply just sent finds it queued, and the queue keeps the
   * order of the calls.
   */
  async #enqueueInTurn(
    w: Exclude<QueuedWrite, QueuedMark | QueuedReadAll>,
  ): Promise<Message | null> {
    if (this.#quoting !== null) await this.#quoting;
    return this.client.enqueue(w);
  }

  /**
   * The quote a send replying to `messageId` shows while queued: from the messages
   * `handle.state` shows or a reply held quotes, then from the store, never the network.
   * Null when none holds it; the stored message brings the server's.
   */
  async #quoteFor(messageId: string): Promise<MessageParent | null> {
    const shown = this.#state?.held(messageId);
    const known = this.#quotes.get(messageId) ?? null;
    if (shown !== undefined) {
      const quote = quoteOf(shown);
      return isNewerQuote(known, quote) ? known : quote;
    }
    if (known !== null) return known;
    const read = this.client.store.message;
    // Only this user's store is read, and an answer from after a newer client took it over
    // may be its user's, as for stored().
    if (read === undefined || !(await this.client.storeOwned())) return null;
    const stored = await read.call(this.client.store, this.id, messageId).catch(() => null);
    return stored && (await this.client.storeOwned()) ? quoteOf(stored) : null;
  }

  /**
   * Edits one of your own messages: its text, its metadata or both, as the
   * environment's `messageEditMode` allows; the pre-send hook decides on the edit as on a new message.
   * The edit is queued like a send. An edit of a send still queued rewrites it, and one of a
   * refused send rewrites it and sends it again, as retry() does: the edit settles with
   * that send, rejecting if it is refused again or discarded. An edit of a
   * stored message carries the version you hold, so it never overwrites a newer edit, and
   * a key that makes a replay apply once. Shown at once: `handle.state` shows the edit on
   * the message while it waits (see `edit.pending`). Resolves with the message after the
   * edit; every member's devices get `message.updated`. A refused edit rejects and comes as
   * `write.failed`, with the server's reason: `handle.state` shows the message as it is
   * again, and the edit stays failed in the queue for retry() or discard().
   */
  async edit(message: MessageRef, e: MessageEdit): Promise<Message> {
    const target = toTarget(message);
    const on = "messageId" in target ? this.#editedOn(target.messageId) : null;
    const edited = await this.#enqueueInTurn({
      kind: "edit",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      target,
      edit: e,
      version: on?.version ?? null,
      idempotencyKey: uuidv4(),
      base: on?.base ?? null,
    });
    if (edited === null) throw new ChatError("The edit was discarded.", "write_discarded", 0);
    return edited;
  }

  /**
   * Deletes one of your own messages for everyone, as the environment's `messageDeleteMode`
   * allows.
   * It becomes a tombstone with the same seq: its text, attachments and metadata are
   * erased. Queued like a send, and shown at once: `handle.state` shows the message deleted
   * while the delete waits (see `delete.pending`). Resolves with the tombstone, and every
   * member's devices get `message.deleted`; or with null when the message was a send still
   * queued, which is dropped with every write about it and never reaches the server. When
   * the server refuses it, it leaves the queue, the message shows again, and the promise
   * rejects with the `write.failed` error, which carries the server's reason.
   */
  delete(messageId: string): Promise<Message>;
  delete(message: { clientMessageId: string }): Promise<Message | null>;
  async delete(message: MessageRef): Promise<Message | null> {
    const deleted = await this.#enqueueInTurn({
      kind: "delete",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      target: toTarget(message),
    });
    // Only a delete of a send still queued answers null; a discarded one of a stored
    // message rejects, as its overload promises a message.
    if (deleted === null && typeof message === "string")
      throw new ChatError("The delete was discarded.", "write_discarded", 0);
    return deleted;
  }

  /**
   * Adds your reaction of `kind`, your app's name for it such as `heart`, to a message.
   * Each kind counts once per member, and a member adds at most 10 kinds to one message.
   * Queued like a send, and shown at once: `handle.state` puts it on the message while it
   * waits (see `reaction.pending`). Resolves with the message after it, and every member's
   * devices get `reaction.added`; or with null when an unreact() queued after it cancelled
   * both before either reached the server. When the server refuses it, it leaves the
   * queue and the message, and the promise rejects with the `write.failed` error.
   */
  async react(message: MessageRef, kind: string): Promise<Message | null> {
    return this.#reaction(message, kind, true);
  }

  /**
   * Removes your reaction of `kind` from a message; devices get `reaction.removed`. Like
   * react(), `handle.state` takes it off the message at once.
   */
  async unreact(message: MessageRef, kind: string): Promise<Message | null> {
    return this.#reaction(message, kind, false);
  }

  /**
   * Your sends to this conversation the server has not stored yet, in the order sent:
   * show them after the messages delivered, as `sending` or `failed`. After an app
   * restart on a lasting store, this is where they come back from.
   */
  async pending(): Promise<LocalMessage[]> {
    return (await this.client.queuedWrites(this.id)).flatMap((w) =>
      w.kind === "send" ? [toLocal(w)] : [],
    );
  }

  /**
   * Your reactions to this conversation's messages the server has not answered yet, in the
   * order made: show them on their messages until `reaction.sent` or `reaction.unsent`.
   * After an app restart on a lasting store, this is where they come back from.
   */
  async pendingReactions(): Promise<PendingReaction[]> {
    return (await this.client.queuedWrites(this.id)).flatMap((w) =>
      w.kind === "reaction" && w.state !== "failed" ? [toPendingReaction(w, w.state)] : [],
    );
  }

  /**
   * Your deletes of this conversation's messages the server has not answered yet, in the
   * order made: show those messages deleted until `delete.sent` or `delete.unsent`. After
   * an app restart on a lasting store, this is where they come back from.
   */
  async pendingDeletes(): Promise<PendingDelete[]> {
    return (await this.client.queuedWrites(this.id)).flatMap((w) =>
      w.kind === "delete" && w.state !== "failed" ? [toPendingDelete(w, w.state)] : [],
    );
  }

  /**
   * Your edits of this conversation's stored messages the server has not answered yet, in
   * the order made: show them on their messages until `edit.sent` or `edit.unsent`. After
   * an app restart on a lasting store, this is where they come back from.
   */
  async pendingEdits(): Promise<PendingEdit[]> {
    return (await this.client.queuedWrites(this.id)).flatMap((w) =>
      w.kind === "edit" && w.state !== "failed" ? [toPendingEdit(w, w.state)] : [],
    );
  }

  /** The user this client acts for, or null before it knows; see `ChatClient.userId`. */
  userId(): string | null {
    return this.client.userId;
  }

  /** Every queued write of this conversation, failed ones included, in order. */
  writes(): Promise<QueuedWrite[]> {
    return this.client.queuedWrites(this.id);
  }

  /**
   * Queues a failed write of this conversation again, in its place: a send by its
   * clientMessageId. Resolves false when no write of this conversation by that id has failed.
   */
  retry(writeId: string): Promise<boolean> {
    // A failed send retried and failed again shows where it was retried, not where it was
    // first sent.
    return this.client.retryWrite(writeId, { conversationId: this.id, afterSeq: this.#position });
  }

  /**
   * Drops a queued or failed write of this conversation; dropping a send drops the writes
   * about it too, and comes as `message.unsent`. Resolves false when none of this
   * conversation waits by that id: a write on the wire can no longer be dropped, nor a
   * send the server may already hold (its answer was lost), which its answer or catch-up
   * shows instead.
   */
  discard(writeId: string): Promise<boolean> {
    return this.client.discardWrite(writeId, this.id);
  }

  /** The version and content an edit of `messageId` is made on: the newest you know. */
  #editedOn(messageId: string): { version: number; base: EditBase } | null {
    const held = this.#versions.get(messageId);
    const base = this.#bases.get(messageId);
    const replied = this.#replies.get(messageId);
    if (replied && (held === undefined || replied.version > held))
      return { version: replied.version, base: { text: replied.text, metadata: replied.metadata } };
    return held !== undefined && base !== undefined ? { version: held, base } : null;
  }

  /** @internal The reply to one of your edits, deletes or reactions of a message. */
  noteReply(m: Message) {
    if (m.version > (this.#replies.get(m.id)?.version ?? 0)) this.#replies.set(m.id, m);
  }

  /** @internal A queued write changed state. */
  writeChanged(w: QueuedWrite) {
    if (w.kind === "reaction" && w.state !== "failed")
      notify(this.#listeners["reaction.pending"], toPendingReaction(w, w.state));
    if (w.kind === "delete" && w.state !== "failed")
      notify(this.#listeners["delete.pending"], toPendingDelete(w, w.state));
    if (w.kind === "edit" && w.state !== "failed")
      notify(this.#listeners["edit.pending"], toPendingEdit(w, w.state));
    if (w.kind !== "send") return;
    const local = toLocal(w);
    notify(this.#listeners["message.pending"], local);
  }

  /** @internal The server applied a queued reaction; `m` is the message after it. */
  reactionSent(w: QueuedReaction, m: Message) {
    const sent: SentReaction = { writeId: w.id, message: m };
    notify(this.#listeners["reaction.sent"], sent);
  }

  /** @internal The client learned its user from a token: its reactions can show. */
  userKnown() {
    this.#state?.userKnown();
  }

  /** @internal A queued reaction left the queue without being applied. */
  reactionUnsent(w: QueuedReaction) {
    // As it last was: a refused reaction (failed now) was on the wire.
    const last = w.state === "queued" ? "queued" : "sending";
    notify(this.#listeners["reaction.unsent"], toPendingReaction(w, last));
  }

  /** @internal The server applied a queued delete; `m` is the tombstone. */
  deleteSent(w: QueuedDelete, m: Message) {
    const sent: SentDelete = { writeId: w.id, message: m };
    notify(this.#listeners["delete.sent"], sent);
  }

  /** @internal A queued delete left the queue without being applied. */
  deleteUnsent(w: QueuedDelete) {
    // As it last was: a refused delete (failed now) was on the wire.
    const last = w.state === "queued" ? "queued" : "sending";
    notify(this.#listeners["delete.unsent"], toPendingDelete(w, last));
  }

  /** @internal The server applied a queued edit; `m` is the message after it. */
  editSent(w: QueuedEdit, m: Message) {
    const sent: SentEdit = { writeId: w.id, message: m };
    notify(this.#listeners["edit.sent"], sent);
  }

  /** @internal A queued edit stopped waiting unapplied: refused, discarded or cancelled. */
  editUnsent(w: QueuedEdit) {
    // As it last was: a refused edit (failed now) was on the wire.
    const last = w.state === "queued" ? "queued" : "sending";
    notify(this.#listeners["edit.unsent"], toPendingEdit(w, last));
  }

  /** @internal A queued send left the queue without being sent. */
  writeRemoved(w: QueuedSend) {
    const local = toLocal(w);
    notify(this.#listeners["message.unsent"], local);
  }

  /** @internal The server stored a queued send as `m`. */
  writeSent(w: QueuedSend, m: Message) {
    const sent: SentMessage = { clientMessageId: w.id, message: m };
    notify(this.#listeners["message.sent"], sent);
  }

  /** @internal The server refused a queued write for good. */
  writeFailed(f: FailedWrite) {
    // A listener that throws must not stop the queue before a refused reaction leaves it.
    notify(this.#listeners["write.failed"], f);
  }

  /**
   * Reads again the messages given, to renew their signed links: a managed file's `url`
   * and `thumbnailUrl` work until its `expiresAt`, a day after the message was read unless
   * the environment signs shorter links (`attachmentLinkTtlSeconds`), and so does a link
   * preview's image.
   * Each message you hold comes as `message.updated` with new links (or as it is now, if it
   * changed), and is returned; one no longer in history is left out. `handle.state`
   * renews the links of the messages it shows before they expire; call this when you show
   * messages yourself, such as when an image fails to load.
   */
  async renewLinks(messages: readonly Message[]): Promise<Message[]> {
    await this.#restored;
    const wanted = new Map(
      messages.filter((m) => m.conversationId === this.id).map((m) => [m.id, m.seq]),
    );
    const seqs = [...wanted.values()].sort((a, b) => a - b);
    const renewed: Message[] = [];
    // Pages of the seq range, from just before the first message wanted to the last.
    let i = 0;
    while (i < seqs.length) {
      const from = (seqs[i] ?? 1) - 1;
      const last = seqs.at(-1) ?? from;
      const page = await this.client.fetchAfter(this.id, from, Math.min(MAX_PAGE, last - from));
      const pageRenewed: Message[] = [];
      try {
        for (const m of page.data) {
          if (!wanted.has(m.id)) continue;
          const updated = this.#renewed(m);
          if (updated !== null) {
            pageRenewed.push(updated);
            renewed.push(updated);
          }
        }
      } finally {
        if (pageRenewed.length > 0) this.#save((store) => store.saveChanges(pageRenewed));
      }
      const end = page.data.at(-1)?.seq ?? last;
      while (i < seqs.length && (seqs[i] ?? 0) <= end) i++;
      if (page.data.length === 0) break;
    }
    return renewed;
  }

  /**
   * A message read again for its links: held and emitted when it is the version
   * held. A newer version is left to delivery, which emits it as its own change (a delete
   * as `message.deleted`, a reaction as `reaction.added`); holding it here would drop that.
   */
  #renewed(fresh: Message): Message | null {
    const m = this.#newest(fresh);
    const held = this.#versions.get(m.id);
    if (held === undefined || m.version !== held || this.#closed) return null;
    this.#hold(m);
    notify(this.#listeners["message.updated"], m);
    return m;
  }

  /**
   * Removes the link preview of one of your own messages for good: an edit no
   * longer brings one back, and every member's devices get `message.updated`. Resolves
   * with the message after it. Removing a removed preview changes nothing.
   */
  async removeLinkPreview(messageId: string): Promise<Message> {
    const m = toMessage(
      await this.client.rest<WireMessage>(
        "DELETE",
        apiPath`/conversations/${this.id}/messages/${messageId}/link_preview`,
      ),
    );
    // The removal takes the message to a new version: the next edit is made on it.
    this.noteReply(m);
    return m;
  }

  /**
   * Opens a file whose `view` withholds its links and resolves with them. The
   * first call opens a window of the policy's `openSeconds`; calls while its links are
   * valid open nothing and resolve with the same links, so a retry or a slow network
   * costs no open. After that, each call opens the next window while `opensLeft` allows,
   * and fails with `view_closed` once the member has none or the file closed. Each open
   * reaches the members as `message.updated` with the new `view.openedBy`. A file with no
   * policy resolves with its links and no window.
   */
  async openAttachment(messageId: string, attachmentId: string): Promise<OpenedAttachment> {
    return toOpenedAttachment(
      await this.client.rest<S["OpenedAttachment"]>(
        "POST",
        apiPath`/conversations/${this.id}/messages/${messageId}/attachments/${attachmentId}/views`,
      ),
    );
  }

  /**
   * Ends the user's window on a file with a view policy before its time, such as
   * when the video they opened finished, and resolves with the message after it. From
   * then on `openAttachment` gives that window's links no more: it opens the next window
   * while `opensLeft` allows, and fails with `view_closed` after. The links already given
   * keep working until their `expiresAt`, since a signed link cannot be called back; stop
   * showing the file yourself. A call with no window giving links changes nothing. Each
   * call sends an Idempotency-Key, a new one unless you pass `idempotencyKey`, so a retry
   * after a lost answer gets that answer back and never closes a window opened since:
   * retry an `outcome_unknown` with the key the error names. The change reaches the
   * members as `message.updated`.
   */
  async closeAttachment(
    messageId: string,
    attachmentId: string,
    opts?: WriteOptions,
  ): Promise<Message> {
    const m = toMessage(
      await this.client.rest<WireMessage>(
        "POST",
        apiPath`/conversations/${this.id}/messages/${messageId}/attachments/${attachmentId}/views/close`,
        undefined,
        keyed(opts),
      ),
    );
    // The close takes the message to a new version: the next edit is made on it.
    this.noteReply(m);
    return m;
  }

  /**
   * Reports another member of this conversation, optionally for one message they sent.
   * The report keeps the messages as you see them now and reaches your server through
   * its webhook endpoints as `report.created`. It blocks no one: call
   * `client.block()` too for "report and block". Reporting the same user for the same
   * message (or for none) again returns the stored report, so it is safe to retry.
   */
  async report(input: ReportInput): Promise<Report> {
    return toReport(
      await this.client.rest<S["Report"]>(
        "POST",
        apiPath`/conversations/${this.id}/reports`,
        reportBody(input),
      ),
    );
  }

  #reaction(message: MessageRef, reaction: string, added: boolean): Promise<Message | null> {
    return this.#enqueueInTurn({
      kind: "reaction",
      id: uuidv7(),
      conversationId: this.id,
      state: "queued",
      error: null,
      target: toTarget(message),
      reaction,
      added,
    });
  }

  /**
   * Follows the presence of the conversation's other member (`client.presence`) until
   * the returned function is called: call it when the conversation's screen opens, and the
   * function when it closes. It reads the members first, so their presence comes a moment
   * later; opened offline, after the next connect.
   */
  followPresence(): () => void {
    let stop: (() => void) | null = null;
    let stopped = false;
    const read = () =>
      this.get().then(
        (c) => {
          if (stopped || stop) return;
          offConnected();
          // Your own member, the one with an unread count, is not followed: Core leaves it out.
          const others = c.members.filter((m) => m.unreadCount === null).map((m) => m.userId);
          stop = this.client.presence.follow(others);
        },
        // Read again after the next connect, as when the screen opened offline. A
        // conversation that cannot be read for good has no members to follow.
        (e: unknown) => {
          if (!(e instanceof ChatError && e.retryable)) offConnected();
        },
      );
    const offConnected = this.client.on("connection.changed", (s) => {
      if (s === "connected") void read();
    });
    void read();
    return () => {
      stopped = true;
      offConnected();
      stop?.();
    };
  }

  /**
   * Tells the other members you are typing. Call it on every keystroke: it sends at most
   * one `start` per 3 seconds, a stopTyping() in between included, and only while
   * connected, since typing is never queued.
   */
  typing() {
    const now = performance.now();
    const sameConnection = this.#typingConnection === this.client.connection;
    if (
      sameConnection &&
      this.#typingSince !== null &&
      now - this.#typingSince < TYPING_INTERVAL_MS
    )
      return;
    // A start dropped while offline is not remembered, so the next keystroke sends one.
    if (this.client.sendNow("typing", { conversation_id: this.id, state: "start" })) {
      this.#typingSince = now;
      this.#typing = true;
      this.#typingConnection = this.client.connection;
    }
  }

  /** Tells the other members you stopped typing, for example after a send or a clear. */
  stopTyping() {
    if (!this.#typing) return;
    this.#typing = false;
    // A start sent on an earlier connection is unknown to this socket, which drops the stop.
    if (this.#typingConnection !== this.client.connection) return;
    this.client.sendNow("typing", { conversation_id: this.id, state: "stop" });
  }

  /**
   * Stops an AI reply streaming in this conversation, as a member may: it ends
   * with the text so far, as `stopped`, and the agent's server is told to stop its model.
   * Resolves with the reply's stored message, which also comes as `message.updated` (or
   * `message.deleted`, for a reply stopped before its first text). Goes over the socket when
   * connected, else as a request; a reply that already ended resolves with how it ended.
   */
  async stopReply(message: string | Pick<Message, "id">): Promise<Message> {
    const messageId = typeof message === "string" ? message : message.id;
    const replyId = replyIdOf({ conversationId: this.id, id: messageId });
    let answer: ReplyAnswer;
    try {
      answer =
        this.client.state === "connected"
          ? ((await this.client.sendFrameNow("stop_reply", { reply_id: replyId })) as ReplyAnswer)
          : await this.client.rest<ReplyAnswer>(
              "POST",
              apiPath`/replies/${replyId}/stop`,
              undefined,
              {
                headers: { "Idempotency-Key": uuidv4() },
                keyGenerated: true,
              },
            );
    } catch (e) {
      // Ended first, by its server, another member or a stop whose answer was lost.
      if (!(e instanceof ChatError && e.code === "reply_ended")) throw e;
      answer = await this.client.rest<S["Reply"]>("GET", apiPath`/replies/${replyId}`);
    }
    const ended = this.#replyAnswered(messageId, answer);
    if (ended === null)
      throw new ChatError("The reply is still streaming.", "reply_streaming", 409);
    return ended;
  }

  /**
   * @internal The text so far of the AI reply in message `messageId` while it streams, as
   * the deltas and syncs brought it, or undefined.
   */
  streamed(messageId: string): string | undefined {
    return this.#live.text(messageId);
  }

  /** @internal What each streaming reply's agent is doing, oldest reply first. */
  agentStatuses(): readonly AgentStatus[] {
    return this.#live.statuses();
  }

  /** @internal Called for every message.delta frame of this conversation. */
  receiveDelta(d: MessageDelta) {
    const r = this.#live.delta(d);
    if (r.kind === "grew") notify(this.#listeners["message.delta"], r.delta);
    else if (r.kind === "gap") this.#syncReply(d.messageId);
  }

  /** @internal Called for every agent_status frame of this conversation. */
  receiveAgentStatus(s: AgentStatus | { messageId: string; state: null }) {
    if (!this.#live.status(s)) return;
    this.#tellStatus(s.messageId);
  }

  #tellStatus(messageId: string) {
    const status = this.#live.statuses().find((x) => x.messageId === messageId) ?? null;
    notify(this.#listeners["agent.status"], { conversationId: this.id, messageId, status });
  }

  /**
   * Asks for the text so far of the reply in `messageId`, once at a time: over
   * the socket, which sends it on the next connection when there is none now. A sync that
   * fails leaves the reply as held; the next gap or connection asks again.
   */
  #syncReply(messageId: string) {
    if (this.#closed || this.#syncing.has(messageId)) return;
    this.#syncing.add(messageId);
    const replyId = replyIdOf({ conversationId: this.id, id: messageId });
    void this.client
      .sendFrame("reply_sync", { reply_id: replyId })
      .then((answer) => {
        this.#replyAnswered(messageId, answer as ReplyAnswer);
      })
      .catch((e: unknown) => {
        // No such reply for this member: it is gone, and its message's change says how.
        if (e instanceof ChatError && e.code === "not_found") this.#endReply(messageId);
      })
      .finally(() => this.#syncing.delete(messageId));
  }

  /**
   * Takes what the server answered about a reply: its text so far while it streams (null
   * returned), or its stored message once it ended, applied as a change and returned.
   */
  #replyAnswered(messageId: string, r: ReplyAnswer): Message | null {
    if ("state" in r && r.state === "streaming") {
      const { delta, statusChanged } = this.#live.synced(
        this.id,
        messageId,
        r.text ?? "",
        r.length ?? 0,
        r.status ?? null,
      );
      if (delta !== null) notify(this.#listeners["message.delta"], delta);
      if (statusChanged) this.#tellStatus(messageId);
      return null;
    }
    if (r.message === undefined) return null;
    const m = toMessage(r.message);
    this.receiveChange(m.deletedAt === null ? "message.updated" : "message.deleted", m);
    return m;
  }

  /** Ends the reply in `m` once it no longer streams, if it was one. */
  #settleReply(m: Message) {
    if ((m.stream !== null || this.#live.has(m.id)) && (!isStreaming(m) || m.deletedAt !== null))
      this.#endReply(m.id);
  }

  #endReply(messageId: string) {
    if (this.#live.end(messageId))
      notify(this.#listeners["agent.status"], { conversationId: this.id, messageId, status: null });
  }

  /** Ends every reply here, when none can stream on: their changes say how each ended. */
  #endReplies() {
    for (const id of this.#live.ids()) this.#endReply(id);
  }

  /** Clears every reply's status here, keeping its text until its change says how it ended. */
  #quietReplies() {
    for (const id of this.#live.ids())
      if (this.#live.status({ messageId: id, state: null })) this.#tellStatus(id);
  }

  /** @internal Called for every typing frame of this conversation. */
  receiveTyping(t: TypingEvent) {
    const pending = this.#typingExpiry.get(t.userId);
    // A stop for a member not typing here, such as one whose start already expired, is
    // not told again.
    if (t.state === "stop" && pending === undefined) return;
    clearTimeout(pending);
    this.#typingExpiry.delete(t.userId);
    if (t.state === "start") {
      const expire = () => {
        this.#typingExpiry.delete(t.userId);
        this.#emitTyping({ ...t, state: "stop" });
      };
      this.#typingExpiry.set(t.userId, setTimeout(expire, TYPING_EXPIRY_MS));
      // A refresh of a start already told only extends it.
      if (pending !== undefined) return;
    }
    this.#emitTyping(t);
  }

  #emitTyping(t: TypingEvent) {
    notify(this.#listeners.typing, t);
  }

  /** @internal Ends every member's typing here now, when no frame about it can come. */
  endTyping() {
    for (const [userId, timer] of this.#typingExpiry) {
      clearTimeout(timer);
      this.#typingExpiry.delete(userId);
      this.#emitTyping({ conversationId: this.id, userId, state: "stop" });
    }
  }

  /** @internal Called for every member.delivered of this conversation. */
  receiveDelivered(r: DeliveryReceipt) {
    const told = this.#receiptsOf(r.userId);
    if (r.seq <= told.delivered) return;
    told.delivered = r.seq;
    notify(this.#listeners["member.delivered"], r);
  }

  /** @internal Called for every member.read. */
  receiveRead(r: ReadReceipt) {
    const told = this.#receiptsOf(r.userId);
    if (r.seq <= told.read) return;
    told.read = r.seq;
    notify(this.#listeners["member.read"], r);
  }

  #receiptsOf(userId: string) {
    // The caller may move it.
    this.#highest = null;
    let told = this.#receipts.get(userId);
    if (!told) {
      told = { read: 0, delivered: 0 };
      this.#receipts.set(userId, told);
    }
    return told;
  }

  /** @internal Called for every conversation.updated frame of this conversation. */
  receiveUpdate(c: Conversation) {
    // A conversation that is not active takes no typing, so no stop for it can come. Its
    // replies end after the pre-send hook, and those ends come as changes: until then each
    // keeps its text so far, and only its agent's status clears.
    if (c.state !== "active") {
      this.endTyping();
      this.#quietReplies();
    }
    // First, so a listener that reads status() sees the receipts the update carries.
    this.#learnReceipts(c);
    notify(this.#listeners["conversation.updated"], c);
    const connection = this.client.connection;
    this.#enqueue(connection, () => this.#follow(c.version, connection));
  }

  /** @internal Called for the conversation.deleted frame of this conversation. */
  receiveDeleted() {
    this.endTyping();
    this.#endReplies();
    notify(this.#listeners["conversation.deleted"], { conversationId: this.id });
  }

  /** @internal Called for every message.new. */
  receive(m: Message) {
    // A reply that starts now gets its deltas from offset 0: nothing to sync.
    if (isStreaming(m)) this.#live.start(m.id, m.senderId);
    const start = this.#start;
    if (start.state !== "at" && (start.earliest === null || m.seq < start.earliest.seq))
      start.earliest = m;
    const connection = this.client.connection;
    this.#enqueue(connection, () => this.#deliver(m, connection));
  }

  /**
   * @internal Called for every message.updated and message.deleted. Queued behind
   * message.new, so it follows it.
   */
  receiveChange(kind: MessageChange, m: Message) {
    this.#keepForLoad(m);
    const connection = this.client.connection;
    this.#enqueue(connection, () =>
      this.#liveChange(m, connection, () => {
        notify(this.#listeners[kind], m);
      }),
    );
  }

  /** @internal Called for every reaction.added and reaction.removed, queued like a change. */
  receiveReaction(kind: ReactionEvent, c: ReactionChange) {
    this.#keepForLoad(c.message);
    const connection = this.client.connection;
    this.#enqueue(connection, () =>
      this.#liveChange(c.message, connection, () => {
        notify(this.#listeners[kind], c);
      }),
    );
  }

  /**
   * @internal Called after every welcome: emits what was stored while the socket was down,
   * then the edits made meanwhile.
   */
  catchUp() {
    const connection = this.client.connection;
    this.#enqueue(connection, () => this.#catchUpAll(connection));
    // A reconnect may have missed deltas and statuses, so each reply held as streaming asks
    // for its text so far. A socket's welcome also sends them, but only for its
    // first 50 replies and those it read in time; a long-poll session's sends none.
    for (const id of this.#live.ids()) this.#syncReply(id);
  }

  /**
   * Emits the stored messages after the position, as they are now, then the changes in
   * the feed after the version held, which an earlier catch-up cut off by a drop or an
   * error left where it stopped.
   */
  async #catchUpAll(connection: number) {
    if (this.#checkHistory) {
      const { lastSeq } = await this.get();
      if (!this.#isCurrent(connection)) return;
      this.#checkHistory = false;
      const at = this.#position;
      // A history shorter than the position is not the one the store holds.
      if (at !== null && lastSeq < at) this.#resetHistory();
    }
    await this.#begin();
    await this.#emitStored(Number.POSITIVE_INFINITY, connection);
    await this.#emitChanges(connection);
  }

  /** Forgets the position and what the store holds of the conversation, and tells the app. */
  #resetHistory() {
    this.lastSeq = null;
    this.#start = { state: "none", earliest: null };
    this.#feedVersion = null;
    this.#versions.clear();
    this.#quotes.clear();
    // Its replies may still stream: forgotten, not ended, so the new history holds them again.
    for (const messageId of this.#live.clear())
      notify(this.#listeners["agent.status"], { conversationId: this.id, messageId, status: null });
    this.#save((store) => store.deleteConversation(this.id), true);
    notify(this.#listeners["history.reset"], { conversationId: this.id });
  }

  /**
   * The seq delivery continues after: the higher of lastSeq and where delivery started, or
   * null before the handle has a start.
   */
  get #position(): number | null {
    if (this.#start.state !== "at") return null;
    return Math.max(this.lastSeq ?? 0, this.#start.seq);
  }

  /** The handle has its start: `none` or `reading` to `at`. */
  #startAt(seq: number, feedVersion: number, from: StartSource) {
    if (this.#start.state === "at")
      throw new Error(`conversation ${this.id} already has a start, from ${this.#start.from}`);
    this.#start = { state: "at", seq, from };
    this.#feedVersion = feedVersion;
    this.#save();
  }

  /**
   * Moves a start read from the conversation below `m`, a message stored before the read
   * answered whose push came after it, while nothing is shown yet. Returns whether it did.
   */
  #lower(m: Message): boolean {
    const start = this.#start;
    if (start.state !== "at" || start.from !== "read" || this.lastSeq !== null) return false;
    if (m.seq > start.seq) return false;
    this.#start = { state: "at", seq: m.seq - 1, from: "read" };
    // Every change before the message's send is of a message before it.
    this.#feedVersion = Math.min(this.#feedVersion ?? m.version, m.version - 1);
    return true;
  }

  /**
   * Gives a handle with no position its start, and resolves with the position. Every
   * message after the start is emitted, in seq order, with gaps fetched first. The start
   * is the end of the page of a load() in flight, or else the conversation as it is now:
   * it is read when the handle opens, before any push is delivered, since pushes can
   * arrive out of seq order and a start taken from the first one would drop an earlier
   * message whose push came second. A message that reached the handle before the read
   * answered, or that a send made before then stored, is emitted too: the start goes
   * below the lowest one, and below a later push too while nothing is shown yet. A
   * message stored before the read whose push comes after a later message was shown is
   * history, which load() returns.
   */
  async #begin(): Promise<number> {
    let page = this.#pageLoad;
    while (this.#position === null && page !== null) {
      await page.catch(() => undefined);
      // A load() called while this one was in flight gives the start if this one did not:
      // a read now could answer after that page was built, past the page's end.
      page = page === this.#pageLoad ? null : this.#pageLoad;
    }
    const known = this.#start;
    if (known.state === "at") return this.#position ?? known.seq;
    // Sends made before it are not waited for: one answered after the start is emitted
    // when its answer comes (#deliver), so a slow send holds up no delivery.
    const read = this.get();
    const reading: Start = { state: "reading", read, earliest: known.earliest };
    this.#start = reading;
    let c: Conversation;
    try {
      c = await read;
    } catch (e) {
      this.#start = { state: "none", earliest: reading.earliest };
      throw e;
    }
    const earliest = reading.earliest;
    const below = earliest !== null && earliest.seq <= c.lastSeq;
    // Every change before the earliest message's send is of a message before it.
    if (below) this.#startAt(earliest.seq - 1, Math.min(c.version, earliest.version - 1), "read");
    else this.#startAt(c.lastSeq, c.version, "read");
    return this.#position ?? c.lastSeq;
  }

  /**
   * Serialises deliveries and fetches, so emission stays in seq order. A step that fails
   * on a retryable error hands over to a catch-up retry on the same connection, which
   * keeps later steps waiting.
   */
  #enqueue(connection: number, step: () => Promise<void>) {
    this.#queue = this.#queue.then(step).catch((e: unknown) => {
      if (isRetryable(e))
        return this.#retryCatchUp(connection, e instanceof ChatError ? e.retryAfterMs : null);
    });
  }

  /**
   * Whether the connection that scheduled a step is still up. Work for an ended connection
   * stops: the welcome of the next one queues a catch-up from the position reached.
   */
  #isCurrent(connection: number): boolean {
    return this.client.state === "connected" && this.client.connection === connection;
  }

  async #deliver(m: Message, connection: number) {
    let from = await this.#begin();
    // A message stored before the start's read answered, whose push came after it.
    const lowered = this.#lower(m);
    if (lowered) from = m.seq - 1;
    // Gap: fetch what we missed before rendering this one.
    if (m.seq > from + 1) {
      await this.#emitStored(m.seq, connection);
      // The message is stored, so the next connection's catch-up delivers it.
      if (!this.#isCurrent(connection)) return;
    }
    // Read again: load() may have moved the position while the repair was in flight.
    const at = this.#position;
    if (at !== null && m.seq <= at) {
      // A send made before the start, stored before the start's read answered, whose
      // answer came after a later message was shown: never emitted, so it is now, below
      // the position. Anything else is already held: drop.
      const me = this.client.userId;
      if (this.#earlySends.has(m.clientMessageId) && (me === null || m.senderId === me))
        this.#emitBelow(m);
      return;
    }
    // History ended short of this seq; emitting now would leave a hole. It is emitted once
    // a catch-up reaches the seq before it, as history may not yet hold the message itself.
    if (at !== null && m.seq > at + 1) {
      this.#lagging.set(m.seq, m);
      await this.#retryCatchUp(connection);
      if (!(await this.#emitLagging(connection))) this.#retryLagging(connection);
      return;
    }
    this.#emit(m);
    // A change of a message below the start that came before its push was dropped as of a
    // message not held: the feed is read from below it, so the app gets that change now.
    if (lowered) return this.#emitChanges(connection);
    await this.#follow(m.version, connection);
  }

  /**
   * A live edit, delete or reaction change. A change of a message after the position is
   * of one not delivered yet: history brings it first, as it is now, so the change is
   * held by then. The messages history brings do not move the feed position, since their
   * sends' versions are not known, so the change's version then reads the feed unless it
   * is the next one.
   */
  async #liveChange(m: Message, connection: number, emit: () => void) {
    const at = await this.#begin();
    if (m.seq > at) {
      await this.#emitStored(m.seq + 1, connection);
      if (!this.#isCurrent(connection)) return;
    }
    this.#applyChange(m, emit);
    await this.#follow(m.version, connection);
  }

  /**
   * Moves the feed position to a live change's version when it is the next one. A higher
   * version means a change in between has not come, or never will to this member (a
   * shadowed message): the feed is read from the position, which ends at the
   * conversation's version.
   */
  async #follow(version: number, connection: number) {
    const at = this.#feedVersion;
    if (at === null || version <= at) return;
    if (version === at + 1) {
      this.#feedVersion = version;
      this.#save();
      return;
    }
    await this.#emitChanges(connection);
  }

  /**
   * The page of history after `from`, shared by the walks that ask for it at once: a
   * load() over a gap and the catch-up of a restored position walk the same pages.
   */
  #pageAfter(from: number): Promise<MessagePage> {
    let page = this.#pagesAfter.get(from);
    if (page === undefined) {
      page = this.client.fetchAfter(this.id, from);
      this.#pagesAfter.set(from, page);
      const done = () => this.#pagesAfter.delete(from);
      void page.then(done, done);
    }
    return page;
  }

  /**
   * Emits stored messages after the position and before `beforeSeq`, page by page, while
   * `connection` is up, or always for null. A page that arrives after it ended is
   * discarded unread.
   */
  async #emitStored(beforeSeq: number, connection: number | null) {
    // load() passes no connection: its fetches go over HTTP whether the socket is up or not.
    const current = () => connection === null || this.#isCurrent(connection);
    for (let from = this.#position; from !== null && from + 1 < beforeSeq; ) {
      if (!current()) return;
      const page = await this.#pageAfter(from);
      if (!current()) return;
      let received = 0;
      const emitted: Message[] = [];
      let skipped = false;
      try {
        for (const m of page.data) {
          // Compare with the current position, not `from`: load() may have passed it.
          if (m.seq > (this.#position ?? from) && m.seq < beforeSeq) {
            this.#emit(m, emitted);
            received = m.seq;
          }
        }
        // This device has them now, as it has a live one, so the other members get a receipt.
        if (received > 0) this.client.ack(this.id, received);
        // History skips straight to beforeSeq or past it: the seqs in between exist but are
        // hidden from this reader (shadowed by moderation), so there is nothing to wait for.
        if (page.data.some((m) => m.seq >= beforeSeq)) {
          if ((this.#position ?? from) < beforeSeq - 1) {
            this.lastSeq = beforeSeq - 1;
            skipped = true;
          }
          return;
        }
      } finally {
        if (emitted.length > 0) this.#save((store) => store.saveMessages(emitted));
        else if (skipped) this.#save();
      }
      const next = this.#position;
      // Stop at the end of history, or if the page did not move the position forward.
      if (!page.hasMore || next === from) return;
      from = next;
    }
  }

  /**
   * Emits the edits in the change feed after the version held, page by page, while
   * `connection` is up. Messages after the position are delivered from history first, as
   * they are now. Each page moves the version held to its last change, and the last page
   * to the conversation's version, past changes this member may not see.
   */
  async #emitChanges(connection: number) {
    for (let after = this.#feedVersion; after !== null; ) {
      if (!this.#isCurrent(connection)) return;
      const page = await this.client.fetchEvents(this.id, after);
      if (!this.#isCurrent(connection)) return;
      const newest = Math.max(0, ...page.data.map((e) => e.message.seq));
      const at = this.#position;
      if (at !== null && newest > at) {
        await this.#emitStored(newest + 1, connection);
        if (!this.#isCurrent(connection)) return;
      }
      const messages: Message[] = [];
      const changes: Message[] = [];
      let reached = after;
      let flushPosition = false;
      try {
        for (const e of page.data)
          if (e.kind === "message.updated" || e.kind === "message.deleted") {
            const kind = e.kind;
            this.#applyChange(
              e.message,
              () => {
                notify(this.#listeners[kind], e.message);
              },
              { messages, changes },
            );
          }
        reached = page.hasMore ? (page.data.at(-1)?.version ?? after) : page.version;
        const held = this.#feedVersion ?? after;
        if (reached > held) {
          this.#feedVersion = reached;
          flushPosition = true;
        }
      } finally {
        if (messages.length > 0 || changes.length > 0) {
          this.#save(async (store) => {
            if (messages.length > 0) await store.saveMessages(messages);
            if (changes.length > 0) await store.saveChanges(changes);
          });
        } else if (flushPosition) {
          this.#save();
        }
      }
      if (!page.hasMore || reached <= after) return;
      after = reached;
    }
  }

  /**
   * Emits a change to a held message, unless its version is already held. A change of a
   * message not held is dropped: the app never got the message, and gets it as it is now
   * when it loads it or when history delivers it.
   */
  #applyChange(m: Message, emit: () => void, batch?: { messages: Message[]; changes: Message[] }) {
    this.#keepForLoad(m);
    // A reply that ended, held or not, takes no more deltas.
    this.#settleReply(m);
    // A quoted message's change updates its replies' quotes, held or not.
    this.#requote(m);
    const at = this.#position;
    const held = this.#versions.get(m.id);
    if (at === null || m.seq > at) return;
    // A message the app has not been given may still be in the store from an earlier run.
    if (held === undefined) {
      if (batch) batch.changes.push(m);
      else this.#save((store) => store.saveChanges([m]));
      return;
    }
    if (m.version <= held) return;
    this.#hold(m);
    emit();
    // The store keeps the latest messages only: an older page's change updates a
    // copy it holds and adds none.
    if (batch) {
      if (this.#olderOnly.has(m.id)) batch.changes.push(m);
      else batch.messages.push(m);
      return;
    }
    this.#save((store) =>
      this.#olderOnly.has(m.id) ? store.saveChanges([m]) : store.saveMessages([m]),
    );
  }

  /**
   * Keeps a change for the page of a load() or stored() in flight. A live change is kept
   * as it arrives, since a handle reading its start holds its queue until the page is back.
   */
  #keepForLoad(m: Message) {
    if (this.#loading > 0 && m.version > (this.#loadChanges.get(m.id)?.version ?? 0))
      this.#loadChanges.set(m.id, m);
  }

  #hold(m: Message) {
    // A send made before the start that the app now holds, by a page or by its emit, is
    // never emitted below the position again.
    this.#earlySends.delete(m.clientMessageId);
    // A reply still streaming that came from history or the store, not from its start:
    // its text so far is asked for.
    if (isStreaming(m) && m.deletedAt === null) {
      if (this.#live.start(m.id, m.senderId)) this.#syncReply(m.id);
    } else this.#settleReply(m);
    if (m.parentMessageId !== null && isNewerQuote(m.parent, this.#quotes.get(m.parentMessageId)))
      this.#quotes.set(m.parentMessageId, m.parent as MessageParent);
    this.#requote(m);
    if (m.version < (this.#versions.get(m.id) ?? 0)) return;
    this.#versions.set(m.id, m.version);
    this.#bases.set(m.id, { text: m.text, metadata: m.metadata });
    // A reply this version covers is known from the message held from now on.
    if ((this.#replies.get(m.id)?.version ?? 0) <= m.version) this.#replies.delete(m.id);
  }

  /** Keeps `m` as the quote of its replies when one is held and it is newer, and says so. */
  #requote(m: Message) {
    const held = this.#quotes.get(m.id);
    if (held === undefined) return;
    const quote = quoteOf(m);
    if (!isNewerQuote(quote, held)) return;
    this.#quotes.set(m.id, quote);
    notify(this.#listeners["quote.updated"], quote);
  }

  /**
   * @internal The newest quote known of `messageId`, as its replies show it, or undefined
   * when no held reply quotes it.
   */
  quote(messageId: string): MessageParent | undefined {
    return this.#quotes.get(messageId);
  }

  /**
   * Retries a catch-up with backoff, or after the server's advised wait, while its
   * connection lasts, so a quiet conversation recovers once history is reachable again. A
   * permanent error stops it. The wait ends with the connection: it runs in the
   * conversation's queue, where the next connection's catch-up and live messages wait
   * behind it, so the server's advice is capped as the reconnect loop caps it.
   */
  async #retryCatchUp(connection: number, advisedMs: number | null = null) {
    let wait = advisedMs;
    for (let attempt = 0; ; attempt++) {
      const ms = wait === null ? backoffMs(attempt) : Math.min(wait, MAX_BACKOFF_MS);
      if (!(await this.client.waitOnConnection(ms, connection))) return;
      try {
        await this.#catchUpAll(connection);
        return;
      } catch (e) {
        if (!isRetryable(e)) return;
        wait = e instanceof ChatError ? e.retryAfterMs : null;
      }
    }
  }

  /**
   * Emits the lagging pushed messages history now reaches, in seq order, and drops those it
   * already emitted; true once none is left.
   */
  async #emitLagging(connection: number): Promise<boolean> {
    for (const seq of [...this.#lagging.keys()])
      if (this.#position === null || seq <= this.#position) this.#lagging.delete(seq);
    for (
      let next = this.#lagging.get((this.#position ?? Number.NaN) + 1);
      next !== undefined && this.#isCurrent(connection);
      next = this.#lagging.get((this.#position ?? Number.NaN) + 1)
    ) {
      this.#lagging.delete(next.seq);
      this.#emit(next);
      await this.#follow(next.version, connection);
    }
    return this.#lagging.size === 0;
  }

  /**
   * Tries the catch-up again a few times for the lagging pushed messages, outside the
   * conversation's queue: live messages keep flowing meanwhile. Still short after
   * CATCH_UP_TRIES, they wait for the next event or connection, as a hole is never shown.
   */
  #retryLagging(connection: number) {
    if (this.#laggingFor === connection) return;
    this.#laggingFor = connection;
    void (async () => {
      try {
        for (let attempt = 1; attempt <= CATCH_UP_TRIES; attempt++) {
          if (!(await this.client.waitOnConnection(backoffMs(attempt), connection))) return;
          const done = await new Promise<boolean>((resolve) =>
            this.#enqueue(connection, async () => {
              let left = true;
              try {
                await this.#catchUpAll(connection);
                left = !(await this.#emitLagging(connection));
              } finally {
                resolve(!left);
              }
            }),
          );
          if (done) return;
        }
      } finally {
        if (this.#laggingFor === connection) {
          this.#laggingFor = null;
          this.#lagging.clear();
        }
      }
    })();
  }

  #emit(m: Message, batch?: Message[]) {
    this.lastSeq = m.seq;
    this.#emitBelow(m, batch);
  }

  /** Emits `m` as message.new, leaving the position where it is. */
  #emitBelow(m: Message, batch?: Message[]) {
    this.#hold(m);
    notify(this.#listeners["message.new"], m);
    if (batch) batch.push(m);
    else this.#save((store) => store.saveMessages([m]));
  }
}

/** Where a handle's start came from: its read of the conversation, the store or a page. */
type StartSource = "read" | "store" | "page";

/**
 * A handle's start, one lifecycle. `none`: no start yet. `reading`: the conversation is
 * being read for one. In both, `earliest` is the lowest message that reached the handle,
 * live or from its own send: Core may have stored it before it answered the read, so the
 * start goes below it. `at`: delivery continues after `seq`. A start from the `read` may
 * still move below a late push while nothing is shown; a failed read goes back to `none`,
 * and so does a reset history.
 */
type Start =
  | { state: "none"; earliest: Message | null }
  | { state: "reading"; read: Promise<Conversation>; earliest: Message | null }
  | { state: "at"; seq: number; from: StartSource };

/** The events that change a message already emitted. */
type MessageChange = "message.updated" | "message.deleted";
type ReactionEvent = "reaction.added" | "reaction.removed";

const isRetryable = (e: unknown): boolean => e instanceof ChatError && e.retryable;

/**
 * How many times an edit is sent again after its version moved by a change it does not
 * cover; past that, reactions keep moving the message and the refusal stands.
 */
const MAX_EDIT_REREADS = 3;

/** `base` with the edit applied: the text and metadata the edit asks for. */
const applyEdit = (base: EditBase, e: MessageEdit): EditBase => ({
  text: e.text !== undefined ? e.text : base.text,
  metadata: e.metadata ?? base.metadata,
});

/** Whether a message's text and metadata are `c`'s, metadata compared as JSON values. */
const sameContent = (m: Message, c: EditBase): boolean =>
  m.text === c.text && jsonEqual(m.metadata, c.metadata);

/** Deep equality of two JSON values, ignoring key order. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  const ra: Record<string, unknown> = { ...a };
  const rb: Record<string, unknown> = { ...b };
  return ka.every((k) => k in rb && jsonEqual(ra[k], rb[k]));
}

const toTarget = (m: MessageRef): WriteTarget =>
  typeof m === "string" ? { messageId: m } : { clientMessageId: m.clientMessageId };

type QueuedReaction = Extract<QueuedWrite, { kind: "reaction" }>;
type QueuedDelete = Extract<QueuedWrite, { kind: "delete" }>;
type QueuedEdit = Extract<QueuedWrite, { kind: "edit" }>;

const toPendingReaction = (
  w: QueuedReaction,
  status: PendingReaction["status"],
): PendingReaction => ({
  writeId: w.id,
  conversationId: w.conversationId,
  message:
    "messageId" in w.target ? w.target.messageId : { clientMessageId: w.target.clientMessageId },
  kind: w.reaction,
  added: w.added,
  status,
  createdAt: uuidv7Time(w.id),
});

const toPendingDelete = (w: QueuedDelete, status: PendingDelete["status"]): PendingDelete => ({
  writeId: w.id,
  conversationId: w.conversationId,
  message:
    "messageId" in w.target ? w.target.messageId : { clientMessageId: w.target.clientMessageId },
  status,
  createdAt: uuidv7Time(w.id),
});

const toPendingEdit = (w: QueuedEdit, status: PendingEdit["status"]): PendingEdit => ({
  writeId: w.id,
  conversationId: w.conversationId,
  message:
    "messageId" in w.target ? w.target.messageId : { clientMessageId: w.target.clientMessageId },
  edit: w.edit,
  status,
  createdAt: uuidv7Time(w.id),
});

/** The two highest receipts of one kind and whose they are, highest first. */
type TopTwo = [{ userId: string; seq: number } | null, { userId: string; seq: number } | null];

function highestReceipts(receipts: ReadonlyMap<string, { read: number; delivered: number }>) {
  const top = (kind: "read" | "delivered"): TopTwo => {
    const two: TopTwo = [null, null];
    for (const [userId, told] of receipts) {
      const seq = told[kind];
      if (two[0] === null || seq > two[0].seq) {
        two[1] = two[0];
        two[0] = { userId, seq };
      } else if (two[1] === null || seq > two[1].seq) two[1] = { userId, seq };
    }
    return two;
  };
  return { read: top("read"), delivered: top("delivered") };
}

/** The highest receipt of a member other than `senderId`, or 0. */
function othersHighest([first, second]: TopTwo, senderId: string | null): number {
  if (first === null) return 0;
  if (first.userId !== senderId) return first.seq;
  return second?.seq ?? 0;
}

/** The error for a token function that turned to another user's tokens. */
function userChanged(was: string, now: string): ChatError {
  return new ChatError(
    `The token function returned a token for user ${now}, but this client is ${was}'s. Call signOut() and create a new client for the new user.`,
    "user_changed",
    0,
  );
}

/**
 * The `sub` of a user token, or null when it is no JWT with one. Read for the user it
 * names only, never trusted: the server checks the token.
 */
function tokenSubject(token: unknown): string | null {
  // A token function typed loosely may resolve to no string at all: no user then.
  if (typeof token !== "string") return null;
  const payload = token.split(".")[1];
  if (payload === undefined || typeof atob !== "function") return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const claims: unknown = JSON.parse(
      atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=")),
    );
    const sub =
      typeof claims === "object" && claims !== null ? (claims as { sub?: unknown }).sub : null;
    return typeof sub === "string" && sub !== "" ? sub : null;
  } catch {
    return null;
  }
}

export { activityMicros } from "./activity.js";
export { type AttachmentViewer, attachmentViewer } from "./attachment-viewer.js";
export type {
  Composer,
  ComposerAttachment,
  ComposerEditing,
  ComposerSnapshot,
  Draft,
} from "./composer.js";
export type {
  ConversationSnapshot,
  ConversationState,
  ConversationStatus,
  JumpTarget,
  MessageItem,
  OlderStatus,
} from "./conversation-state.js";
export { ChatError, type ChatErrorDetails, SecretKeyInClientError } from "./errors.js";
export type { UploadProgress } from "./http.js";
export type { Inbox, InboxEntry, InboxSnapshot, InboxStatus } from "./inbox.js";
export { firstLink, type LinkPreviewLookup, type LinkPreviews } from "./link-previews.js";
export {
  type GroupOptions,
  type GroupPosition,
  groupMessages,
  groupPosition,
  type MessageGroup,
  newMessagesFrom,
  readMarkers,
} from "./message-list.js";
export type { Presence, PresenceSettings, UserPresence } from "./presence.js";
export type { ReadableState } from "./state.js";
export {
  type ChatStore,
  type InboxChange,
  MemoryStore,
  type StoredInbox,
  type SyncPosition,
} from "./store.js";
export type { Transport } from "./transport.js";
export type {
  AgentState,
  AgentStatus,
  Attachment,
  AttachmentInput,
  AttachmentOpener,
  AttachmentView,
  Conversation,
  ConversationPage,
  Device,
  ExternalAttachmentInput,
  LinkPreview,
  LinkPreviewImage,
  LocalAttachmentInput,
  ManagedAttachmentInput,
  MediaFileState,
  MediaServiceAttachmentInput,
  MediaServiceName,
  Member,
  MemberPage,
  Message,
  MessageContent,
  MessageDelta,
  MessagePage,
  MessageParent,
  MessageStream,
  MessageVersion,
  MessageWindow,
  OpenedAttachment,
  PushLevel,
  PushPlatform,
  PushSettings,
  PushSettingsUpdate,
  QuotedMessage,
  Reaction,
  ReactionChange,
  Report,
  ReportInput,
  UnavailableParent,
  ViewPolicy,
} from "./types.js";
export { isStreaming, quoteOf, replyIdOf } from "./types.js";
export type { UnreadCounts, UnreadSnapshot, UnreadTotals } from "./unread.js";
export type { ManagedFile, UploadInput } from "./upload.js";
export {
  type AttachmentViewState,
  type ConversationPreview,
  type ConversationView,
  type ConversationViewOptions,
  type MessageView,
  type MessageViewOptions,
  toConversationView,
  toMessageView,
  type ViewUser,
} from "./views.js";
export type { QueuedWrite, WriteError, WriteState, WriteTarget } from "./write-queue.js";

/**
 * A saved send with its kept copies where the keeper finds them now (FileKeeper.locate);
 * any other write as it is. A copy the keeper can't place keeps its saved URI.
 */
function located(w: QueuedWrite, keeper: FileKeeper | null): QueuedWrite {
  const locate = keeper?.locate;
  if (locate === undefined || w.kind !== "send" || w.kept === undefined) return w;
  const at = new Map<string, string>();
  for (const uri of w.kept) {
    try {
      at.set(uri, locate.call(keeper, uri));
    } catch {
      at.set(uri, uri);
    }
  }
  return {
    ...w,
    kept: w.kept.map((uri) => at.get(uri) ?? uri),
    attachments: w.attachments.map((a) =>
      isLocal(a) ? { ...a, file: { uri: at.get(a.file.uri) ?? a.file.uri } } : a,
    ),
  };
}

/**
 * The store's write queue, read and written only once the store is known to hold this
 * user's data (`userId`): a queue another user left is never loaded or sent.
 */
function ownedWrites(
  store: ChatStore,
  owned: () => Promise<boolean>,
  started: (write: Promise<unknown>) => void,
): Pick<ChatStore, "writes" | "saveWrite" | "deleteWrite"> {
  /** Runs `write` if the store is this user's; `started` sees it, owner check included. */
  const write = (run: () => Promise<void>) => {
    const p = (async () => {
      if (await owned()) await run();
    })();
    started(p);
    return p;
  };
  return {
    writes: async () => {
      if (!(await owned())) return [];
      const saved = await store.writes();
      // A newer client took the store over during the read: what it answered may be its
      // user's, as for a handle's stored().
      return (await owned()) ? saved : [];
    },
    saveWrite: (w) => write(() => store.saveWrite(w)),
    deleteWrite: (id) => write(() => store.deleteWrite(id)),
  };
}
