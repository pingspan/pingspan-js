// Verifies the signed requests PingSpan sends to your server (Standard Webhooks)
// and answers the pre-send moderation hook. Uses Web Crypto only, so it runs wherever
// fetch's Request and Response do.
import { ChatError } from "./errors.js";
import type { components } from "./gen/openapi.js";
import { toPushLogEntry } from "./server-types.js";
import {
  type Attachment,
  type Conversation,
  type Message,
  type PushLogEntry,
  type PushPlatform,
  type ReactionChange,
  type Report,
  toAttachment,
  toConversation,
  toMessage,
  toReactionChange,
  toReport,
} from "./types.js";

type S = components["schemas"];

/** How far a request's timestamp may be from your clock, either way. */
const TOLERANCE_SECONDS = 300;
/**
 * The most signatures a request is checked against. PingSpan signs with one secret, two
 * while one is rotated; more is not a request from PingSpan.
 */
const MAX_SIGNATURES = 5;
const SECRET_PREFIX = "whsec_";

/** A request whose signature, timestamp or body does not hold up. Answer it with 401. */
export class WebhookVerificationError extends ChatError {
  constructor(message: string) {
    super(message, "webhook_verification_failed", 0);
    this.name = "WebhookVerificationError";
  }
}

/**
 * Request headers in any common shape: fetch Headers (from any realm or polyfill: anything
 * with a `get` method), or a plain object such as Node's IncomingHttpHeaders, whose names
 * may have any case.
 */
export type WebhookHeaders =
  | Headers
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export interface VerifyOptions {
  /** The current Unix time in seconds; defaults to the system clock. */
  now?: number;
}

/**
 * The largest request body the hook handler reads. A pre-send hook request carries the
 * draft and up to 20 context messages, each with up to 4,000 characters of text and 10
 * attachments of two 2,048-character URLs and a 1,024-character key: about 3 MiB at most,
 * before metadata.
 */
const MAX_BODY_BYTES = 8_388_608;

/**
 * Checks a signed request from PingSpan with your hook's `whsec_` secret. Pass the raw
 * body exactly as received, best as bytes: the signature covers the bytes, and a string
 * is UTF-8 encoded first, so a body decoded with a lossy reader no longer verifies.
 * Resolves with the parsed body; rejects with WebhookVerificationError.
 */
export async function verifyWebhook(
  secret: string,
  body: string | Uint8Array,
  headers: WebhookHeaders,
  opts: VerifyOptions = {},
): Promise<unknown> {
  const signed = signedHeaders(headers, opts);
  const candidates = signed.signatures.split(" ").filter((c) => c !== "");
  // Each candidate costs only a compare, but a header of thousands is no request of ours.
  if (candidates.length > MAX_SIGNATURES)
    throw new WebhookVerificationError(
      `The webhook-signature header has ${candidates.length} signatures; PingSpan sends at most ${MAX_SIGNATURES}.`,
    );
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = new TextEncoder().encode(`${signed.id}.${signed.timestamp}.`);
  const content = new Uint8Array(prefix.length + bytes.length);
  content.set(prefix);
  content.set(bytes, prefix.length);
  // One HMAC over the body, however many candidates: the body may be megabytes.
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, content));
  let matched = false;
  for (const candidate of candidates) {
    const [version, signature] = candidate.split(",", 2);
    if (version !== "v1" || !signature) continue;
    const mac = base64Bytes(signature);
    // Every candidate is compared, so the time says nothing of which one matched.
    if (mac && constantTimeEqual(mac, expected)) matched = true;
  }
  if (matched) return parse(bytes);
  throw new WebhookVerificationError("No webhook signature matches this secret.");
}

/** Whether a and b hold the same bytes, in a time that depends only on their lengths. */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** The signature headers, checked for presence and a timestamp within the tolerance. */
function signedHeaders(headers: WebhookHeaders, opts: VerifyOptions) {
  const id = header(headers, "webhook-id");
  const timestamp = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (!id || !timestamp || !signatures)
    throw new WebhookVerificationError(
      "Missing webhook-id, webhook-timestamp or webhook-signature.",
    );

  const sentAt = Number(timestamp);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(sentAt) || Math.abs(now - sentAt) > TOLERANCE_SECONDS)
    throw new WebhookVerificationError("The webhook timestamp is outside the 5 minute tolerance.");
  return { id, timestamp, signatures };
}

/** A message was stored. `message.moderationSkipped` means the pre-send hook gave no decision. */
export interface MessageCreatedEvent {
  id: string;
  type: "message.created";
  createdAt: string;
  data: { message: Message };
}

/**
 * A message was edited, or its attachments' labels changed (`editedAt` stays then).
 * `message` is the message after the change, with its new version.
 */
export interface MessageUpdatedEvent {
  id: string;
  type: "message.updated";
  createdAt: string;
  data: { message: Message };
}

/**
 * A message was deleted for everyone. `message` is the tombstone; `deletedBy` is the user
 * who deleted it, or null when your server did.
 */
export interface MessageDeletedEvent {
  id: string;
  type: "message.deleted";
  createdAt: string;
  data: { message: Message; deletedBy: string | null };
}

/** A member reacted to a message. `message` is the message after it. */
export interface ReactionAddedEvent {
  id: string;
  type: "reaction.added";
  createdAt: string;
  data: ReactionChange;
}

/** A member removed a reaction to a message. `message` is the message after it. */
export interface ReactionRemovedEvent {
  id: string;
  type: "reaction.removed";
  createdAt: string;
  data: ReactionChange;
}

/** A conversation was created. */
export interface ConversationCreatedEvent {
  id: string;
  type: "conversation.created";
  createdAt: string;
  data: { conversation: Conversation };
}

/**
 * A conversation's state, expiry or metadata changed: the tenant updated it, or a block
 * froze it. `changes` names the fields that changed.
 */
export interface ConversationUpdatedEvent {
  id: string;
  type: "conversation.updated";
  createdAt: string;
  data: {
    conversation: Conversation;
    changes: S["ConversationUpdatedEvent"]["data"]["changes"];
  };
}

/** A conversation froze because its expiresAt passed. */
export interface ConversationExpiredEvent {
  id: string;
  type: "conversation.expired";
  createdAt: string;
  data: { conversation: Conversation };
}

/** A conversation was deleted for every member. `conversation` is the tombstone. */
export interface ConversationDeletedEvent {
  id: string;
  type: "conversation.deleted";
  createdAt: string;
  data: { conversation: Conversation };
}

/**
 * A member declined a message request. The sender is not told; delete the
 * conversation, block, or refund as your app's rules say. `userId` is who declined.
 */
export interface ConversationRequestDeclinedEvent {
  id: string;
  type: "conversation.request_declined";
  createdAt: string;
  data: { conversation: Conversation; userId: string };
}

/** A member reported another member of a conversation. */
export interface ReportCreatedEvent {
  id: string;
  type: "report.created";
  createdAt: string;
  data: { report: Report };
}

/**
 * A user's erasure is done: what they wrote is gone and `userId`, the id they had, is
 * free, so it may name a new user by now.
 */
export interface UserDeletedEvent {
  id: string;
  type: "user.deleted";
  createdAt: string;
  data: { userId: string };
}

/**
 * A push will not arrive on a device: dropped after its retries or when a retry came too
 * late, rejected, or sent to a token the provider no longer knows. `push` is its push log entry.
 */
export interface PushFailedEvent {
  id: string;
  type: "push.failed";
  createdAt: string;
  data: { push: PushLogEntry };
}

/**
 * A push provider refused its own credential or settings, so its pushes fail until you fix
 * them. Sent once; a later refusal sends it again after the provider took a push, and a
 * refusal of settings you changed since counts as new. A refusal of settings you had
 * already replaced sends nothing.
 */
export interface PushProviderFailingEvent {
  id: string;
  type: "push_provider.failing";
  createdAt: string;
  data: { provider: string; platform: PushPlatform; reason: string; failingSince: string };
}

/**
 * The environment's own bucket refused PingSpan for a reason only you can fix, so new
 * files fail with `storage_failing` until you do. Sent once; the next call the bucket
 * accepts makes it active again, and a later refusal sends it again.
 */
export interface StorageFailingEvent {
  id: string;
  type: "storage.failing";
  createdAt: string;
  data: {
    store: S["StorageStore"];
    bucket: string;
    reason: S["StorageFailingReason"];
    failingSince: string;
  };
}

/**
 * PingSpan stopped naming a message's files in your own storage: the message was deleted,
 * aged out of the plan's history, or its conversation was purged, including by a user's
 * erasure. Delete them there once you no longer need them; keep a media service file a
 * report still holds until `heldUntil`. Managed files are PingSpan's and are not listed.
 */
export interface AttachmentReleasedEvent {
  id: string;
  type: "attachment.released";
  createdAt: string;
  data: {
    conversationId: string;
    messageId: string;
    attachments: {
      id: string;
      storage: S["AttachmentReleasedEvent"]["data"]["attachments"][number]["storage"];
      key: string | null;
      heldUntil: string | null;
    }[];
  };
}

/**
 * The time to keep a deleted message's Cloudflare Images or Stream files changed after its
 * `attachment.released`, while the environment keeps a deleted message's files
 * (`deletedMessageFilesDays`): a report holds them until the later `heldUntil`, or they
 * went sooner and `heldUntil` is null, so you can delete them now.
 */
export interface AttachmentHeldEvent {
  id: string;
  type: "attachment.held";
  createdAt: string;
  data: {
    conversationId: string;
    messageId: string;
    attachments: {
      storage: S["AttachmentHeldEvent"]["data"]["attachments"][number]["storage"];
      key: string;
      heldUntil: string | null;
    }[];
  };
}

/**
 * A member opened a new window on a file with a view policy: their first open
 * or a later one. A retry while their links are valid sends nothing.
 */
export interface AttachmentOpenedEvent {
  id: string;
  type: "attachment.opened";
  createdAt: string;
  data: {
    conversationId: string;
    messageId: string;
    attachmentId: string;
    userId: string;
    /** How many windows the member has opened, this one included. */
    opens: number;
    openedAt: string;
    windowEndsAt: string;
  };
}

/**
 * A file with a view policy can no longer be opened: it `expired`, every member
 * but the sender used their opens (`opens_used`), or its message was `deleted`. New
 * reasons may be added.
 */
export interface AttachmentClosedEvent {
  id: string;
  type: "attachment.closed";
  createdAt: string;
  data: {
    conversationId: string;
    messageId: string;
    attachmentId: string;
    reason: S["AttachmentClosedEvent"]["data"]["reason"];
    closedAt: string;
  };
}

/**
 * A member stopped an agent's streamed reply, or your server did, or the agent was taken out
 * of the conversation: stop the model that writes it. `message` is the reply as
 * stored, with the text it held; `stoppedBy` is the member who stopped it, or null.
 */
export interface MessageStreamStoppedEvent {
  id: string;
  type: "message.stream_stopped";
  createdAt: string;
  data: { replyId: string; message: Message; stoppedBy: string | null };
}

/**
 * An event delivered to your webhook endpoint. `id` is the same on every attempt of one
 * event, so use it to drop duplicates.
 */
export type WebhookEvent =
  | MessageCreatedEvent
  | MessageUpdatedEvent
  | MessageDeletedEvent
  | ReactionAddedEvent
  | ReactionRemovedEvent
  | ConversationCreatedEvent
  | ConversationUpdatedEvent
  | ConversationExpiredEvent
  | ConversationDeletedEvent
  | ConversationRequestDeclinedEvent
  | ReportCreatedEvent
  | UserDeletedEvent
  | PushFailedEvent
  | PushProviderFailingEvent
  | StorageFailingEvent
  | AttachmentReleasedEvent
  | AttachmentHeldEvent
  | AttachmentOpenedEvent
  | AttachmentClosedEvent
  | MessageStreamStoppedEvent;

/**
 * Verifies an event delivered to your webhook endpoint, as `verifyWebhook` does, and
 * returns it typed. Resolves with null for an event type this SDK version does not know:
 * answer it 2xx too, or it is retried. Rejects for a known type without that type's
 * fields, which PingSpan never sends: answer it with an error status, so the
 * delivery is retried rather than acknowledged.
 */
export async function verifyWebhookEvent(
  secret: string,
  body: string | Uint8Array,
  headers: WebhookHeaders,
  opts: VerifyOptions = {},
): Promise<WebhookEvent | null> {
  return toWebhookEvent(await verifyWebhook(secret, body, headers, opts));
}

/**
 * Types an event body that another Standard Webhooks verifier already checked, such as a
 * framework's webhook module. Returns null for an event type this SDK version does not know:
 * answer it 2xx too. The signed body's shape is the contract, and the type picks the shape: a
 * known type without that type's fields, which PingSpan never sends, can throw. Answer that
 * with an error status, so the delivery is retried rather than acknowledged.
 */
export function toWebhookEvent(p: unknown): WebhookEvent | null {
  for (const type of ["message.created", "message.updated"] as const)
    if (isEvent<S["MessageCreatedEvent"] | S["MessageUpdatedEvent"]>(p, type))
      return {
        id: p.id,
        type,
        createdAt: p.created_at,
        data: { message: toMessage(p.data.message) },
      };
  for (const type of ["reaction.added", "reaction.removed"] as const)
    if (isEvent<S["ReactionAddedEvent"] | S["ReactionRemovedEvent"]>(p, type))
      return { id: p.id, type, createdAt: p.created_at, data: toReactionChange(p.data) };
  if (isEvent<S["MessageDeletedEvent"]>(p, "message.deleted"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { message: toMessage(p.data.message), deletedBy: p.data.deleted_by },
    };
  if (isEvent<S["MessageStreamStoppedEvent"]>(p, "message.stream_stopped"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        replyId: p.data.reply_id,
        message: toMessage(p.data.message),
        stoppedBy: p.data.stopped_by,
      },
    };
  if (isEvent<S["ReportCreatedEvent"]>(p, "report.created"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { report: toReport(p.data.report) },
    };
  if (isEvent<S["UserDeletedEvent"]>(p, "user.deleted"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { userId: p.data.user_id },
    };
  if (isEvent<S["ConversationCreatedEvent"]>(p, "conversation.created"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { conversation: toConversation(p.data.conversation) },
    };
  if (isEvent<S["ConversationUpdatedEvent"]>(p, "conversation.updated"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { conversation: toConversation(p.data.conversation), changes: p.data.changes },
    };
  if (isEvent<S["ConversationRequestDeclinedEvent"]>(p, "conversation.request_declined"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { conversation: toConversation(p.data.conversation), userId: p.data.user_id },
    };
  if (isEvent<S["PushFailedEvent"]>(p, "push.failed"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: { push: toPushLogEntry(p.data.push) },
    };
  if (isEvent<S["PushProviderFailingEvent"]>(p, "push_provider.failing"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        provider: p.data.provider,
        platform: p.data.platform,
        reason: p.data.reason,
        failingSince: p.data.failing_since,
      },
    };
  if (isEvent<S["StorageFailingEvent"]>(p, "storage.failing"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        store: p.data.store,
        bucket: p.data.bucket,
        reason: p.data.reason,
        failingSince: p.data.failing_since,
      },
    };
  if (isEvent<S["AttachmentReleasedEvent"]>(p, "attachment.released"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        conversationId: p.data.conversation_id,
        messageId: p.data.message_id,
        attachments: p.data.attachments.map((a) => ({
          id: a.id,
          storage: a.storage,
          key: a.key,
          heldUntil: a.held_until,
        })),
      },
    };
  if (isEvent<S["AttachmentHeldEvent"]>(p, "attachment.held"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        conversationId: p.data.conversation_id,
        messageId: p.data.message_id,
        attachments: p.data.attachments.map((a) => ({
          storage: a.storage,
          key: a.key,
          heldUntil: a.held_until,
        })),
      },
    };
  if (isEvent<S["AttachmentOpenedEvent"]>(p, "attachment.opened"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        conversationId: p.data.conversation_id,
        messageId: p.data.message_id,
        attachmentId: p.data.attachment_id,
        userId: p.data.user_id,
        opens: p.data.opens,
        openedAt: p.data.opened_at,
        windowEndsAt: p.data.window_ends_at,
      },
    };
  if (isEvent<S["AttachmentClosedEvent"]>(p, "attachment.closed"))
    return {
      id: p.id,
      type: p.type,
      createdAt: p.created_at,
      data: {
        conversationId: p.data.conversation_id,
        messageId: p.data.message_id,
        attachmentId: p.data.attachment_id,
        reason: p.data.reason,
        closedAt: p.data.closed_at,
      },
    };
  for (const type of ["conversation.expired", "conversation.deleted"] as const)
    if (isEvent<S["ConversationExpiredEvent"] | S["ConversationDeletedEvent"]>(p, type))
      return {
        id: p.id,
        type,
        createdAt: p.created_at,
        data: { conversation: toConversation(p.data.conversation) },
      };
  // A type this SDK knows, without its data: not an unknown event to acknowledge as null.
  if (
    typeof p === "object" &&
    p !== null &&
    "type" in p &&
    typeof p.type === "string" &&
    Object.hasOwn(knownEventTypes, p.type)
  )
    throw new TypeError(`A ${p.type} event without its data.`);
  return null;
}

/**
 * Every event type toWebhookEvent types. Keyed by the spec's WebhookEventType, so a type the
 * spec adds fails the type check until this SDK types it too, and `satisfies` keeps it in
 * step with WebhookEvent.
 */
const knownEventTypes = {
  "message.created": true,
  "message.updated": true,
  "message.deleted": true,
  "reaction.added": true,
  "reaction.removed": true,
  "conversation.created": true,
  "conversation.updated": true,
  "conversation.expired": true,
  "conversation.deleted": true,
  "conversation.request_declined": true,
  "report.created": true,
  "user.deleted": true,
  "push.failed": true,
  "push_provider.failing": true,
  "storage.failing": true,
  "attachment.released": true,
  "attachment.held": true,
  "attachment.opened": true,
  "attachment.closed": true,
  "message.stream_stopped": true,
} as const satisfies Record<S["WebhookEventType"], true> & Record<WebhookEvent["type"], true>;

function isEvent<E extends { type: string }>(p: unknown, type: E["type"]): p is E {
  return (
    typeof p === "object" &&
    p !== null &&
    "type" in p &&
    p.type === type &&
    "data" in p &&
    typeof p.data === "object" &&
    p.data !== null
  );
}

/** The message a sender is about to send, as your pre-send hook receives it. */
export interface BeforeSendEvent {
  timestamp: string;
  conversationId: string;
  senderId: string;
  message: {
    /** The id of the message an edit changes; null for a new message. */
    id: string | null;
    clientMessageId: string;
    type: S["BeforeSendEvent"]["data"]["message"]["type"];
    /** The message's `customType`, or null. A rewrite keeps it. */
    customType: string | null;
    /** null when the message has attachments only, or is a custom message with only metadata. */
    text: string | null;
    attachments: Attachment[];
    /** The id of the message this one replies to, or null. */
    parentMessageId: string | null;
    metadata: Record<string, unknown>;
  };
  /** The conversation's latest stored messages, oldest first. */
  context: Message[];
  /**
   * Set while the conversation is a message request another member has not accepted,
   * so your hook can apply its own rules to what a request carries, such as
   * no attachments: the request's message limit (null for none) and how many messages
   * the conversation holds before this one. Null otherwise, and for an edit.
   */
  request: { messageLimit: number | null; messagesSent: number } | null;
}

/**
 * What your hook decides. `allow` stores and delivers; `reject` stores nothing and fails
 * the send with `rejected_by_moderation` and your reason; `rewrite` stores your text
 * instead; `shadow` stores it and shows it to its sender only. `allow`, `rewrite` and
 * `shadow` can label attachments with `attachment_labels`, keyed by attachment id, for your
 * apps to blur or hide them.
 */
export type BeforeSendDecision = S["BeforeSendDecision"];

/**
 * A fetch handler for your pre-send hook: it verifies the request, calls `decide` with
 * the draft and answers its decision. Answer within the hook's timeout_ms; a late or
 * failed answer applies the hook's fail mode. A reject's reason is cut to the 256 code
 * points PingSpan reads, and an empty one is left out.
 */
export function beforeSendHandler(
  secret: string,
  decide: (event: BeforeSendEvent) => BeforeSendDecision | Promise<BeforeSendDecision>,
): (request: Request) => Promise<Response> {
  return hookHandler(secret, toBeforeSendEvent, async (event) =>
    readableDecision(await decide(event)),
  );
}

/**
 * A fetch handler for your pre-delete hook: it verifies the request, calls `decide` with
 * what is about to be deleted and answers its decision. Answer within the hook's
 * timeout_ms; a late or failed answer applies the hook's fail mode. A reject's reason is
 * cut to the 256 code points PingSpan reads, and an empty one is left out.
 */
export function beforeDeleteHandler(
  secret: string,
  decide: (event: BeforeDeleteEvent) => BeforeDeleteDecision | Promise<BeforeDeleteDecision>,
): (request: Request) => Promise<Response> {
  return hookHandler(secret, toBeforeDeleteEvent, async (event) =>
    readableDecision(await decide(event)),
  );
}

/**
 * A reject PingSpan can read. A reason over 256 code points does not match the hook's
 * decision schema, nor does an empty one a delete's, so the hook's fail mode would apply,
 * and an open one would let the refused message or delete through.
 */
function readableDecision<D extends BeforeSendDecision | BeforeDeleteDecision>(decision: D): D {
  if (decision.action !== "reject") return decision;
  const reason =
    typeof decision.reason === "string" ? Array.from(decision.reason).slice(0, 256).join("") : "";
  return reason ? { ...decision, reason } : { ...decision, reason: undefined };
}

function hookHandler<E, D>(
  secret: string,
  toEvent: (payload: unknown) => E | null,
  decide: (event: E) => D | Promise<D>,
): (request: Request) => Promise<Response> {
  secretBytes(secret); // fail at setup, not on the first request
  return async (request) => {
    let payload: unknown;
    try {
      // The headers are checked before the body is read, and the body is read as bytes
      // up to a limit.
      signedHeaders(request.headers, {});
      const body = await readBody(request);
      if (!body) return new Response(null, { status: 413 });
      payload = await verifyWebhook(secret, body, request.headers);
    } catch (e) {
      if (e instanceof WebhookVerificationError) return new Response(null, { status: 401 });
      throw e;
    }
    // A signed body of the hook's type without its fields, which PingSpan never sends, is
    // 400 like any other body that is not this hook's request.
    let event: E | null;
    try {
      event = toEvent(payload);
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!event) return new Response(null, { status: 400 });
    return Response.json(await decide(event));
  };
}

/**
 * Types a pre-send hook request body that another Standard Webhooks verifier already checked.
 * Returns null for a body that is not a `message.before_send` request; one without the
 * request's fields can throw.
 */
export function toBeforeSendEvent(payload: unknown): BeforeSendEvent | null {
  if (!isEvent<S["BeforeSendEvent"]>(payload, "message.before_send")) return null;
  const { data } = payload;
  return {
    timestamp: payload.timestamp,
    conversationId: data.conversation_id,
    senderId: data.sender_id,
    message: {
      id: data.message.id,
      clientMessageId: data.message.client_message_id,
      type: data.message.type,
      // A hook body from a server before custom types has no `custom_type`.
      customType: data.message.custom_type ?? null,
      text: data.message.text,
      attachments: data.message.attachments.map(toAttachment),
      parentMessageId: data.message.parent_message_id,
      metadata: data.message.metadata,
    },
    context: data.context.map(toMessage),
    // A hook body from a server before message requests has no `request`.
    request: data.request
      ? { messageLimit: data.request.message_limit, messagesSent: data.request.messages_sent }
      : null,
  };
}

/**
 * Who asked for a delete, as your pre-delete hook receives it. PingSpan may add
 * actor types: one this SDK version does not know is `unknown`, with the type it
 * was sent as, so treat it as you would a delete you can't place, never as `system`.
 */
export type DeleteActor =
  | { type: "user"; userId: string }
  | { type: "server"; via: "secret_key" | "dashboard" | "cli" | "agent" | (string & {}) }
  | { type: "system" }
  | { type: "unknown"; sentAs: string };

/** What a delete removes: one message, a conversation, a user, or a view-once release. */
export type DeleteKind = S["DeleteKind"];

/** What is about to be deleted, as your pre-delete hook receives it. */
export interface BeforeDeleteEvent {
  timestamp: string;
  /** PingSpan may add kinds: keep a branch for one this SDK version does not know. */
  kind: DeleteKind | (string & {});
  actor: DeleteActor;
  /** The conversation of a message, conversation or view_once delete; null for a user. */
  conversationId: string | null;
  /** The message as it is now, for a message delete or a view_once release. */
  message: Message | null;
  /** The user deleteUser erases, for a user delete. */
  userId: string | null;
  /** The closed files a view_once release is about to remove. */
  attachmentIds: string[] | null;
}

/**
 * What your pre-delete hook decides. `allow` lets the delete go ahead; `reject` removes
 * nothing and fails the delete with `delete_rejected`, whose message is your reason.
 */
export type BeforeDeleteDecision = S["BeforeDeleteDecision"];

/**
 * Types a pre-delete hook request body that another Standard Webhooks verifier already
 * checked. Returns null for a body that is not a `message.before_delete` request; one
 * without the request's fields can throw.
 */
export function toBeforeDeleteEvent(payload: unknown): BeforeDeleteEvent | null {
  if (!isEvent<S["BeforeDeleteEvent"]>(payload, "message.before_delete")) return null;
  const { data } = payload;
  return {
    timestamp: payload.timestamp,
    kind: data.kind,
    actor: toDeleteActor(data.actor),
    conversationId: data.conversation_id,
    message: data.message ? toMessage(data.message) : null,
    userId: data.user_id,
    attachmentIds: data.attachment_ids,
  };
}

function toDeleteActor(a: S["DeleteActor"]): DeleteActor {
  if (a.type === "user" && a.user_id) return { type: "user", userId: a.user_id };
  if (a.type === "server") return { type: "server", via: a.via ?? "secret_key" };
  if (a.type === "system") return { type: "system" };
  return { type: "unknown", sentAs: String(a.type) };
}

/**
 * A header's value, by its lowercase name. Any object with a `get` method is read as fetch
 * Headers, also one from another realm or polyfill; a plain object is searched without
 * regard to case, as an API gateway event keeps the sender's capitals.
 */
function header(headers: WebhookHeaders, name: string): string | undefined {
  if (isFetchHeaders(headers)) return headers.get(name) ?? undefined;
  const key = Object.hasOwn(headers, name)
    ? name
    : Object.keys(headers).find((k) => k.toLowerCase() === name);
  const value = key === undefined ? undefined : headers[key];
  return Array.isArray(value) ? value[0] : value;
}

function isFetchHeaders(headers: WebhookHeaders): headers is { get(name: string): string | null } {
  return typeof headers.get === "function";
}

/**
 * Checks a hook or webhook secret's format, `whsec_` followed by base64, so a mistyped one stops
 * an app at startup rather than failing every request. Throws an Error that does not repeat it.
 */
export function assertWebhookSecret(secret: string): void {
  secretBytes(secret);
}

function secretBytes(secret: string): Uint8Array<ArrayBuffer> {
  const bytes = secret.startsWith(SECRET_PREFIX)
    ? base64Bytes(secret.slice(SECRET_PREFIX.length))
    : null;
  if (!bytes || bytes.length === 0)
    throw new Error("A webhook secret starts with whsec_ followed by base64.");
  return bytes;
}

function base64Bytes(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The request body, or null when it is over MAX_BODY_BYTES. */
async function readBody(request: Request): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

// Decoded only after the signature holds, and strictly: bytes that are not UTF-8, or a
// byte order mark, are refused rather than repaired.
function parse(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    throw new WebhookVerificationError("The webhook body is not UTF-8 JSON.");
  }
}
