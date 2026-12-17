// messages_send, messages_edit, messages_label_attachment, messages_preview_link,
// messages_remove_link_preview, messages_list and messages_list_versions: driving adapters
// over chat.messages.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChatServer, MessageContent, UploadedAttachmentInput } from "@pingspan/sdk/server";
import { z } from "zod";
import {
  specNumber,
  specParameterNumber,
  specParameterPattern,
  specPattern,
  specQueryNumber,
  specQueryPattern,
} from "../openapi.js";
import { failLocal, fromChatError, ok } from "../result.js";
import {
  clientMessageId,
  conversationId,
  linkPreviewData,
  linkPreviewOut,
  messageData,
  messageOut,
  messageVersionData,
  messageVersionOut,
  metadataIn,
  text,
  UNTRUSTED,
  userId,
  WRITE,
} from "./schemas.js";

const LIST_LIMIT = 20;
const MAX_TEXT = specNumber("SendMessageRequest", "text", "maxLength");
const MAX_EDIT_TEXT = specNumber("UpdateMessageRequest", "text", "maxLength");
const ATTACHMENT = ["SendMessageRequest", "attachments", "items"] as const;
const MAX_ATTACHMENTS = specNumber("SendMessageRequest", "attachments", "maxItems");
const LABELS = ["SetAttachmentLabelsRequest", "labels"] as const;
const MAX_LABELS = specNumber(...LABELS, "maxItems");
const MAX_URL = specQueryNumber("getLinkPreview", "url", "maxLength");

export function registerMessageTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "messages_send",
    {
      title: "Send a test message",
      description:
        "Sends a message (text, attachments, or both) as a conversation member; a file uploaded with files_create and files_complete attaches by file_id. Use it to test delivery and ordering. Pick a new client_message_id per message; a retry with the same arguments stores nothing new and returns the original with created false. Not for real users: this server only reaches test. Example: {conversation_id: 'cnv_...', sender_id: 'alice', text: 'Hi', client_message_id: '<new UUID>'}. " +
        UNTRUSTED,
      inputSchema: {
        conversation_id: conversationId,
        sender_id: userId.describe("The member sending the message."),
        text: text(MAX_TEXT)
          .optional()
          .describe(`1 to ${MAX_TEXT} characters. Needed unless attachments are given.`),
        attachments: z
          .array(
            z.union([
              z
                .object({
                  file_id: z
                    .string()
                    .max(specNumber(...ATTACHMENT, "file_id", "maxLength"))
                    .regex(specPattern(...ATTACHMENT, "file_id")),
                  view_policy: z
                    .object({
                      open_seconds: z
                        .number()
                        .int()
                        .min(specNumber("ViewPolicy", "open_seconds", "minimum"))
                        .max(specNumber("ViewPolicy", "open_seconds", "maximum")),
                      max_opens: z
                        .number()
                        .int()
                        .min(specNumber("ViewPolicy", "max_opens", "minimum"))
                        .max(specNumber("ViewPolicy", "max_opens", "maximum"))
                        .optional(),
                      expires_after_seconds: z
                        .number()
                        .int()
                        .min(specNumber("ViewPolicy", "expires_after_seconds", "minimum"))
                        .max(specNumber("ViewPolicy", "expires_after_seconds", "maximum"))
                        .optional(),
                    })
                    .strict()
                    .optional()
                    .describe(
                      "Makes the file view-once or timed: members get no link and open it in a window of open_seconds, max_opens times (default 1); it closes after expires_after_seconds (default 14 days).",
                    ),
                })
                .strict(),
              z
                .object({
                  url: z
                    .string()
                    .max(specNumber(...ATTACHMENT, "url", "maxLength"))
                    .regex(specPattern(...ATTACHMENT, "url")),
                  content_type: z
                    .string()
                    .max(specNumber(...ATTACHMENT, "content_type", "maxLength"))
                    .regex(specPattern(...ATTACHMENT, "content_type")),
                  size_bytes: z
                    .number()
                    .int()
                    .min(specNumber(...ATTACHMENT, "size_bytes", "minimum"))
                    .max(specNumber(...ATTACHMENT, "size_bytes", "maximum")),
                })
                .strict(),
            ]),
          )
          .max(MAX_ATTACHMENTS)
          .optional()
          .describe(
            `Up to ${MAX_ATTACHMENTS} files: {file_id, view_policy?} of a file from files_complete, or {url, content_type, size_bytes} of one on a host in the environment's attachment_allowed_hosts.`,
          ),
        client_message_id: clientMessageId,
        parent_message_id: z
          .string()
          .max(specNumber("SendMessageRequest", "parent_message_id", "maxLength"))
          .optional()
          .describe(
            "Makes it a reply: the id of a message of this conversation the sender can see.",
          ),
        mentioned_user_ids: z
          .array(userId)
          .max(specNumber("SendMessageRequest", "mentioned_user_ids", "maxItems"))
          .optional()
          .describe(
            "Members the message mentions, such as @bob in its text. Each must be a current member. They count it in their mention_count and get its push even when they chose notify mentions.",
          ),
        mention_all: z
          .boolean()
          .optional()
          .describe("Mentions every member, like @everyone. A secret key may always send it."),
        skip_link_preview: z
          .boolean()
          .optional()
          .describe("Gives the message no preview of its first https link."),
        custom_type: z
          .string()
          .min(specNumber("CustomType", "minLength"))
          .max(specNumber("CustomType", "maxLength"))
          .regex(specPattern("CustomType"))
          .optional()
          .describe(
            "What the message is in the app, such as flight_options. With it, a message may have no text or attachments when metadata is not empty: the metadata is its content.",
          ),
        metadata: metadataIn.optional(),
      },
      outputSchema: { message: messageOut, created: z.boolean() },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const body = content(a.text, a.attachments, a.custom_type, a.metadata);
      if (!body)
        return failLocal(
          "invalid_request",
          "A message needs text, attachments or both, or a custom_type with metadata.",
          "Pass text, attachments or both, or custom_type with non-empty metadata.",
        );
      try {
        const { created, ...m } = await chat.messages.send(a.conversation_id, {
          senderId: a.sender_id,
          metadata: a.metadata,
          ...body,
          clientMessageId: a.client_message_id,
          parentMessageId: a.parent_message_id,
          mentionedUserIds: a.mentioned_user_ids,
          mentionAll: a.mention_all,
          skipLinkPreview: a.skip_link_preview,
        });
        const state = created ? "new" : "retry of a stored message";
        return ok(`Message ${m.id} is seq ${m.seq} in ${m.conversationId} (${state}).`, {
          message: messageData(m),
          created,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "messages_edit",
    {
      title: "Edit a test message",
      description:
        "Replaces a message's text, metadata or both, as the server does for a moderation fix: any message, at any time, while the conversation is not deleted. The old text is not kept. The pre-send hook decides on the edit, and the members' devices get message.updated. Repeating an edit changes nothing while the hook decides as before, so a retry is safe. Not for real users: this server only reaches test. Example: {conversation_id: 'cnv_...', message_id: 'msg_...', text: 'Fixed'}. " +
        UNTRUSTED,
      inputSchema: {
        conversation_id: conversationId,
        message_id: z
          .string()
          .regex(specParameterPattern("MessageId"))
          .describe("The message to edit."),
        text: text(MAX_EDIT_TEXT)
          .optional()
          .describe(
            `The new text: 1 to 4000 characters for a person's message, to ${MAX_EDIT_TEXT} for an agent's.`,
          ),
        metadata: metadataIn.optional().describe("The new metadata; replaces the old one whole."),
      },
      outputSchema: { message: messageOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (a) => {
      const edit =
        a.text !== undefined
          ? { text: a.text, metadata: a.metadata }
          : a.metadata !== undefined
            ? { metadata: a.metadata }
            : null;
      if (!edit)
        return failLocal(
          "invalid_request",
          "An edit changes text, metadata or both.",
          "Pass text, metadata or both.",
        );
      try {
        const m = await chat.messages.update(a.conversation_id, a.message_id, edit);
        return ok(`Message ${m.id} is now at version ${m.version}.`, {
          message: messageData(m),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "messages_label_attachment",
    {
      title: "Label a test attachment",
      description:
        "Replaces one attachment's labels, your app's own names such as nudity, spoiler or unreviewed, for apps to blur or hide the file; [] removes them. Use it to test how an app renders a labeled file, or a scan that finishes after the send. Not an edit: no hook is asked, edited_at stays, and members get message.updated. Repeating it changes nothing. Not for real users: this server only reaches test. Example: {conversation_id: 'cnv_...', message_id: 'msg_...', attachment_id: 'att_...', labels: ['nudity']}. " +
        UNTRUSTED,
      inputSchema: {
        conversation_id: conversationId,
        message_id: z
          .string()
          .regex(specParameterPattern("MessageId"))
          .describe("The message the file is on."),
        attachment_id: z
          .string()
          .regex(specParameterPattern("AttachmentId"))
          .max(specParameterNumber("AttachmentId", "maxLength"))
          .describe("The attachment's id, from the message."),
        labels: z
          .array(z.string().regex(specPattern(...LABELS, "items")))
          .max(MAX_LABELS)
          .refine((l) => new Set(l).size === l.length, "Labels must not repeat.")
          .describe(`Up to ${MAX_LABELS} names of a-z, 0-9, _ and -, each 1 to 32 long.`),
      },
      outputSchema: { message: messageOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (a) => {
      try {
        const m = await chat.messages.setAttachmentLabels(
          a.conversation_id,
          a.message_id,
          a.attachment_id,
          a.labels,
        );
        return ok(`Message ${m.id} is now at version ${m.version}.`, {
          message: messageData(m),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "messages_preview_link",
    {
      title: "Preview a link",
      description: `Fetches an https page's preview (title, description, site name, image) as a composer shows it before the send. PingSpan fetches the page, never a private address, keeps it 24 hours, and a send of the link then starts with it. Use it to check what a link will show; null means the page gave nothing or previews are off. Not for sending. Example: {url: 'https://example.com/post'}. ${UNTRUSTED}`,
      inputSchema: {
        url: text(MAX_URL)
          .regex(specQueryPattern("getLinkPreview", "url"))
          .describe(`An https link, up to ${MAX_URL} characters.`),
      },
      outputSchema: { untrusted_content: z.object({ link_preview: linkPreviewOut.nullable() }) },
      // Not a read: PingSpan fetches the page and keeps it, and its image, for later sends.
      // A read-only connection may not call getLinkPreview either (403), so it must not
      // offer this tool.
      annotations: { ...WRITE, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        const p = await chat.messages.linkPreview(a.url);
        return ok(p ? "The page has a preview." : "The page has no preview.", {
          untrusted_content: { link_preview: p && linkPreviewData(p) },
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "messages_remove_link_preview",
    {
      title: "Remove a message's link preview",
      description:
        "Removes a message's link preview for good, as its sender's dismiss does: an edit no longer brings one back, and members get message.updated. Use it to test how an app shows a removed preview. Removing a removed preview changes nothing. Not for real users: this server only reaches test. Example: {conversation_id: 'cnv_...', message_id: 'msg_...'}. " +
        UNTRUSTED,
      inputSchema: {
        conversation_id: conversationId,
        message_id: z
          .string()
          .regex(specParameterPattern("MessageId"))
          .describe("The message whose preview to remove."),
      },
      outputSchema: { message: messageOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (a) => {
      try {
        const m = await chat.messages.removeLinkPreview(a.conversation_id, a.message_id);
        return ok(`Message ${m.id} is at version ${m.version}, with no link preview.`, {
          message: messageData(m),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "messages_list",
    {
      title: "Read conversation history",
      description: `Returns up to ${LIST_LIMIT} messages of a conversation in ascending seq order: the latest page by default, or between after_seq and before_seq. Use it to check what was stored; call again with next_page to keep paging. Do not use it to wait for new messages. ${UNTRUSTED}`,
      inputSchema: {
        conversation_id: conversationId,
        after_seq: z.number().int().min(0).optional(),
        before_seq: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(LIST_LIMIT).default(LIST_LIMIT),
      },
      outputSchema: {
        messages: z.array(messageOut),
        has_more: z.boolean(),
        next_page: z
          .object({
            after_seq: z.number().int().optional(),
            before_seq: z.number().int().optional(),
          })
          .nullable()
          .describe("Bounds for the next page in the same direction, or null at the end."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      try {
        const page = await chat.messages.list(a.conversation_id, {
          afterSeq: a.after_seq,
          beforeSeq: a.before_seq,
          limit: a.limit,
        });
        const first = page.data.at(0);
        const last = page.data.at(-1);
        // A forward page keeps the caller's upper bound; a backward page has no lower one.
        const nextPage =
          !page.hasMore || !first || !last
            ? null
            : a.after_seq !== undefined
              ? { after_seq: last.seq, before_seq: a.before_seq }
              : { before_seq: first.seq };
        const span = first && last ? ` (seq ${first.seq} to ${last.seq})` : "";
        return ok(`${page.data.length} messages${span}; has_more ${page.hasMore}.`, {
          messages: page.data.map(messageData),
          has_more: page.hasMore,
          next_page: nextPage,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
  server.registerTool(
    "messages_list_versions",
    {
      title: "Read a message's earlier versions",
      description: `Returns what a message said before each edit and before its delete, oldest first, kept while the environment's message_versions_days is above 0 (Pro and up), each for that many days. Use it to check what a moderation or report flow can review. Empty when versions are off or have expired; the current content is in messages_list. Example: {conversation_id: 'cnv_...', message_id: 'msg_...'}. ${UNTRUSTED}`,
      inputSchema: {
        conversation_id: conversationId,
        message_id: z
          .string()
          .regex(specParameterPattern("MessageId"))
          .describe("The message, deleted or not."),
      },
      outputSchema: { versions: z.array(messageVersionOut) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      try {
        const versions = await chat.messages.versions(a.conversation_id, a.message_id);
        return ok(`${versions.length} earlier versions.`, {
          versions: versions.map(messageVersionData),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
}

type AttachmentArg =
  | {
      file_id: string;
      view_policy?: { open_seconds: number; max_opens?: number; expires_after_seconds?: number };
    }
  | { url: string; content_type: string; size_bytes: number };

/**
 * The message's content, or null when it has neither text nor attachments, nor a custom
 * type with metadata to carry its content.
 */
function content(
  text: string | undefined,
  attachments: AttachmentArg[] | undefined,
  customType?: string,
  metadata?: Record<string, unknown>,
): MessageContent<UploadedAttachmentInput> | null {
  const files = (attachments ?? []).map(
    (x): UploadedAttachmentInput =>
      "file_id" in x
        ? {
            fileId: x.file_id,
            ...(x.view_policy && {
              viewPolicy: {
                openSeconds: x.view_policy.open_seconds,
                maxOpens: x.view_policy.max_opens,
                expiresAfterSeconds: x.view_policy.expires_after_seconds,
              },
            }),
          }
        : { url: x.url, contentType: x.content_type, sizeBytes: x.size_bytes },
  );
  const custom = customType === undefined ? {} : { customType };
  const [first, ...rest] = files;
  if (first) return { text, attachments: [first, ...rest], ...custom };
  if (text !== undefined) return { text, ...custom };
  if (customType === undefined || metadata === undefined || Object.keys(metadata).length === 0)
    return null;
  return { customType, metadata };
}
