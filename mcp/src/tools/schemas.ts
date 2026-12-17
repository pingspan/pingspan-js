// Schemas and mappers shared by the data tools. Inputs take their constraints
// from openapi/openapi.yaml through specValue, so an agent gets a precise error before any
// request; the API validates again. Outputs put every free-text field under
// untrusted_content.
import type {
  Attachment,
  Conversation,
  LinkPreview,
  Message,
  MessageVersion,
  User,
} from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber, specPattern } from "../openapi.js";

// The server instructions explain untrusted_content; descriptions only point at it, since
// some clients drop the instructions.
export const UNTRUSTED = "Free text is under untrusted_content.";

export const userId = z
  .string()
  .min(specNumber("UserId", "minLength"))
  .max(specNumber("UserId", "maxLength"))
  .regex(specPattern("UserId"))
  .describe("Your own user id, such as alice or usr-42.");
export const conversationId = z
  .string()
  .regex(/^cnv_[0-9A-Za-z]{26}$/)
  .describe("Conversation id, cnv_ plus 26 characters.");
const metadata = z.record(z.string(), z.unknown());

/** A value's size as compact JSON in UTF-8, as the API measures `x-max-bytes`. */
const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

/** A JSON object of at most `max` bytes as compact JSON, as the spec's x-max-bytes says. */
export const jsonObjectIn = (max: number) =>
  metadata.refine((m) => jsonBytes(m) <= max, {
    message: `must be at most ${max} bytes as JSON`,
  });

/** Metadata an agent sends: at most the spec's x-max-bytes as compact JSON. */
export const metadataIn = jsonObjectIn(specNumber("Metadata", "x-max-bytes"));

/**
 * A string of at most `max` characters, counted as the API counts them: Unicode code
 * points, not the UTF-16 units of `String.length`.
 */
export const text = (max: number, min = 1) =>
  z
    .string()
    .min(min)
    .refine((s) => [...s].length <= max, { message: `must be at most ${max} characters` });

const MAX_CLIENT_MESSAGE_ID = specNumber("SendMessageRequest", "client_message_id", "maxLength");
export const clientMessageId = text(MAX_CLIENT_MESSAGE_ID).describe(
  `Your idempotency key, 1 to ${MAX_CLIENT_MESSAGE_ID} characters (a UUID is 36): new for each message, the same on a retry.`,
);

/**
 * An Idempotency-Key for a write that is not idempotent on its own. Left out, the SDK
 * makes a new key per call, which covers its own retries but not an agent's.
 */
export const idempotencyKey = z
  .string()
  .min(specNumber("IdempotencyKey", "minLength"))
  .max(specNumber("IdempotencyKey", "maxLength"))
  .regex(specPattern("IdempotencyKey"))
  .optional()
  .describe("A new UUID per operation, the same on a retry; kept 24 hours.");

export const userOut = z.object({
  id: z.string(),
  flags: z.object({ shadow_banned: z.boolean(), deactivated: z.boolean() }),
  created_at: z.string(),
  updated_at: z.string(),
  last_active_at: z
    .string()
    .nullable()
    .describe("When the user's client last opened or closed a socket; null if it never connected."),
  untrusted_content: z.object({
    name: z.string().nullable(),
    image_url: z.string().nullable(),
    metadata,
  }),
});
export const conversationOut = z.object({
  id: z.string(),
  // A string, not an enum, for the same reason as frozen_reason.
  type: z
    .string()
    .describe("direct (two members) or group (1 to 100 members your server manages)."),
  state: z.enum(["active", "frozen", "archived", "deleted"]),
  // A string, not an enum: PingSpan may add reasons within v1, and an enum here
  // would fail the tool's output for one this version does not list.
  frozen_reason: z
    .string()
    .nullable()
    .describe(
      "Why a frozen conversation is frozen, such as blocked, expired or server; null when it is not.",
    ),
  expires_at: z.string().nullable(),
  members: z.array(z.string()),
  pending_members: z
    .array(z.string())
    .describe(
      "Members a message request waits for: they have not accepted it (pending, or declined, which the sender is not told).",
    ),
  request_message_limit: z
    .number()
    .int()
    .nullable()
    .describe(
      "Messages the conversation holds before a user send is refused, until accepted; every message counts. Null for no limit.",
    ),
  last_seq: z.number().int(),
  created_at: z.string(),
  untrusted_content: z.object({
    key: z.string().nullable(),
    name: z.string().nullable().describe("A group's name; null for a direct conversation."),
    metadata,
  }),
});
/** What a web page says about itself; its site wrote all of it. */
export const linkPreviewOut = z.object({
  url: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  site_name: z.string().nullable(),
  image: z
    .object({
      url: z
        .string()
        .describe("A signed link to a WebP of the page's image, valid until expires_at."),
      width: z.number().int(),
      height: z.number().int(),
      expires_at: z.string(),
    })
    .nullable(),
});
export const linkPreviewData = (p: LinkPreview): z.infer<typeof linkPreviewOut> => ({
  url: p.url,
  title: p.title,
  description: p.description,
  site_name: p.siteName,
  image: p.image && {
    url: p.image.url,
    width: p.image.width,
    height: p.image.height,
    expires_at: p.image.expiresAt,
  },
});
/** A message's file, as messages_list and messages_list_versions show it. */
export const attachmentOut = z.object({
  id: z.string(),
  storage: z
    .string()
    .describe(
      "managed (uploaded with files_create), external (your own storage), or cloudflare_images or cloudflare_stream (your own media service, by key).",
    ),
  file_id: z.string().nullable(),
  name: z.string().nullable().describe("A managed file's name; null for an external one."),
  content_type: z.string(),
  size_bytes: z.number().int(),
  url: z.string().describe("A managed file's url is a signed link valid until expires_at."),
  thumbnail_url: z.string().nullable(),
  variants: z
    .record(z.string(), z.string())
    .optional()
    .describe("A Cloudflare Images file's named sizes: size name to signed link."),
  expires_at: z.string().nullable(),
  labels: z.array(z.string()).describe("Your app's labels for the file, such as nudity."),
  view: z
    .object({
      open_seconds: z.number().int(),
      max_opens: z.number().int(),
      expires_at: z.string().nullable(),
      state: z.string().describe("open, or closed once nobody may open it again."),
      closed_at: z.string().nullable(),
      opened_by: z.array(z.object({ user_id: z.string(), opens: z.number().int() })),
    })
    .optional()
    .describe("The file's view policy and who opened it; absent when it has none."),
});
export const messageOut = z.object({
  id: z.string(),
  conversation_id: z.string(),
  seq: z.number().int(),
  version: z.number().int().describe("The version of the message's latest change."),
  sender_id: z.string().nullable(),
  type: z
    .enum(["text", "attachment", "system", "custom"])
    .describe("custom: a message with a custom_type whose content is its metadata."),
  parent_message_id: z.string().nullable(),
  mentioned_user_ids: z.array(z.string()).describe("The members the message mentions."),
  mention_all: z.boolean().describe("Whether the message mentions every member."),
  moderation: z.enum(["allowed", "rewritten", "shadowed"]),
  created_at: z.string(),
  edited_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  untrusted_content: z.object({
    custom_type: z
      .string()
      .nullable()
      .describe("What the message is in the app, such as flight_options, or null."),
    text: z.string().nullable(),
    attachments: z.array(attachmentOut),
    client_message_id: z.string(),
    metadata,
    reactions: z
      .array(z.object({ kind: z.string(), user_id: z.string() }))
      .describe("The members' reactions, in the order they were added."),
    link_preview: linkPreviewOut
      .nullable()
      .describe(
        "The preview of the text's first https link, read from the page by PingSpan; null when there is none (yet: a page not fetched at the send fills it later).",
      ),
  }),
});
/** A conversation in a user's inbox: the conversation, the user's own state and its latest message. */
export const inboxEntryOut = z.object({
  conversation: conversationOut,
  member: z
    .object({
      // A string, not an enum: PingSpan may add statuses within v1.
      status: z
        .string()
        .describe("accepted, or pending or declined for a message request waiting for them."),
      read_seq: z.number().int(),
      unread_count: z.number().int().nullable(),
      mention_count: z.number().int().nullable().describe("Unread messages that mention the user."),
      unread_from_seq: z
        .number()
        .int()
        .nullable()
        .describe(
          "Set when the user marked the conversation unread: show it unread even when unread_count is 0.",
        ),
      hidden: z.boolean().nullable(),
      muted_until: z.string().nullable(),
    })
    .nullable()
    .describe("The listed user's own state in the conversation."),
  last_message: messageOut.nullable(),
});
export const nextSteps = z.array(
  z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()), why: z.string() }),
);

export const userData = (u: User): z.infer<typeof userOut> => ({
  id: u.id,
  flags: { shadow_banned: u.flags.shadowBanned, deactivated: u.flags.deactivated },
  created_at: u.createdAt,
  updated_at: u.updatedAt,
  last_active_at: u.lastActiveAt,
  untrusted_content: { name: u.name, image_url: u.imageUrl, metadata: u.metadata },
});
export const conversationData = (c: Conversation): z.infer<typeof conversationOut> => ({
  id: c.id,
  type: c.type,
  state: c.state,
  frozen_reason: c.frozenReason,
  expires_at: c.expiresAt,
  members: c.members.map((m) => m.userId),
  pending_members: c.members.filter((m) => m.status !== "accepted").map((m) => m.userId),
  request_message_limit: c.requestMessageLimit,
  last_seq: c.lastSeq,
  created_at: c.createdAt,
  untrusted_content: { key: c.key, name: c.name, metadata: c.metadata },
});
const attachmentData = (a: Attachment): z.infer<typeof attachmentOut> => ({
  id: a.id,
  storage: a.storage,
  file_id: a.fileId,
  name: a.name,
  content_type: a.contentType,
  size_bytes: a.sizeBytes,
  url: a.url,
  thumbnail_url: a.thumbnailUrl,
  ...(a.variants && { variants: a.variants }),
  expires_at: a.expiresAt,
  labels: a.labels,
  ...(a.view && {
    view: {
      open_seconds: a.view.openSeconds,
      max_opens: a.view.maxOpens,
      expires_at: a.view.expiresAt,
      state: a.view.state,
      closed_at: a.view.closedAt,
      opened_by: a.view.openedBy.map((o) => ({ user_id: o.userId, opens: o.opens })),
    },
  }),
});

export const messageData = (m: Message): z.infer<typeof messageOut> => ({
  id: m.id,
  conversation_id: m.conversationId,
  seq: m.seq,
  version: m.version,
  sender_id: m.senderId,
  type: m.type,
  parent_message_id: m.parentMessageId,
  mentioned_user_ids: m.mentionedUserIds,
  mention_all: m.mentionAll,
  moderation: m.moderation,
  created_at: m.createdAt,
  edited_at: m.editedAt,
  deleted_at: m.deletedAt,
  untrusted_content: {
    custom_type: m.customType,
    text: m.text,
    attachments: m.attachments.map(attachmentData),
    client_message_id: m.clientMessageId,
    metadata: m.metadata,
    reactions: m.reactions.map((r) => ({ kind: r.kind, user_id: r.userId })),
    link_preview: m.linkPreview && linkPreviewData(m.linkPreview),
  },
});

/** An earlier version of a message: its content before an edit or its delete. */
export const messageVersionOut = z.object({
  message_id: z.string(),
  version: z.number().int().describe("The message's version while it had this content."),
  change: z.string().describe("edited or deleted: the change that replaced this content."),
  replaced_at: z.string(),
  untrusted_content: z.object({
    text: z.string().nullable(),
    attachments: z.array(attachmentOut),
    metadata,
  }),
});
export const messageVersionData = (v: MessageVersion): z.infer<typeof messageVersionOut> => ({
  message_id: v.messageId,
  version: v.version,
  change: v.change,
  replaced_at: v.replacedAt,
  untrusted_content: {
    text: v.text,
    attachments: v.attachments.map(attachmentData),
    metadata: v.metadata,
  },
});

export const inboxEntryData = (c: Conversation, user: string): z.infer<typeof inboxEntryOut> => {
  const m = c.members.find((x) => x.userId === user);
  return {
    conversation: conversationData(c),
    member: m
      ? {
          status: m.status,
          read_seq: m.readSeq,
          unread_count: m.unreadCount,
          mention_count: m.mentionCount,
          unread_from_seq: m.unreadFromSeq,
          hidden: m.hidden,
          muted_until: m.mutedUntil,
        }
      : null,
    last_message: c.lastMessage && messageData(c.lastMessage),
  };
};

export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
