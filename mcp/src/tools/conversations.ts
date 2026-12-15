// conversations_create, conversations_create_group, conversations_list, conversations_update,
// the group member tools and the message request answers: driving adapters over
// chat.conversations (ADR-0004, ADR-0060, ADR-0063).
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChatServer, Conversation } from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber } from "../openapi.js";
import { fromChatError, type NextStep, ok, type Recovery } from "../result.js";
import {
  conversationData,
  conversationId,
  conversationOut,
  idempotencyKey,
  inboxEntryData,
  inboxEntryOut,
  metadataIn,
  nextSteps,
  text,
  UNTRUSTED,
  userId,
  WRITE,
} from "./schemas.js";

const LIST_LIMIT = 20;
const maxMembers = specNumber("AddMembersRequest", "members", "maxItems");
const groupMembers = z
  .array(userId)
  .min(1)
  .max(maxMembers)
  .describe(`Up to ${maxMembers} existing users' ids.`);
const groupName = text(specNumber("GroupName", "maxLength"), specNumber("GroupName", "minLength"));
const groupHistory = z
  .enum(["joined", "all"])
  .describe("What members added later see: joined (from their add, the default) or all.");
const groupSend = z
  .enum(["everyone", "admins"])
  .describe("Who may send: everyone (the default) or admins (owners and admins).");

/** Runs a member change and answers with the group, or the error as the tool's result. */
async function memberChange(
  change: () => Promise<Conversation>,
  done: string,
  recovery?: Recovery,
) {
  try {
    const c = await change();
    return ok(`${done} ${c.id} has ${c.members.length} members.`, {
      conversation: conversationData(c),
    });
  } catch (err) {
    return fromChatError(err, recovery);
  }
}

export function registerConversationTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "conversations_create",
    {
      title: "Create or get a direct conversation",
      description:
        "Creates the direct conversation between two existing users, or returns it if the pair (and key) already has one. Use it when your app lets two users talk, such as a buyer contacting a seller; pass a key per topic, such as a listing id, to keep a separate conversation for each. With pending, it starts as a message request that member must accept (conversations_accept) before it reaches their inbox. Do not use it for more than two members. Example: {members: ['alice', 'bob']}. " +
        UNTRUSTED,
      inputSchema: {
        members: z.tuple([userId, userId]).describe("The two members' user ids."),
        key: text(specNumber("CreateConversationRequest", "key", "maxLength"), 0)
          .nullish()
          .describe("Optional discriminator, such as a listing or ticket id."),
        expires_at: z.iso
          .datetime({ offset: true })
          .max(specNumber("CreateConversationRequest", "expires_at", "maxLength"))
          .optional()
          .describe("A future time when the conversation freezes, such as when an offer ends."),
        metadata: metadataIn.optional(),
        pending: userId
          .optional()
          .describe(
            "Starts it as a message request: this member starts pending until they accept, decline or reply.",
          ),
        request_message_limit: z
          .number()
          .int()
          .min(0)
          .max(specNumber("CreateConversationRequest", "request_message_limit", "maximum"))
          .optional()
          .describe("With pending: messages the request takes until accepted; 0 takes none."),
      },
      outputSchema: { conversation: conversationOut, next_steps: nextSteps },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      try {
        const c = await chat.conversations.create({
          type: "direct",
          members: a.members,
          pending: a.pending === undefined ? undefined : [a.pending],
          requestMessageLimit: a.request_message_limit,
          key: a.key ?? undefined,
          expiresAt: a.expires_at,
          metadata: a.metadata,
        });
        const [first] = a.members;
        const next: NextStep[] = [
          {
            tool: "messages_send",
            arguments: {
              conversation_id: c.id,
              sender_id: first,
              text: "Hi!",
              client_message_id: randomUUID(),
            },
            why: "Send a first test message; repeat these exact arguments to retry it.",
          },
          {
            tool: "tokens_create",
            arguments: { user_id: first },
            why: "Mint a user token to connect the client SDK as a member.",
          },
        ];
        return ok(`Conversation ${c.id} between ${a.members.join(" and ")}.`, {
          conversation: conversationData(c),
          next_steps: next,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "conversations_list",
    {
      title: "List a user's inbox",
      description: `Returns up to ${LIST_LIMIT} of a user's conversations, newest activity first, each with the user's unread_count, mention_count, unread_from_seq (set while they marked it unread), read_seq, hidden and muted_until, and the latest message they can see. Use it to check unread counts or list order after sends. Hidden conversations are left out unless include_hidden is true; status pending lists the message requests waiting for the user instead, declined the ones they declined. Pass next_cursor as cursor for more. Example: {user_id: 'bob'}. ${UNTRUSTED}`,
      inputSchema: {
        user_id: userId.describe("Whose inbox to list."),
        limit: z.number().int().min(1).max(LIST_LIMIT).default(LIST_LIMIT),
        cursor: z.string().min(1).max(256).optional().describe("next_cursor of the previous page."),
        include_hidden: z.boolean().default(false),
        status: z
          .enum(["accepted", "pending", "declined"])
          .default("accepted")
          .describe("accepted is the inbox; pending the message requests waiting for the user."),
      },
      outputSchema: {
        conversations: z.array(inboxEntryOut),
        next_cursor: z
          .string()
          .nullable()
          .describe("Pass as cursor for the next page; null at the end."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      try {
        const page = await chat.conversations.list(a.user_id, {
          limit: a.limit,
          cursor: a.cursor,
          includeHidden: a.include_hidden,
          status: a.status,
        });
        const entries = page.data.map((c) => inboxEntryData(c, a.user_id));
        const unread = entries.reduce((n, e) => n + (e.member?.unread_count ?? 0), 0);
        return ok(`${entries.length} conversations, ${unread} unread messages in them.`, {
          conversations: entries,
          next_cursor: page.nextCursor,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "conversations_update",
    {
      title: "Freeze, archive or reactivate a conversation",
      description:
        "Changes a conversation's state (active, frozen or archived), its expires_at (null clears it), replaces its metadata, or changes a group's name, history or send; fields left out keep their value. Use it to freeze a conversation for moderation, archive it, or make a frozen one active again, which fails with blocked while either member blocks the other. It cannot delete a conversation: deleting is left to the tenant's own server. Example: {conversation_id: 'cnv_...', state: 'frozen'}. " +
        UNTRUSTED,
      inputSchema: {
        conversation_id: conversationId,
        state: z.enum(["active", "frozen", "archived"]).optional(),
        expires_at: z.iso
          .datetime({ offset: true })
          .max(specNumber("UpdateConversationRequest", "expires_at", "maxLength"))
          .nullish()
          .describe("A future time when it freezes, or null to clear it."),
        metadata: metadataIn.optional().describe("Replaces the stored metadata."),
        name: groupName.optional().describe("A group's new name."),
        history: groupHistory.optional(),
        send: groupSend.optional(),
      },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (a) => {
      try {
        const c = await chat.conversations.update(a.conversation_id, {
          state: a.state,
          expiresAt: a.expires_at,
          metadata: a.metadata,
          name: a.name,
          history: a.history,
          send: a.send,
        });
        const reason = c.frozenReason ? ` (${c.frozenReason})` : "";
        return ok(`Conversation ${c.id} is ${c.state}${reason}.`, {
          conversation: conversationData(c),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "conversations_create_group",
    {
      title: "Create a group",
      description: `Creates a group conversation with a name and 1 to ${maxMembers} existing users; created_by, one of them, becomes its owner. Without a key every call creates a new group; with one, the group with that key is returned. To retry after a timeout without a second group, repeat your idempotency_key, or the error's. Use it for chats of more than two people; use conversations_create for two. Example: {name: 'Hike', members: ['alice', 'bob', 'carol'], created_by: 'alice', idempotency_key: '<new UUID>'}. ${UNTRUSTED}`,
      inputSchema: {
        name: groupName.describe("The group's name."),
        members: groupMembers,
        created_by: userId.optional().describe("The member who creates it, its owner."),
        history: groupHistory.optional(),
        send: groupSend.optional(),
        key: text(specNumber("CreateConversationRequest", "key", "maxLength"), 0)
          .nullish()
          .describe("Optional key to find the same group again, such as an event id."),
        metadata: metadataIn.optional(),
        idempotency_key: idempotencyKey,
      },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (a) =>
      memberChange(
        () =>
          chat.conversations.create(
            {
              type: "group",
              name: a.name,
              members: a.members,
              createdBy: a.created_by,
              history: a.history,
              send: a.send,
              key: a.key ?? undefined,
              metadata: a.metadata,
            },
            { idempotencyKey: a.idempotency_key },
          ),
        "Group",
        { namesKey: true },
      ),
  );

  server.registerTool(
    "conversations_add_members",
    {
      title: "Add members to a group",
      description: `Adds up to ${maxMembers} existing users to a group (at most ${maxMembers} members in all). Users already in it are skipped. history (joined or all) overrides the group's setting for these users; added_by names who adds them, and the add fails with blocked when they and a user added block each other. Example: {conversation_id: 'cnv_...', members: ['dave'], added_by: 'alice'}. ${UNTRUSTED}`,
      inputSchema: {
        conversation_id: conversationId,
        members: groupMembers,
        added_by: userId.optional().describe("The member who adds them."),
        history: groupHistory.optional(),
      },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) =>
      memberChange(
        () =>
          chat.conversations.addMembers(a.conversation_id, {
            members: a.members,
            addedBy: a.added_by,
            history: a.history,
          }),
        "Group",
      ),
  );

  server.registerTool(
    "conversations_remove_members",
    {
      title: "Remove members from a group",
      description: `Removes up to ${maxMembers} users from a group. They keep reading what came before, get nothing after and cannot send; users not in it are skipped. Example: {conversation_id: 'cnv_...', members: ['dave']}. ${UNTRUSTED}`,
      inputSchema: { conversation_id: conversationId, members: groupMembers },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    (a) =>
      memberChange(() => chat.conversations.removeMembers(a.conversation_id, a.members), "Group"),
  );

  server.registerTool(
    "conversations_update_members",
    {
      title: "Set group members' role or send override",
      description: `Sets the role (owner, admin or member) or the send override (allow, deny, or null to follow the group's send) of up to ${maxMembers} members of a group; fields left out keep their value, and a user not in the group fails with not_a_member. Example: {conversation_id: 'cnv_...', members: ['bob'], role: 'admin'}. ${UNTRUSTED}`,
      inputSchema: {
        conversation_id: conversationId,
        members: groupMembers,
        role: z.enum(["owner", "admin", "member"]).optional(),
        send: z
          .enum(["allow", "deny"])
          .nullable()
          .optional()
          .describe("allow lets them send in an admins-only group, deny stops them sending."),
      },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    (a) =>
      memberChange(
        () =>
          chat.conversations.updateMembers(a.conversation_id, {
            members: a.members,
            role: a.role,
            send: a.send,
          }),
        "Group",
      ),
  );

  server.registerTool(
    "conversations_accept",
    {
      title: "Accept a message request",
      description: `Accepts the message request waiting for user_id: the conversation moves to their inbox, and the sender sees their receipts, typing and presence from then on. Works on a declined request too; accepting again changes nothing. Example: {conversation_id: 'cnv_...', user_id: 'bob'}. ${UNTRUSTED}`,
      inputSchema: { conversation_id: conversationId, user_id: userId.describe("Who accepts.") },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) =>
      memberChange(() => chat.conversations.accept(a.conversation_id, a.user_id), "Conversation"),
  );

  server.registerTool(
    "conversations_decline",
    {
      title: "Decline a message request",
      description: `Declines the message request waiting for user_id without telling the sender, who still sees them as pending; the tenant's webhooks get conversation.request_declined. Fails with not_a_request once they accepted. Example: {conversation_id: 'cnv_...', user_id: 'bob'}. ${UNTRUSTED}`,
      inputSchema: { conversation_id: conversationId, user_id: userId.describe("Who declines.") },
      outputSchema: { conversation: conversationOut },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (a) =>
      memberChange(() => chat.conversations.decline(a.conversation_id, a.user_id), "Conversation"),
  );
}
