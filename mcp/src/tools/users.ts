// users_upsert, users_get, users_unread_counts, users_set_flags, users_block, users_unblock,
// presence_settings_get and presence_settings_update: driving adapters over chat.users and
// chat.presenceSettings (ADR-0004, ADR-0047).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChatServer } from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber } from "../openapi.js";
import { failLocal, fromChatError, ok } from "../result.js";
import { metadataIn, text, UNTRUSTED, userData, userId, userOut, WRITE } from "./schemas.js";

const blockOut = { user_id: z.string(), blocked_user_id: z.string(), blocked: z.boolean() };
const unreadOut = {
  user_id: z.string(),
  messages: z.number().int().min(0),
  conversations: z.number().int().min(0),
  mentions: z.number().int().min(0),
};
const presenceOut = { user_id: z.string(), invisible: z.boolean() };
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

export function registerUserTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "users_upsert",
    {
      title: "Create or update a user",
      description:
        "Creates a user keyed by your own id, or replaces its whole profile: an omitted name or image_url is cleared and omitted metadata becomes {}. Use it before conversations_create or tokens_create; repeating the same call is safe. Do not use it to look a user up or change one field. Example: {user_id: 'alice', name: 'Alice'}. " +
        UNTRUSTED,
      inputSchema: {
        user_id: userId,
        name: text(specNumber("UpsertUserRequest", "name", "maxLength"), 0)
          .nullish()
          .describe("Cleared when omitted."),
        image_url: text(specNumber("UpsertUserRequest", "image_url", "maxLength"), 0)
          .nullish()
          .describe("Any string, such as a URL; cleared when omitted."),
        metadata: metadataIn.optional().describe("Replaced; {} when omitted."),
      },
      outputSchema: { user: userOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (a) => {
      try {
        const user = await chat.users.upsert({
          id: a.user_id,
          name: a.name ?? null,
          imageUrl: a.image_url ?? null,
          metadata: a.metadata,
        });
        return ok(`Stored user ${user.id}.`, { user: userData(user) });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "users_get",
    {
      title: "Look up a user",
      description:
        "Returns one user with its profile and flags (shadow_banned, deactivated). Use it to check a user exists or whether it is restricted. Do not use it to change a user: use users_upsert or users_set_flags. Example: {user_id: 'alice'}. " +
        UNTRUSTED,
      inputSchema: { user_id: userId },
      outputSchema: { user: userOut },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      try {
        const user = await chat.users.get(a.user_id);
        return ok(`Read user ${user.id}.`, { user: userData(user) });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "users_unread_counts",
    {
      title: "Count a user's unread totals",
      description:
        "Returns a user's unread totals over the conversations their inbox shows and they have not muted: messages, conversations (those marked unread included) and mentions, as their push badge counts them. Use it to check a badge after sends, reads or marks. Do not use it to see which conversations are unread: use conversations_list. Example: {user_id: 'bob'}.",
      inputSchema: { user_id: userId },
      outputSchema: unreadOut,
      annotations: READ,
    },
    async (a) => {
      try {
        const u = await chat.users.unreadCounts(a.user_id);
        return ok(
          `${a.user_id} has ${u.messages} unread messages in ${u.conversations} conversations, ${u.mentions} mentions.`,
          { user_id: a.user_id, ...u },
        );
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "users_set_flags",
    {
      title: "Shadow-ban or deactivate a user",
      description:
        "Sets a user's flags; an omitted flag keeps its value. shadow_banned: their new messages reach only them (their own copy says shadowed). deactivated: no token or socket, and their requests fail. Use it to test moderation flows. Repeating it is safe. Do not use it to stop one pair talking: use users_block. Example: {user_id: 'alice', shadow_banned: true}. " +
        UNTRUSTED,
      inputSchema: {
        user_id: userId,
        shadow_banned: z.boolean().optional(),
        deactivated: z.boolean().optional(),
      },
      outputSchema: { user: userOut },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (a) => {
      if (a.shadow_banned === undefined && a.deactivated === undefined)
        return failLocal(
          "invalid_request",
          "Setting flags needs at least one flag.",
          "Pass shadow_banned, deactivated or both.",
        );
      try {
        const user = await chat.users.setFlags(a.user_id, {
          shadowBanned: a.shadow_banned,
          deactivated: a.deactivated,
        });
        return ok(`Set the flags of user ${user.id}.`, { user: userData(user) });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "users_block",
    {
      title: "Block a user on behalf of another",
      description:
        "Makes user_id block blocked_user_id: their active conversations freeze (frozen_reason blocked, shown to the blocker only) and no new conversation of the pair starts, in either direction, until users_unblock. Use it when one user asks not to hear from another. Repeating it is safe. Do not use it to pause one conversation: use conversations_update. Example: {user_id: 'alice', blocked_user_id: 'bob'}.",
      inputSchema: { user_id: userId.describe("Who blocks."), blocked_user_id: userId },
      outputSchema: blockOut,
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      try {
        await chat.users.block(a.user_id, a.blocked_user_id);
        return ok(`${a.user_id} blocked ${a.blocked_user_id}.`, { ...a, blocked: true });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "users_unblock",
    {
      title: "Remove a block",
      description:
        "Removes user_id's block of blocked_user_id, so new conversations of the pair can start. Conversations the block froze stay frozen: make them active with conversations_update. Use it when the blocker lifts the block. Repeating it is safe. Do not use it to reactivate a conversation: use conversations_update. Example: {user_id: 'alice', blocked_user_id: 'bob'}.",
      inputSchema: { user_id: userId.describe("Who blocked."), blocked_user_id: userId },
      outputSchema: blockOut,
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      try {
        await chat.users.unblock(a.user_id, a.blocked_user_id);
        return ok(`${a.user_id} no longer blocks ${a.blocked_user_id}.`, { ...a, blocked: false });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
  server.registerTool(
    "presence_settings_get",
    {
      title: "Read a user's presence settings",
      description:
        "Reads a user's presence settings: whether they are invisible, which shows them offline to everyone, with no last active time. Use it to see why a user never shows online. Do not use it to change them: use presence_settings_update. Example: {user_id: 'alice'}.",
      inputSchema: { user_id: userId },
      outputSchema: presenceOut,
      annotations: READ,
    },
    async (a) => {
      try {
        const s = await chat.presenceSettings.get(a.user_id);
        return ok(`${a.user_id} is ${s.invisible ? "invisible" : "visible"}.`, {
          user_id: a.user_id,
          invisible: s.invisible,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "presence_settings_update",
    {
      title: "Change a user's presence settings",
      description:
        "Sets whether a user is invisible: others then see them offline, with no last active time, 15 seconds after the change, while they still see the others. Returns the settings. Use it when a user asks to hide when they are online. Repeating it is safe. Do not use it to switch presence off for every user: that is the environment's presence_enabled. Example: {user_id: 'alice', invisible: true}.",
      inputSchema: { user_id: userId, invisible: z.boolean() },
      outputSchema: presenceOut,
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      try {
        const s = await chat.presenceSettings.update(a.user_id, { invisible: a.invisible });
        return ok(`${a.user_id} is now ${s.invisible ? "invisible" : "visible"}.`, {
          user_id: a.user_id,
          invisible: s.invisible,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
}
