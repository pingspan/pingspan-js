// @pingspan/sdk/server: for your backend. Uses the secret API key.
import {
  type AiReply,
  endReply,
  getReply,
  type Reply,
  type ReplyAnswer,
  type ReplyOptions,
  type ReplySource,
  type RunningReplies,
  stopRunning,
  streamReply,
} from "./ai.js";
import { ChatError, clientMessageIdRetryHint } from "./errors.js";
import type { components } from "./gen/openapi.js";
import { apiPath, defaultApiUrl, type HttpOptions, request } from "./http.js";
import { lookupUrl } from "./link-previews.js";
import { type PresenceSettings, toPresenceSettings } from "./presence.js";
import { query } from "./query.js";
import {
  connectStorageBody,
  mediaServiceBody,
  toActiveUsers,
  toApiKey,
  toBeforeDeleteHook,
  toBeforeSendHook,
  toConnectedStorage,
  toEnvironment,
  toMediaService,
  toPushLogEntry,
  toPushProvider,
  toPushTemplate,
  toRequestLogEntry,
  toSigningKey,
  toStorage,
  toStorageConnection,
  toStorageRoleTrust,
  toUsage,
  toUser,
  toUserExportPage,
  toWebhookEndpoint,
  toWebhookEventRecord,
  toWebhookListener,
} from "./server-types.js";
import {
  type ActiveUsers,
  type ApiKey,
  type ApiKeyScope,
  type BeforeDeleteHook,
  type BeforeDeleteHookTestResult,
  type BeforeSendHook,
  type BeforeSendHookTestResult,
  type BeforeSendHookTestSample,
  type Conversation,
  type ConversationEventPage,
  type ConversationPage,
  type DeleteFailMode,
  type Device,
  type Environment,
  type FailMode,
  fromPushSettingsUpdate,
  keyed,
  type LinkPreview,
  type MediaFileInput,
  type MediaFileRegistration,
  type MediaFileState,
  type MediaReference,
  type MediaService,
  type MediaServiceInput,
  type MediaServiceName,
  type Member,
  type MemberPage,
  type Message,
  type MessageChangeMode,
  type MessageContent,
  type MessageEdit,
  type MessagePage,
  type MessageVersion,
  type OpenedAttachment,
  type PublicJwk,
  type PushLogEntry,
  type PushLogPage,
  type PushPlatform,
  type PushProvider,
  type PushSettings,
  type PushSettingsUpdate,
  type PushTemplate,
  type PushTemplateKind,
  type PushTemplatePreview,
  type Report,
  type ReportInput,
  type ReportPage,
  type RequestLogEntry,
  type RequestLogPage,
  reportBody,
  type SigningKey,
  type Storage,
  type StorageConnection,
  type StorageConnectionInput,
  type StorageRoleTrust,
  type StorageWarning,
  toConversation,
  toConversationEventPage,
  toConversationPage,
  toDevice,
  toLinkPreview,
  toMember,
  toMemberPage,
  toMessage,
  toMessagePage,
  toMessageVersion,
  toOpenedAttachment,
  toPushSettings,
  toReport,
  toWireAttachments,
  toWireEdit,
  toWireRegistration,
  type UploadedAttachmentInput,
  type Usage,
  type User,
  type UserExportItem,
  type UserExportPage,
  type UserKind,
  type WebhookEndpoint,
  type WebhookEndpointTestResult,
  type WebhookEventPage,
  type WebhookEventRecord,
  type WebhookEventType,
  type WebhookListener,
  type WriteOptions,
} from "./types.js";
import { toUnreadCounts, type UnreadCounts } from "./unread.js";
import {
  completeFile,
  createFile,
  type ManagedFile,
  type NewFile,
  type UploadInput,
  uploadFile,
} from "./upload.js";
import { uuidv7 } from "./uuid.js";
import type { DeleteKind, MessageStreamStoppedEvent } from "./webhooks.js";

type S = components["schemas"];

/** How a send from your server is delivered. */
export interface DeliveryOptions {
  /** Adds the message to no member's unread or mention count. It still pushes. */
  silent?: boolean;
  /** Sends no push notification for the message. */
  skipPush?: boolean;
  /**
   * Gives the message no link preview, as when the user dismissed the one their composer
   * showed.
   */
  skipLinkPreview?: boolean;
}

const delivery = (
  m: DeliveryOptions,
): Pick<S["SendMessageRequest"], "silent" | "skip_push" | "skip_link_preview"> => ({
  ...(m.silent !== undefined ? { silent: m.silent } : {}),
  ...(m.skipPush !== undefined ? { skip_push: m.skipPush } : {}),
  ...(m.skipLinkPreview !== undefined ? { skip_link_preview: m.skipLinkPreview } : {}),
});

export interface ChatServerOptions {
  /**
   * A secret API key (sk_...), or the hosted MCP server's agent connection token
   * (ac_...), which acts as an mcp_test key. Or a function that answers the current
   * credential before each request, for one that expires: the PingSpan CLI's 5-minute
   * environment token (ct_..., `CommandLineSignIn.environmentToken`).
   */
  apiKey: string | (() => Promise<string>);
  /** Defaults to PINGSPAN_API_URL or http://localhost:8080/v1 */
  baseUrl?: string;
  maxRetries?: number;
  timeoutMs?: number;
}

/** Which request log entries to read. */
type RequestLogFilter = {
  requestId?: string;
  userId?: string;
  outcome?: "failed" | "succeeded";
  source?: S["RequestLogEntry"]["source"];
  operation?: string;
  caller?: S["RequestLogCaller"]["type"];
  since?: string;
  limit?: number;
};

/**
 * Every item of a paged list, read a page at a time as the loop asks for more: `next`
 * reads the page after `page`, the first when `page` is null, and answers null after the
 * last page.
 */
async function* eachItem<T, P extends { data: T[] }>(
  next: (page: P | null) => Promise<P> | null,
): AsyncGenerator<T, void, undefined> {
  let page: P | null = null;
  for (;;) {
    const read = next(page);
    if (read === null) return;
    page = await read;
    yield* page.data;
  }
}

/** The pages of a list read by `cursor`, until a page has no `nextCursor`. */
const byCursor =
  <P extends { nextCursor: string | null }>(read: (cursor: string | undefined) => Promise<P>) =>
  (page: P | null): Promise<P> | null =>
    page === null ? read(undefined) : page.nextCursor === null ? null : read(page.nextCursor);

/** The pages of a list, newest first, read `before` the last item of the page before. */
const byBefore =
  <P extends { data: { id: string }[]; hasMore: boolean }>(
    read: (before: string | undefined) => Promise<P>,
  ) =>
  (page: P | null): Promise<P> | null => {
    if (page === null) return read(undefined);
    const last = page.data.at(-1);
    return page.hasMore && last ? read(last.id) : null;
  };

export class ChatServer {
  readonly #http: HttpOptions;

  /**
   * Sends `body`. A send that may have been stored names its client_message_id, so the
   * caller can send it again with that id and get the stored message instead of a second
   * one; when the SDK made the id up, a plain retry would send a new one, so the error is
   * not `retryable`.
   */
  async #send(
    conversationId: string,
    body: S["SendMessageRequest"],
    idGenerated: boolean,
  ): Promise<Message & { created: boolean }> {
    try {
      const { status, data } = await request<S["Message"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/messages`,
        body,
      );
      return { ...toMessage(data), created: status === 201 };
    } catch (e) {
      if (!(e instanceof ChatError && e.mayHaveApplied)) throw e;
      throw new ChatError(
        `${e.message}${clientMessageIdRetryHint(body.client_message_id)}`,
        e.code,
        e.status,
        { ...e.details, clientMessageId: body.client_message_id, keyGenerated: idGenerated },
      );
    }
  }

  constructor(opts: ChatServerOptions) {
    const { apiKey } = opts;
    if (typeof apiKey !== "function" && !apiKey?.startsWith("sk_") && !apiKey?.startsWith("ac_"))
      throw new Error(
        "ChatServer needs a secret API key (sk_...) or an agent connection token (ac_...).",
      );
    this.#http = {
      baseUrl: opts.baseUrl ?? defaultApiUrl(),
      credential: typeof apiKey === "function" ? apiKey : async () => apiKey,
      maxRetries: opts.maxRetries,
      timeoutMs: opts.timeoutMs,
    };
  }

  readonly users = {
    /**
     * Create or update a user keyed by your own id. Safe to repeat. `kind: "agent"` makes
     * it an AI agent, which only this server acts as: it gets no user token,
     * and its open sockets close. Left out, a new user is a person and an existing one
     * keeps its kind.
     */
    upsert: async (u: {
      id: string;
      name?: string | null;
      imageUrl?: string | null;
      metadata?: Record<string, unknown>;
      kind?: UserKind;
    }): Promise<User> => {
      const body: S["UpsertUserRequest"] = {
        name: u.name ?? null,
        image_url: u.imageUrl ?? null,
        metadata: u.metadata ?? {},
        ...(u.kind === undefined ? {} : { kind: u.kind }),
      };
      const { data } = await request<S["User"]>(this.#http, "PUT", apiPath`/users/${u.id}`, body);
      return toUser(data);
    },

    /** A user with its flags. */
    get: async (userId: string): Promise<User> => {
      const { data } = await request<S["User"]>(this.#http, "GET", apiPath`/users/${userId}`);
      return toUser(data);
    },

    /**
     * A user's unread totals: unread messages, unread conversations (one marked
     * unread included) and unread mentions, over the conversations their inbox shows and
     * they have not muted, as their pushes count them.
     */
    unreadCounts: async (userId: string): Promise<UnreadCounts> => {
      const { data } = await request<S["UnreadCounts"]>(
        this.#http,
        "GET",
        apiPath`/users/${userId}/unread`,
      );
      return toUnreadCounts(data);
    },

    /**
     * Mark every conversation `userId`'s inbox shows read up to its latest message, such
     * as after they cleared their notifications in another of your surfaces:
     * the same as a read of each, so the other members get the receipts and their devices
     * clear the notifications, told shortly after in batches. Muted conversations are
     * read too; a message request they have not accepted is not. Returns their unread
     * totals after it.
     */
    markAllRead: async (userId: string, opts?: WriteOptions): Promise<UnreadCounts> => {
      const { data } = await request<S["UnreadCounts"]>(
        this.#http,
        "POST",
        apiPath`/users/${userId}/read`,
        undefined,
        keyed(opts),
      );
      return toUnreadCounts(data);
    },

    /**
     * Shadow-ban or deactivate a user, or lift either; a flag left out keeps its value.
     * A shadow ban hides the messages sent while it lasts, and they stay hidden after it
     * is lifted; the pre-send hook still decides on them. Deactivating closes the user's
     * sockets at once. Safe to repeat.
     */
    setFlags: async (
      userId: string,
      flags: { shadowBanned?: boolean; deactivated?: boolean },
      opts?: WriteOptions,
    ): Promise<User> => {
      const body: S["UpdateUserFlagsRequest"] = {
        shadow_banned: flags.shadowBanned,
        deactivated: flags.deactivated,
      };
      const { data } = await request<S["User"]>(
        this.#http,
        "PATCH",
        apiPath`/users/${userId}/flags`,
        body,
        keyed(opts),
      );
      return toUser(data);
    },

    /**
     * Erase a user and everything they wrote, for a deletion request. At once they get no
     * token and their sockets close; then every direct conversation they are in is deleted
     * for both members, its messages removed; in groups, which stay for the others, their
     * messages and reactions are deleted and they are taken out. The reports by and about them go too,
     * with their blocks, devices and push settings. Last their id is free, and the
     * `user.deleted` webhook event says so; until then `users.upsert` with the id fails with
     * `user_being_deleted`. Read their data with `users.export` first if you need it.
     * Safe to repeat until the erasure is done.
     */
    delete: async (userId: string): Promise<void> => {
      // A 404 to a retry means the erasure the lost attempt queued is already done.
      await request<null>(this.#http, "DELETE", apiPath`/users/${userId}`, undefined, {
        goneOnRetry: true,
      });
    },

    /**
     * A page of what a user wrote, for a data export: the conversations they are in, the
     * messages they sent, the reactions they gave, the reports they filed, the users they
     * blocked and the kept earlier versions of their messages, in that order. Pass
     * `nextCursor` back as `cursor` until it is null.
     */
    export: async (
      userId: string,
      q: { limit?: number; cursor?: string } = {},
    ): Promise<UserExportPage> => {
      const { data } = await request<S["UserExportPage"]>(
        this.#http,
        "GET",
        apiPath`/users/${userId}/export` + query(q),
      );
      return toUserExportPage(data);
    },

    /**
     * Every item of a user's data export, for `for await`: `export` page after page, read
     * as the loop asks for more.
     */
    exportAll: (userId: string, q: { limit?: number } = {}): AsyncGenerator<UserExportItem> =>
      eachItem(byCursor((cursor) => this.users.export(userId, { ...q, cursor }))),

    /**
     * `userId` blocks `blockedUserId`: their active conversations freeze, and no new one
     * starts in either direction until the block is removed. Safe to repeat.
     */
    block: async (userId: string, blockedUserId: string): Promise<void> => {
      await request<null>(this.#http, "PUT", blockPath(userId, blockedUserId));
    },

    /**
     * Remove `userId`'s block of `blockedUserId`. Conversations it froze stay frozen until
     * you make them active with `conversations.update`. Safe to repeat.
     */
    unblock: async (userId: string, blockedUserId: string): Promise<void> => {
      await request<null>(this.#http, "DELETE", blockPath(userId, blockedUserId));
    },
  };

  /**
   * Users' devices registered for pushes. Apps register their own with
   * `ChatClient.registerDevice`; these are for your backend, such as signing a user out
   * everywhere.
   */
  readonly devices = {
    /** A user's devices, the most recently seen first. */
    list: async (userId: string): Promise<Device[]> => {
      const { data } = await request<S["DeviceList"]>(
        this.#http,
        "GET",
        apiPath`/users/${userId}/devices`,
      );
      return data.data.map(toDevice);
    },

    /**
     * Register a device for a user, or refresh it. A token belongs to one device, so
     * registering it moves it here from any other user or device. `created` is false when
     * it refreshed the device. `backgroundSync` makes its message pushes wake the app on
     * iOS too; a registration without it turns it off.
     */
    register: async (d: {
      userId: string;
      deviceId: string;
      provider: string;
      token: string;
      backgroundSync?: boolean;
    }): Promise<Device & { created: boolean }> => {
      const { status, data } = await request<S["Device"]>(
        this.#http,
        "PUT",
        devicePath(d.userId, d.deviceId),
        toWireRegistration(d),
      );
      return { ...toDevice(data), created: status === 201 };
    },

    /** Stop pushes to a user's device. Safe to repeat. */
    delete: async (userId: string, deviceId: string): Promise<void> => {
      await request<null>(this.#http, "DELETE", devicePath(userId, deviceId));
    },

    /**
     * Send the device a sample message push, rendered as the user's real pushes are with
     * their real badge and no conversation, and return the provider's answer as a push log
     * entry. It may take about 30 s, or about 100 s with a retry; an invalid token removes
     * the device. A retry of a lost answer gets the first answer. A server that stops, or
     * fails with a 5xx, between the push and saving its answer stores no answer, so a
     * retry after it sends a second push.
     */
    testPush: async (
      userId: string,
      deviceId: string,
      opts?: WriteOptions,
    ): Promise<PushLogEntry> => {
      const { data } = await request<S["PushLogEntry"]>(
        this.#http,
        "POST",
        `${devicePath(userId, deviceId)}/test_push`,
        undefined,
        {
          ...keyed(opts),
          // PingSpan answers within about 32 s and its Edge API gives up at 45 s, so the
          // SDK waits longer than both, and retries once, so a call ends within about 100 s.
          minTimeoutMs: 50_000,
          maxRetries: 1,
        },
      );
      return toPushLogEntry(data);
    },
  };

  readonly pushSettings = {
    get: async (userId: string): Promise<PushSettings> => {
      const { data } = await request<S["PushSettings"]>(
        this.#http,
        "GET",
        apiPath`/users/${userId}/push_settings`,
      );
      return toPushSettings(data);
    },

    /** Change a user's push settings: the fields given, at least one; the rest keep their value. */
    update: async (
      userId: string,
      s: PushSettingsUpdate,
      opts?: WriteOptions,
    ): Promise<PushSettings> => {
      const body = fromPushSettingsUpdate(s);
      const { data } = await request<S["PushSettings"]>(
        this.#http,
        "PATCH",
        apiPath`/users/${userId}/push_settings`,
        body,
        keyed(opts),
      );
      return toPushSettings(data);
    },
  };

  /** Each user's presence settings. */
  readonly presenceSettings = {
    get: async (userId: string): Promise<PresenceSettings> => {
      const { data } = await request<S["PresenceSettings"]>(
        this.#http,
        "GET",
        apiPath`/users/${userId}/presence_settings`,
      );
      return toPresenceSettings(data);
    },

    /**
     * Change a user's presence settings. `invisible: true` shows the user offline to
     * everyone, with no last active time, 15 seconds after the change.
     */
    update: async (
      userId: string,
      s: { invisible?: boolean },
      opts?: WriteOptions,
    ): Promise<PresenceSettings> => {
      const body: S["UpdatePresenceSettingsRequest"] = { invisible: s.invisible };
      const { data } = await request<S["PresenceSettings"]>(
        this.#http,
        "PATCH",
        apiPath`/users/${userId}/presence_settings`,
        body,
        keyed(opts),
      );
      return toPresenceSettings(data);
    },
  };

  readonly conversations = {
    /**
     * Create or get the direct conversation between two users, or create a group. Same pair
     * (and key) returns the same direct conversation; with `expiresAt`, a future time, it
     * freezes then. Fails with `blocked` while either user blocks the other.
     *
     * A group has a `name` and 1 to 100 members. Each call creates a new group, unless its
     * `key` names one created before, which is returned as it is now. `createdBy`, one of
     * the members, starts as its owner, and the group is refused with `blocked` when they
     * and another member block each other. `history` (`joined` by default) says what
     * members added later see; `send` (`everyone` by default) who may send.
     */
    create: async (
      c:
        | {
            type: "direct";
            members: [string, string];
            /**
             * Starts it as a message request: the member named here starts `pending` and
             * sees it in their requests until they accept, decline, or send a message.
             */
            pending?: [string];
            /** Messages the conversation holds before a user send is refused, until the request is accepted (every message counts); 0 takes none from users. */
            requestMessageLimit?: number;
            key?: string;
            expiresAt?: string;
            metadata?: Record<string, unknown>;
          }
        | {
            type: "group";
            name: string;
            members: string[];
            createdBy?: string;
            history?: "joined" | "all";
            send?: "everyone" | "admins";
            key?: string;
            expiresAt?: string;
            metadata?: Record<string, unknown>;
          },
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const body: S["CreateConversationRequest"] = {
        type: c.type,
        members: c.members,
        key: c.key ?? null,
        expires_at: c.expiresAt ?? null,
        metadata: c.metadata ?? {},
      };
      if (c.type === "direct") {
        if (c.pending !== undefined) body.pending = c.pending;
        if (c.requestMessageLimit !== undefined) body.request_message_limit = c.requestMessageLimit;
      }
      if (c.type === "group") {
        body.name = c.name;
        if (c.createdBy !== undefined) body.created_by = c.createdBy;
        if (c.history !== undefined) body.history = c.history;
        if (c.send !== undefined) body.send = c.send;
      }
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "POST",
        "/conversations",
        body,
        keyed(opts),
      );
      return toConversation(data);
    },

    /** A conversation with every member's state and its latest message. */
    get: async (conversationId: string): Promise<Conversation> => {
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "GET",
        apiPath`/conversations/${conversationId}`,
      );
      return toConversation(data);
    },

    /**
     * Freeze, archive or reactivate a conversation, or change its expiry (null clears it)
     * or replace its metadata; rename a group or change its `history` or `send`. Fields left
     * out keep their value. Making a direct conversation `active` fails with `blocked`
     * while either member blocks the other, and any with `invalid_request` while its
     * expiry has passed; a deleted one fails with `conversation_deleted`, and a group's
     * fields on a direct conversation with `not_a_group`.
     */
    update: async (
      conversationId: string,
      u: {
        state?: "active" | "frozen" | "archived";
        expiresAt?: string | null;
        metadata?: Record<string, unknown>;
        name?: string;
        history?: "joined" | "all";
        send?: "everyone" | "admins";
      },
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const body: S["UpdateConversationRequest"] = {
        state: u.state,
        expires_at: u.expiresAt,
        metadata: u.metadata,
        name: u.name,
        history: u.history,
        send: u.send,
      };
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "PATCH",
        apiPath`/conversations/${conversationId}`,
        body,
        keyed(opts),
      );
      return toConversation(data);
    },

    /**
     * Add up to 100 users to a group, as `member`; users already in it are left as they
     * are, and users who left come back. They see the messages after the add with
     * `history` `joined` (the group's setting unless you pass one), or all of them with
     * `all`. Name the person who adds them in `addedBy`: the add then fails with `blocked`
     * when they and a user added block each other. A group has at most 100 members
     * (`group_full`).
     */
    addMembers: async (
      conversationId: string,
      a: { members: string[]; addedBy?: string; history?: "joined" | "all" },
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const body: S["AddMembersRequest"] = { members: a.members };
      if (a.addedBy !== undefined) body.added_by = a.addedBy;
      if (a.history !== undefined) body.history = a.history;
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/members`,
        body,
        keyed(opts),
      );
      return toConversation(data);
    },

    /**
     * Remove up to 100 users from a group. They keep reading what came before, get nothing
     * after and can no longer send; users not in the group are skipped.
     */
    removeMembers: async (
      conversationId: string,
      members: string[],
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/members/remove`,
        { members } satisfies S["RemoveMembersRequest"],
        keyed(opts),
      );
      return toConversation(data);
    },

    /**
     * Set the role (`owner`, `admin`, `member`) or the send override (`allow`, `deny`, or
     * null to follow the group's `send`) of up to 100 members of a group. Fields left out
     * keep their value; a user who is not in the group fails with `not_a_member`.
     */
    updateMembers: async (
      conversationId: string,
      u: {
        members: string[];
        role?: "owner" | "admin" | "member";
        send?: "allow" | "deny" | null;
      },
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const body: S["UpdateMembersRequest"] = { members: u.members };
      if (u.role !== undefined) body.role = u.role;
      if (u.send !== undefined) body.send = u.send;
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/members/update`,
        body,
        keyed(opts),
      );
      return toConversation(data);
    },

    /**
     * A page of a conversation's members: owners, then admins, then members. Pass
     * `nextCursor` back as `cursor` for the next page.
     */
    members: async (
      conversationId: string,
      q: { limit?: number; cursor?: string } = {},
    ): Promise<MemberPage> => {
      const { data } = await request<S["MemberPage"]>(
        this.#http,
        "GET",
        apiPath`/conversations/${conversationId}/members` + query(q),
      );
      return toMemberPage(data);
    },

    /** Every member of a conversation, for `for await`: `members` page after page. */
    allMembers: (conversationId: string, q: { limit?: number } = {}): AsyncGenerator<Member> =>
      eachItem(byCursor((cursor) => this.conversations.members(conversationId, { ...q, cursor }))),

    /**
     * Delete the conversation for every member. Their devices drop it at
     * once, and its messages are removed for good after 30 days. Creating a conversation
     * for the pair again, with the same key, starts a new one. A group left with no
     * members stays until you delete it. Safe to repeat.
     */
    delete: async (conversationId: string): Promise<void> => {
      await request<null>(this.#http, "DELETE", apiPath`/conversations/${conversationId}`);
    },

    /**
     * Accept the message request waiting for `userId`: the conversation moves to their
     * inbox, and the other member sees their receipts, typing and presence from then on.
     * It works on a request they declined too; accepting again changes nothing.
     */
    accept: async (
      conversationId: string,
      userId: string,
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/accept`,
        { user_id: userId } satisfies S["RequestAnswerRequest"],
        keyed(opts),
      );
      return toConversation(data);
    },

    /**
     * Decline the message request waiting for `userId`, without telling the sender: it
     * leaves their requests and their pushes stop, and your webhook endpoints get
     * `conversation.request_declined`. Fails with `not_a_request` when they accepted.
     */
    decline: async (
      conversationId: string,
      userId: string,
      opts?: WriteOptions,
    ): Promise<Conversation> => {
      const { data } = await request<S["Conversation"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/decline`,
        { user_id: userId } satisfies S["RequestAnswerRequest"],
        keyed(opts),
      );
      return toConversation(data);
    },

    /**
     * Mark the conversation read up to `seq` for `userId`, such as after they read it in
     * another of your surfaces: the same as their own read, so the other members get the
     * receipt and their devices clear its notifications. A seq before their read_seq
     * changes nothing. Returns their member state.
     */
    markRead: async (
      conversationId: string,
      userId: string,
      seq: number,
      opts?: WriteOptions,
    ): Promise<Member> => {
      const { data } = await request<S["Member"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/read`,
        { user_id: userId, seq } satisfies S["MarkReadRequest"],
        keyed(opts),
      );
      return toMember(data);
    },

    /**
     * Mark the conversation unread for `userId` from the message at `seq`, or from the
     * latest message when left out, as their own `markUnread()` does: their unread count
     * starts at the mark, their read receipt does not move and the other members hear
     * nothing. Their next read that reaches the mark clears it. Returns their member state.
     */
    markUnread: async (
      conversationId: string,
      userId: string,
      seq?: number,
      opts?: WriteOptions,
    ): Promise<Member> => {
      const body: S["MarkUnreadRequest"] = { user_id: userId };
      if (seq !== undefined) body.seq = seq;
      const { data } = await request<S["Member"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/unread`,
        body,
        keyed(opts),
      );
      return toMember(data);
    },

    /**
     * A user's conversations, by last activity, newest first: their inbox. Conversations
     * the user hid are left out unless `includeHidden` is true. `status` `pending` lists
     * the message requests waiting for them instead, and `declined` the ones they
     * declined. Pass `nextCursor` back as `cursor` for the next page.
     */
    list: async (
      userId: string,
      q: {
        limit?: number;
        cursor?: string;
        includeHidden?: boolean;
        status?: "accepted" | "pending" | "declined";
      } = {},
    ): Promise<ConversationPage> => {
      const { data } = await request<S["ConversationPage"]>(
        this.#http,
        "GET",
        apiPath`/users/${userId}/conversations` + query(q),
      );
      return toConversationPage(data);
    },

    /** A user's whole inbox, for `for await`: `list` page after page. */
    listAll: (
      userId: string,
      q: {
        limit?: number;
        includeHidden?: boolean;
        status?: "accepted" | "pending" | "declined";
      } = {},
    ): AsyncGenerator<Conversation> =>
      eachItem(byCursor((cursor) => this.conversations.list(userId, { ...q, cursor }))),
  };

  readonly messages = {
    /**
     * Send as a user. Idempotent by clientMessageId; one is generated if omitted. A
     * message has text, attachments or both, or a `customType` with its content in
     * `metadata`, such as an agent's `flight_options` card. `parentMessageId` makes it a reply to a
     * message of the conversation the sender can see. `mentionedUserIds` (up to 25
     * members) and `mentionAll` mention members; your server may mention everyone.
     * `silent` adds it to no unread count, `skipPush` sends no push for it, and
     * `skipLinkPreview` gives it no link preview.
     */
    send: async (
      conversationId: string,
      m: MessageContent<UploadedAttachmentInput> & {
        senderId: string;
        clientMessageId?: string;
        parentMessageId?: string;
        mentionedUserIds?: string[];
        mentionAll?: boolean;
        metadata?: Record<string, unknown>;
      } & DeliveryOptions,
    ): Promise<Message & { created: boolean }> => {
      const body: S["SendMessageRequest"] = {
        ...delivery(m),
        sender_id: m.senderId,
        client_message_id: m.clientMessageId ?? uuidv7(),
        metadata: m.metadata ?? {},
      };
      if (m.text !== undefined) body.text = m.text;
      if (m.attachments !== undefined) body.attachments = toWireAttachments(m.attachments);
      if (m.parentMessageId !== undefined) body.parent_message_id = m.parentMessageId;
      if (m.mentionedUserIds !== undefined) body.mentioned_user_ids = m.mentionedUserIds;
      if (m.mentionAll !== undefined) body.mention_all = m.mentionAll;
      if (m.customType !== undefined) body.custom_type = m.customType;
      return this.#send(conversationId, body, m.clientMessageId === undefined);
    },

    /**
     * Send a system message: a notice from your app, such as "You matched", that clients
     * show apart from what members write. Without `senderId` it has no sender and counts
     * as unread for every member; with one it is sent as that member. The pre-send hook
     * is not asked. `silent` adds it to no unread count, and `skipPush` sends no push for
     * it. Idempotent by clientMessageId; one is generated if omitted.
     */
    sendSystem: async (
      conversationId: string,
      m: {
        text: string;
        senderId?: string;
        clientMessageId?: string;
        metadata?: Record<string, unknown>;
      } & DeliveryOptions,
    ): Promise<Message & { created: boolean }> => {
      const body: S["SendMessageRequest"] = {
        ...delivery(m),
        type: "system",
        text: m.text,
        client_message_id: m.clientMessageId ?? uuidv7(),
        metadata: m.metadata ?? {},
      };
      if (m.senderId !== undefined) body.sender_id = m.senderId;
      return this.#send(conversationId, body, m.clientMessageId === undefined);
    },

    /** History, ascending by seq. */
    list: async (
      conversationId: string,
      q: { afterSeq?: number; beforeSeq?: number; limit?: number } = {},
    ): Promise<MessagePage> => {
      const { data } = await request<S["MessagePage"]>(
        this.#http,
        "GET",
        apiPath`/conversations/${conversationId}/messages` + query(q),
      );
      return toMessagePage(data);
    },

    /**
     * Every message after `afterSeq` (from the first when left out), ascending by seq, for
     * `for await`: `list` page after page.
     */
    listAll: (
      conversationId: string,
      q: { afterSeq?: number; limit?: number } = {},
    ): AsyncGenerator<Message> =>
      eachItem<Message, MessagePage>((page) => {
        if (page === null)
          return this.messages.list(conversationId, { ...q, afterSeq: q.afterSeq ?? 0 });
        const last = page.data.at(-1);
        return page.hasMore && last
          ? this.messages.list(conversationId, { ...q, afterSeq: last.seq })
          : null;
      }),

    /** One message, as it is now. */
    get: async (conversationId: string, messageId: string): Promise<Message> => {
      const { data } = await request<S["Message"]>(
        this.#http,
        "GET",
        apiPath`/conversations/${conversationId}/messages/${messageId}`,
      );
      return toMessage(data);
    },

    /**
     * The message's earlier content, oldest first: what it held before each edit and
     * before its delete, kept while the environment's `messageVersionsDays` is above 0,
     * each for that many days. For safety reviews; only your server reads them.
     */
    versions: async (conversationId: string, messageId: string): Promise<MessageVersion[]> => {
      const { data } = await request<S["MessageVersionList"]>(
        this.#http,
        "GET",
        apiPath`/conversations/${conversationId}/messages/${messageId}/versions`,
      );
      return data.data.map(toMessageVersion);
    },

    /**
     * The preview of an https page, as a composer shows it before the send.
     * PingSpan fetches the page, keeps what it read for 24 hours (1 hour when the page gave
     * nothing), and a send of the link within that time starts with the preview. Null when
     * the page gave nothing to show or could not be fetched, or the environment has link
     * previews off. A lookup that fetches the page and its image answers within about 15
     * seconds.
     */
    linkPreview: async (url: string): Promise<LinkPreview | null> => {
      const { data } = await request<S["LinkPreviewResult"]>(
        this.#http,
        "GET",
        `/link_preview${query({ url: lookupUrl(url) })}`,
      );
      return data.link_preview ? toLinkPreview(data.link_preview) : null;
    },

    /**
     * Removes a message's link preview for good: an edit no longer brings one back, and
     * the members' devices get `message.updated`. Removing a removed preview changes
     * nothing.
     */
    removeLinkPreview: async (conversationId: string, messageId: string): Promise<Message> => {
      const { data } = await request<S["Message"]>(
        this.#http,
        "DELETE",
        apiPath`/conversations/${conversationId}/messages/${messageId}/link_preview`,
      );
      return toMessage(data);
    },

    /**
     * Edits any message of a conversation that is not deleted, at any time, as a
     * moderation fix: its text, its metadata or both. The pre-send hook decides on the
     * edited message, and the members' devices get `message.updated`. An edit that
     * leaves the message as it is changes nothing, so repeating one is safe.
     */
    update: async (
      conversationId: string,
      messageId: string,
      e: MessageEdit,
      opts?: WriteOptions,
    ): Promise<Message> => {
      const { data } = await request<S["Message"]>(
        this.#http,
        "PATCH",
        apiPath`/conversations/${conversationId}/messages/${messageId}`,
        toWireEdit(e),
        keyed(opts),
      );
      return toMessage(data);
    },

    /**
     * Replaces the labels of one attachment of a message with `labels`, your app's own
     * names such as `nudity` or `unreviewed`, for your apps to blur, hide or warn about
     * the file; `[]` removes them. Use it when a check of the file finishes after the
     * send (the pre-send hook labels at the send with `attachment_labels`). It is not an
     * edit: no hook is asked and `editedAt` stays, and the members' devices get
     * `message.updated`. Setting the labels the file has changes nothing, so it is safe
     * to repeat. `ifVersion` applies it only while the message has that version.
     */
    setAttachmentLabels: async (
      conversationId: string,
      messageId: string,
      attachmentId: string,
      labels: string[],
      opts: { ifVersion?: number } = {},
    ): Promise<Message> => {
      const v = opts.ifVersion;
      if (v !== undefined && !(Number.isSafeInteger(v) && v >= 0))
        throw new ChatError(
          "ifVersion must be a message's version: a whole number, 0 or more.",
          "invalid_request",
          400,
        );
      const body: S["SetAttachmentLabelsRequest"] = { labels };
      const { data } = await request<S["Message"]>(
        this.#http,
        "PUT",
        apiPath`/conversations/${conversationId}/messages/${messageId}/attachments/${attachmentId}/labels`,
        body,
        opts.ifVersion === undefined ? {} : { headers: { "If-Match": `"${opts.ifVersion}"` } },
      );
      return toMessage(data);
    },

    /**
     * Reads the links of one attachment, for a file whose `view` withholds them from
     * members. The server opens no window and counts no open; a file released
     * after its report days answers an empty `url`.
     */
    openAttachment: async (
      conversationId: string,
      messageId: string,
      attachmentId: string,
    ): Promise<OpenedAttachment> => {
      const { data } = await request<S["OpenedAttachment"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/messages/${messageId}/attachments/${attachmentId}/views`,
      );
      return toOpenedAttachment(data);
    },

    /**
     * Deletes any message of a conversation that is not deleted, at any time, for
     * everyone: it becomes a tombstone with the same seq, its content erased. Deleting a
     * deleted message changes nothing. Resolves with the tombstone.
     */
    delete: async (conversationId: string, messageId: string): Promise<Message> => {
      const { data } = await request<S["Message"]>(
        this.#http,
        "DELETE",
        apiPath`/conversations/${conversationId}/messages/${messageId}`,
      );
      return toMessage(data);
    },

    /**
     * The change feed: each message whose latest change is after `afterVersion`, once, as
     * it is now, oldest change first.
     */
    events: async (
      conversationId: string,
      q: { afterVersion?: number; limit?: number } = {},
    ): Promise<ConversationEventPage> => {
      const { data } = await request<S["ConversationEventPage"]>(
        this.#http,
        "GET",
        apiPath`/conversations/${conversationId}/events` + query(q),
      );
      return toConversationEventPage(data);
    },
  };

  /** The replies `ai.reply` streams in this process, so a stop webhook can end them. */
  readonly #replies: RunningReplies = new Map();

  /**
   * AI replies: an agent, a user with kind `agent`, answers in a conversation
   * with text that streams to every member's device as the model writes it, and is stored
   * once as one message when it ends.
   */
  readonly ai = {
    /**
     * Streams `source`, a model's answer, into the conversation as a reply from the agent
     * `as`, and answers the reply once it ended. It starts the reply (idempotent by
     * `clientMessageId`), sends the text every 200 ms from the offset PingSpan holds, so a
     * retry never repeats text, sends the source's `status` events and re-sends the status
     * after 10 s of silence, so a slow model is not taken for a gone one, and finishes the
     * reply when the source ends.
     *
     * When a member or your server stops the reply, the source is aborted (pass the
     * function's signal to your model call) and the stopped reply is answered. A source that
     * throws sets status `error`, its reply is finished with the text so far, and its error
     * is thrown. `opts.signal` cancels: the reply is stopped and the call rejects with
     * `aborted`. Use `@pingspan/ai` to read AI SDK, OpenAI and Anthropic streams.
     *
     * @example
     * await chat.ai.reply(conversationId, (signal) =>
     *   fromAISDK(streamText({ model, prompt, abortSignal: signal })),
     * { as: "concierge", parentMessageId: question.id });
     */
    reply: (conversationId: string, source: ReplySource, opts: ReplyOptions): Promise<AiReply> =>
      streamReply(this.#http, this.#replies, conversationId, source, opts),

    /**
     * Ends the `ai.reply` this process is streaming for the `message.stream_stopped`
     * webhook `event`, at once, instead of at its next call: its source is aborted. Answers
     * false when this process streams no such reply, such as when another instance does;
     * that one learns of the stop from its next call.
     */
    handleStopped: (event: MessageStreamStoppedEvent): boolean => stopRunning(this.#replies, event),

    /** A reply as it is now: its text so far while it streams, its stored message once it ended. */
    get: (replyId: string): Promise<Reply> => getReply(this.#http, replyId),

    /**
     * Stops a streaming reply with the text it holds; your webhook endpoints get
     * `message.stream_stopped`. Idempotent with `idempotencyKey`.
     */
    stop: (replyId: string, opts?: WriteOptions): Promise<ReplyAnswer> =>
      endReply(this.#http, replyId, "stop", opts),
  };

  readonly hooks = {
    beforeSend: {
      /**
       * Create or replace the pre-send moderation hook. The first create returns the
       * `whsec_` secret that signs its requests, once; a replace keeps the secret. A
       * network failure is not retried: it fails with `outcome_unknown`, whose message
       * says how to recover.
       */
      put: async (h: {
        url: string;
        timeoutMs?: number;
        failMode?: FailMode;
        contextMessages?: number;
      }): Promise<BeforeSendHook & { secret?: string }> => {
        const body: S["PutBeforeSendHookRequest"] = {
          url: h.url,
          timeout_ms: h.timeoutMs ?? 300,
          fail_mode: h.failMode ?? "open",
          context_messages: h.contextMessages ?? 5,
        };
        // Not replayed: a replay of a create that committed would be a replace, which
        // never returns the secret.
        const { data } = await request<S["BeforeSendHook"] & { secret?: string }>(
          this.#http,
          "PUT",
          "/hooks/before_send",
          body,
          {
            retry: "answered",
            ifLost:
              "Call get() to see the hook. If it was created, its secret is not shown again: delete() it and put() again for a new one.",
          },
        );
        const hook = toBeforeSendHook(data);
        return data.secret === undefined ? hook : { ...hook, secret: data.secret };
      },

      /** The configured hook. Fails with not_found when there is none. */
      get: async (): Promise<BeforeSendHook> => {
        const { data } = await request<S["BeforeSendHook"]>(
          this.#http,
          "GET",
          "/hooks/before_send",
        );
        return toBeforeSendHook(data);
      },

      /**
       * Remove the hook: sends are stored without a moderation call from then on. Retried
       * like other requests; a retry that finds no hook after an attempt that may have
       * been applied (its answer was lost or was a 5xx) counts as done.
       */
      delete: async (): Promise<void> => {
        await request<null>(this.#http, "DELETE", "/hooks/before_send", undefined, {
          goneOnRetry: true,
        });
      },

      /**
       * Call the hook once with a sample message, built and checked as a send would be,
       * and report what it answered, with the ids its files had so labels can be matched
       * to them. A string is the sample's text. Nothing is stored. Never retried, so the
       * hook is called at most once.
       */
      test: async (
        sample: string | BeforeSendHookTestSample = {},
      ): Promise<BeforeSendHookTestResult> => {
        const { text, attachments, metadata } =
          typeof sample === "string" ? { text: sample } : sample;
        const { data } = await request<S["BeforeSendHookTestResult"]>(
          this.#http,
          "POST",
          "/hooks/before_send/test",
          { text, attachments: toWireAttachments(attachments), metadata },
          // Each attempt calls your hook, so a lost answer is reported, not repeated.
          {
            retry: "never",
            ifLost: "Your hook may have been called; call test() again for its answer.",
          },
        );
        return {
          ok: data.ok,
          attachmentIds: data.attachment_ids,
          decision: data.decision,
          error: data.error,
          status: data.status,
          latencyMs: data.latency_ms,
        };
      },
    },

    beforeDelete: {
      /**
       * Create or replace the pre-delete hook. The first create returns the
       * `whsec_` secret that signs its requests, once; a replace keeps the secret. A
       * network failure is not retried: it fails with `outcome_unknown`, whose message
       * says how to recover.
       */
      put: async (h: {
        url: string;
        timeoutMs?: number;
        failMode?: DeleteFailMode;
        secretKeyDeletes?: boolean;
        scheduledRemovals?: boolean;
      }): Promise<BeforeDeleteHook & { secret?: string }> => {
        const body: S["PutBeforeDeleteHookRequest"] = {
          url: h.url,
          timeout_ms: h.timeoutMs ?? 300,
          fail_mode: h.failMode ?? "open",
          secret_key_deletes: h.secretKeyDeletes ?? false,
          scheduled_removals: h.scheduledRemovals ?? false,
        };
        // Not replayed, like beforeSend.put: a replayed create would not return the secret.
        const { data } = await request<S["BeforeDeleteHook"] & { secret?: string }>(
          this.#http,
          "PUT",
          "/hooks/before_delete",
          body,
          {
            retry: "answered",
            ifLost:
              "Call get() to see the hook. If it was created, its secret is not shown again: delete() it and put() again for a new one.",
          },
        );
        const hook = toBeforeDeleteHook(data);
        return data.secret === undefined ? hook : { ...hook, secret: data.secret };
      },

      /** The configured hook. Fails with not_found when there is none. */
      get: async (): Promise<BeforeDeleteHook> => {
        const { data } = await request<S["BeforeDeleteHook"]>(
          this.#http,
          "GET",
          "/hooks/before_delete",
        );
        return toBeforeDeleteHook(data);
      },

      /**
       * Remove the hook: deletes go ahead without asking from then on. A retry that finds
       * no hook after an attempt that may have been applied counts as done.
       */
      delete: async (): Promise<void> => {
        await request<null>(this.#http, "DELETE", "/hooks/before_delete", undefined, {
          goneOnRetry: true,
        });
      },

      /**
       * Call the hook once with a sample delete of the given kind and report what it
       * answered. Nothing is deleted. Never retried, so the hook is called at most once.
       */
      test: async (kind: DeleteKind = "message"): Promise<BeforeDeleteHookTestResult> => {
        const { data } = await request<S["BeforeDeleteHookTestResult"]>(
          this.#http,
          "POST",
          "/hooks/before_delete/test",
          { kind },
          {
            retry: "never",
            ifLost: "Your hook may have been called; call test() again for its answer.",
          },
        );
        return {
          ok: data.ok,
          decision: data.decision,
          error: data.error,
          status: data.status,
          latencyMs: data.latency_ms,
        };
      },
    },
  };

  readonly webhookEndpoints = {
    /**
     * Add an endpoint that receives every event of the given types (all types if none)
     * that happens from now on. Returns the `whsec_` secret that signs them, once.
     */
    create: async (
      e: { url: string; events?: WebhookEventType[] },
      opts?: WriteOptions,
    ): Promise<WebhookEndpoint & { secret: string }> => {
      const body: S["CreateWebhookEndpointRequest"] = { url: e.url, events: e.events ?? [] };
      const { data } = await request<S["CreatedWebhookEndpoint"]>(
        this.#http,
        "POST",
        "/webhook_endpoints",
        body,
        keyed(opts),
      );
      return { ...toWebhookEndpoint(data), secret: data.secret };
    },

    list: async (): Promise<WebhookEndpoint[]> => {
      const { data } = await request<S["WebhookEndpointList"]>(
        this.#http,
        "GET",
        "/webhook_endpoints",
      );
      return data.data.map(toWebhookEndpoint);
    },

    /**
     * Change an endpoint; fields left out keep their value. Enabling an endpoint that
     * was disabled for failing resumes delivery where it stopped.
     */
    update: async (
      id: string,
      e: { url?: string; events?: WebhookEventType[]; enabled?: boolean },
      opts?: WriteOptions,
    ): Promise<WebhookEndpoint> => {
      // Field by field, like the other updates: a spread WebhookEndpoint carries fields
      // the API refuses.
      const body: S["UpdateWebhookEndpointRequest"] = {
        url: e.url,
        events: e.events,
        enabled: e.enabled,
      };
      const { data } = await request<S["WebhookEndpoint"]>(
        this.#http,
        "PATCH",
        apiPath`/webhook_endpoints/${id}`,
        body,
        keyed(opts),
      );
      return toWebhookEndpoint(data);
    },

    /** Remove an endpoint and its pending deliveries. */
    delete: async (id: string): Promise<void> => {
      await request<null>(this.#http, "DELETE", apiPath`/webhook_endpoints/${id}`, undefined, {
        goneOnRetry: true,
      });
    },

    /**
     * Send one signed sample event of `type` to an endpoint, enabled or not, and report
     * what it answered. Nothing is stored or retried. Answers within about 12 seconds.
     */
    test: async (id: string, type: WebhookEventType): Promise<WebhookEndpointTestResult> => {
      const body: S["TestWebhookEndpointRequest"] = { type };
      const { data } = await request<S["WebhookEndpointTestResult"]>(
        this.#http,
        "POST",
        apiPath`/webhook_endpoints/${id}/test`,
        body,
        // Each attempt sends a sample, so a lost answer is reported, not repeated. The
        // endpoint has 10 s to answer, so the SDK waits longer than PingSpan does.
        {
          retry: "never",
          minTimeoutMs: 15_000,
          ifLost: "The endpoint may have got the sample; call test() again for its answer.",
        },
      );
      return {
        ok: data.ok,
        eventId: data.event_id,
        status: data.status,
        error: data.error,
        latencyMs: data.latency_ms,
      };
    },
  };

  readonly reports = {
    /**
     * Report `input.reportedUserId` as `reporterId`, both members of the conversation, as
     * a user's own device does with `conversation.report()`. Use it for reports your app
     * collects itself. A repeat of the same report returns the stored one, so it is safe
     * to retry.
     */
    create: async (
      conversationId: string,
      reporterId: string,
      input: ReportInput,
      opts?: WriteOptions,
    ): Promise<Report> => {
      const { data } = await request<S["Report"]>(
        this.#http,
        "POST",
        apiPath`/conversations/${conversationId}/reports`,
        reportBody(input, reporterId),
        keyed(opts),
      );
      return toReport(data);
    },

    /** Reports, newest first; only those about `reportedUserId` when it is set. */
    list: async (
      q: { reportedUserId?: string; before?: string; limit?: number } = {},
    ): Promise<ReportPage> => {
      const { data } = await request<S["ReportPage"]>(this.#http, "GET", `/reports${query(q)}`);
      return { data: data.data.map(toReport), hasMore: data.has_more };
    },

    /** Every report, newest first, for `for await`: `list` page after page. */
    listAll: (q: { reportedUserId?: string; limit?: number } = {}): AsyncGenerator<Report> =>
      eachItem(byBefore((before) => this.reports.list({ ...q, before }))),
  };

  /**
   * The push log, kept 14 days: each decision a push made for a member's device and each
   * provider answer. Filter by user (and one of their devices) or by message to find why
   * a push did or did not arrive.
   */
  readonly pushLog = {
    /** Entries, newest first; `deviceId` needs `userId`. */
    list: async (
      q: {
        userId?: string;
        deviceId?: string;
        messageId?: string;
        before?: string;
        limit?: number;
      } = {},
    ): Promise<PushLogPage> => {
      const { data } = await request<S["PushLogPage"]>(this.#http, "GET", `/push_log${query(q)}`);
      return { data: data.data.map(toPushLogEntry), hasMore: data.has_more };
    },

    /** Every entry, newest first, for `for await`: `list` page after page. */
    listAll: (
      q: { userId?: string; deviceId?: string; messageId?: string; limit?: number } = {},
    ): AsyncGenerator<PushLogEntry> =>
      eachItem(byBefore((before) => this.pushLog.list({ ...q, before }))),
  };

  /**
   * The request log, kept 30 days: each REST request of the environment's secret keys,
   * user tokens and agents, and each socket frame that failed, with its status, error,
   * duration and caller, never its body. Find a failed call by the `requestId` of its
   * `ChatError`.
   */
  readonly requestLog = {
    /** Entries, newest first; `since` is an ISO 8601 time at most 30 days ago. */
    list: async (q: RequestLogFilter & { before?: string } = {}): Promise<RequestLogPage> => {
      const { data } = await request<S["RequestLogPage"]>(
        this.#http,
        "GET",
        `/request_log${query(q)}`,
      );
      return { data: data.data.map(toRequestLogEntry), hasMore: data.has_more };
    },

    /** Every entry, newest first, for `for await`: `list` page after page. */
    listAll: (q: RequestLogFilter = {}): AsyncGenerator<RequestLogEntry> =>
      eachItem(byBefore((before) => this.requestLog.list({ ...q, before }))),
  };

  readonly usage = {
    /**
     * Billable messages per `hour` or `day` (the default) from `from` up to `to`, both the
     * start of a UTC hour or day, as ISO 8601 strings: at most 168 hours or 92 days. A
     * message counts once it is stored; one the pre-send hook rejects never does.
     */
    get: async (q: { from: string; to: string; granularity?: "hour" | "day" }): Promise<Usage> => {
      const { data } = await request<S["Usage"]>(this.#http, "GET", `/usage${query(q)}`);
      return toUsage(data);
    },

    /**
     * Users active in the last 24 hours, 7 days and 30 days, from the latest hourly count:
     * a user is active when their client opened or closed a realtime connection.
     */
    activeUsers: async (): Promise<ActiveUsers> => {
      const { data } = await request<S["ActiveUsers"]>(this.#http, "GET", "/active_users");
      return toActiveUsers(data);
    },

    /**
     * The bytes of managed files the environment stores now, a test environment's own
     * 1 GB limit, and whether the organization's live uploads are paused at its plan's
     * storage limit.
     */
    storage: async (): Promise<Storage> => {
      const { data } = await request<S["Storage"]>(this.#http, "GET", "/storage");
      return toStorage(data);
    },
  };

  readonly webhookEvents = {
    /**
     * Events sent to your endpoints, newest first, with each delivery's state. `state`
     * lists only the events with a delivery that failed, or one still pending.
     */
    list: async (
      q: { before?: string; state?: "pending" | "failed"; limit?: number } = {},
    ): Promise<WebhookEventPage> => {
      const { data } = await request<S["WebhookEventPage"]>(
        this.#http,
        "GET",
        `/webhook_events${query(q)}`,
      );
      return { data: data.data.map(toWebhookEventRecord), hasMore: data.has_more };
    },

    /** Every event, newest first, for `for await`: `list` page after page. */
    listAll: (
      q: { state?: "pending" | "failed"; limit?: number } = {},
    ): AsyncGenerator<WebhookEventRecord> =>
      eachItem(byBefore((before) => this.webhookEvents.list({ ...q, before }))),

    /**
     * Deliver an event again to its endpoints, with a fresh retry window. It keeps its
     * place in its conversation's order.
     */
    replay: async (id: string, opts?: WriteOptions): Promise<WebhookEventRecord> => {
      const { data } = await request<S["WebhookEventRecord"]>(
        this.#http,
        "POST",
        apiPath`/webhook_events/${id}/replay`,
        undefined,
        keyed(opts),
      );
      return toWebhookEventRecord(data);
    },
  };

  readonly webhookListeners = {
    /**
     * A ticket that opens a webhook listener for a minute: a socket that gets every event
     * written in this environment while it is open, signed with a secret that stays the
     * same for this key or person. The command line's `pingspan listen` uses it. Needs a
     * secret key of full scope or a command line sign-in.
     */
    create: async (): Promise<WebhookListener> => {
      const { data } = await request<S["WebhookListener"]>(
        this.#http,
        "POST",
        "/webhook_listeners",
      );
      return toWebhookListener(data);
    },
  };

  readonly signingKeys = {
    /** The keys that verify your user tokens: the managed ones and those you registered. */
    list: async (): Promise<SigningKey[]> => {
      const { data } = await request<S["SigningKeyList"]>(this.#http, "GET", "/signing_keys");
      return data.data.map(toSigningKey);
    },

    /**
     * Register the public half of a P-256 key pair you hold, to sign user tokens on your
     * own server: ES256 JWTs with the key's `kid` in the header and `sub`, `tid`, `iat` and
     * `exp` claims. Registering a key again returns it with `created: false`.
     */
    register: async (
      publicKey: PublicJwk,
      opts?: WriteOptions,
    ): Promise<SigningKey & { created: boolean }> => {
      const body: S["RegisterSigningKeyRequest"] = {
        public_key: { kty: publicKey.kty, crv: publicKey.crv, x: publicKey.x, y: publicKey.y },
      };
      const { status, data } = await request<S["SigningKey"]>(
        this.#http,
        "POST",
        "/signing_keys",
        body,
        keyed(opts),
      );
      return { ...toSigningKey(data), created: status === 201 };
    },

    /**
     * Replace the managed key: a new one signs every token `tokens.create` mints from now
     * on, and the old one keeps verifying the tokens it signed until you delete it.
     */
    rotate: async (opts?: WriteOptions): Promise<SigningKey> => {
      const { data } = await request<S["SigningKey"]>(
        this.#http,
        "POST",
        "/signing_keys/rotate",
        undefined,
        keyed(opts),
      );
      return toSigningKey(data);
    },

    /**
     * Delete a registered key, or a retiring managed key. Tokens it signed stop working at
     * once on REST, and within 90 seconds on sockets: open ones close with 4001
     * `token_revoked`.
     */
    delete: async (kid: string): Promise<void> => {
      await request<null>(this.#http, "DELETE", apiPath`/signing_keys/${kid}`, undefined, {
        goneOnRetry: true,
      });
    },
  };

  readonly environment = {
    /** The environment this key belongs to: its id is the `tid` of your user tokens. */
    get: async (): Promise<Environment> => {
      const { data } = await request<S["Environment"]>(this.#http, "GET", "/environment");
      return toEnvironment(data);
    },

    /**
     * Change the environment's settings (needs a `full` key). Only the fields you pass
     * change; an empty `attachmentAllowedHosts` refuses every external attachment.
     */
    update: async (
      u: {
        /**
         * @deprecated Use the four fields below it. A number of seconds sets both modes to
         * `time_limit` and both time limits to it; 0 sets both modes to `off`. Refused
         * beside any of the four.
         */
        messageEditWindowSeconds?: number;
        messageEditMode?: MessageChangeMode;
        messageEditTimeLimitSeconds?: number;
        messageDeleteMode?: MessageChangeMode;
        messageDeleteTimeLimitSeconds?: number;
        attachmentAllowedHosts?: string[];
        attachmentMaxBytes?: number;
        attachmentLinkTtlSeconds?: number;
        reportRetentionDays?: number;
        viewPolicySenderAccess?: "member" | "full";
        viewPolicyReportDays?: number;
        mediaFilesRequireOwner?: boolean;
        messageVersionsDays?: number;
        deletedMessageFilesDays?: number;
        sendLimitPerMinute?: number;
        sendLimitPerDay?: number;
        presenceEnabled?: boolean;
        linkPreviews?: boolean;
        pushBadge?: "messages" | "conversations";
      },
      opts?: WriteOptions,
    ): Promise<Environment> => {
      const body: S["UpdateEnvironmentRequest"] = {
        message_edit_window_seconds: u.messageEditWindowSeconds,
        message_edit_mode: u.messageEditMode,
        message_edit_time_limit_seconds: u.messageEditTimeLimitSeconds,
        message_delete_mode: u.messageDeleteMode,
        message_delete_time_limit_seconds: u.messageDeleteTimeLimitSeconds,
        attachment_allowed_hosts: u.attachmentAllowedHosts,
        attachment_max_bytes: u.attachmentMaxBytes,
        attachment_link_ttl_seconds: u.attachmentLinkTtlSeconds,
        report_retention_days: u.reportRetentionDays,
        view_policy_sender_access: u.viewPolicySenderAccess,
        view_policy_report_days: u.viewPolicyReportDays,
        media_files_require_owner: u.mediaFilesRequireOwner,
        message_versions_days: u.messageVersionsDays,
        deleted_message_files_days: u.deletedMessageFilesDays,
        send_limit_per_minute: u.sendLimitPerMinute,
        send_limit_per_day: u.sendLimitPerDay,
        presence_enabled: u.presenceEnabled,
        link_previews: u.linkPreviews,
        push_badge: u.pushBadge,
      };
      const { data } = await request<S["Environment"]>(
        this.#http,
        "PATCH",
        "/environment",
        body,
        keyed(opts),
      );
      return toEnvironment(data);
    },
  };

  /**
   * Files uploaded to PingSpan's storage (managed attachments), to send in a
   * message as `attachments: [{ fileId }]`. A secret key's file belongs to no user: only a
   * send by your server attaches it. A file no message attaches within an hour is removed.
   */
  readonly files = {
    /**
     * Uploads a file in one call: declares it, puts its bytes straight to the store and
     * checks them. Answers it `ready`, with an image's preview made. Fails with
     * `file_too_large` over the environment's `attachmentMaxBytes`, and with
     * `storage_limit_reached` while the environment is at its storage limit.
     */
    upload: (input: UploadInput): Promise<ManagedFile> => uploadFile(this.#http, input),

    /**
     * The first of upload()'s three steps, for a client that puts the bytes itself: answers
     * the file with `upload`, a URL to PUT exactly `sizeBytes` bytes to, with its headers,
     * within 15 minutes. Then call complete().
     */
    create: (
      f: { name: string; contentType: string; sizeBytes: number },
      opts?: WriteOptions,
    ): Promise<NewFile> => createFile(this.#http, f, keyed(opts)),

    /**
     * Checks the bytes put at a created file's URL and makes it `ready`. Fails with
     * `file_not_uploaded` before the PUT, and `file_upload_mismatch` (the file is removed)
     * when the bytes are not the size or type declared. Completing a ready file answers it.
     */
    complete: (fileId: string, opts?: WriteOptions): Promise<ManagedFile> =>
      completeFile(this.#http, fileId, keyed(opts)),
  };

  /**
   * The environment's bucket for managed files. Without one, files go to
   * PingSpan's store. Connecting needs the Pro plan or higher.
   */
  readonly storageConnection = {
    /** The connected bucket. Fails with not_found while files go to PingSpan's store. */
    get: async (): Promise<StorageConnection> => {
      const { data } = await request<S["StorageConnection"]>(
        this.#http,
        "GET",
        "/storage_connection",
      );
      return toStorageConnection(data);
    },

    /** What the AWS role you create for an S3 bucket must trust. */
    roleTrust: async (): Promise<StorageRoleTrust> => {
      const { data } = await request<S["StorageRoleTrust"]>(
        this.#http,
        "GET",
        "/storage_connection/role_trust",
      );
      return toStorageRoleTrust(data);
    },

    /**
     * Send new files to your bucket, after PingSpan checks it can write, read and delete
     * there (422 `storage_check_failed` names a failed check). Connecting the same bucket
     * again rotates its key or role; another bucket retires the old one, which keeps its
     * files. `warnings` lists bucket settings you may not want, such as old versions kept.
     */
    connect: async (
      c: StorageConnectionInput,
    ): Promise<StorageConnection & { warnings: StorageWarning[] }> => {
      const { data } = await request<S["ConnectedStorage"]>(
        this.#http,
        "PUT",
        "/storage_connection",
        connectStorageBody(c),
        // PingSpan's checks of the bucket take up to 25 s and its Edge API gives up at
        // 30 s, so the SDK waits longer than both; connecting again only rotates the
        // same bucket's key or role, so one retry is safe.
        { minTimeoutMs: 35_000, maxRetries: 1 },
      );
      return toConnectedStorage(data);
    },

    /** Send new files to PingSpan's store again; files already in your bucket stay there. */
    disconnect: async (): Promise<void> => {
      await request<null>(this.#http, "DELETE", "/storage_connection");
    },
  };

  /**
   * The keys PingSpan signs your own Cloudflare Images and Stream files' links with, so
   * messages can attach them by id. PingSpan holds no token that writes to the
   * service, and calls it only to check keys with a `testKey`. Setting keys needs the Pro
   * plan or higher.
   */
  readonly mediaServices = {
    /** The media services the environment has keys for, without their secrets. */
    list: async (): Promise<MediaService[]> => {
      const { data } = await request<S["MediaServiceList"]>(this.#http, "GET", "/media_services");
      return data.data.map(toMediaService);
    },

    /** A media service's settings. Fails with not_found when it has no keys. */
    get: async (service: MediaServiceName): Promise<MediaService> => {
      const { data } = await request<S["MediaService"]>(
        this.#http,
        "GET",
        apiPath`/media_services/${service}`,
      );
      return toMediaService(data);
    },

    /**
     * Set a media service's keys, replacing any set before (a rotation: links signed
     * before work until they expire). Every server signs with them within a minute. With
     * `testKey`, PingSpan first fetches that file's signed links, and saves nothing when
     * the service refuses them (`media_service_check_failed`).
     */
    put: async (m: MediaServiceInput): Promise<MediaService> => {
      const { data } = await request<S["MediaService"]>(
        this.#http,
        "PUT",
        apiPath`/media_services/${m.service}`,
        mediaServiceBody(m),
        // The check fetches the test file up to three times, 8 s each, so the SDK waits
        // longer than that; saving the same keys again is safe, so one retry is too.
        // Without a test file the put is quick and keeps the client's retries.
        m.testKey === undefined ? {} : { minTimeoutMs: 35_000, maxRetries: 1 },
      );
      return toMediaService(data);
    },

    /**
     * Remove a media service's keys: sends naming it fail with
     * `media_service_not_configured`, and its files' `url` is empty until keys are set again.
     */
    delete: async (service: MediaServiceName): Promise<void> => {
      await request<null>(this.#http, "DELETE", apiPath`/media_services/${service}`, undefined, {
        goneOnRetry: true,
      });
    },
  };

  /**
   * Files in your own Cloudflare Images or Stream account: whether a message still uses
   * one, and their registration to the users who uploaded them.
   * With the environment's `mediaFilesRequireOwner` on, a user token's send may
   * name only a file registered to that user, once within 24 hours.
   */
  readonly mediaFiles = {
    /**
     * Whether a message or a report still uses a file, as of the call: check it before
     * deleting the file in Cloudflare, or after missed `attachment.released` events.
     */
    reference: async (storage: MediaServiceName, key: string): Promise<MediaReference> => {
      const q = new URLSearchParams({ storage, key });
      const { data } = await request<S["MediaReference"]>(
        this.#http,
        "GET",
        `/media_references?${q}`,
      );
      return {
        storage: data.storage,
        key: data.key,
        referenced: data.referenced,
        conversationId: data.conversation_id,
        messageId: data.message_id,
        heldUntil: data.held_until,
      };
    },

    /**
     * Register a file to the user who uploaded it, from your server once their upload
     * finishes, or with `state: "processing"` when you create a video's upload URL;
     * registering it again replaces the registration but keeps a ready or failed state.
     * Fails with not_found for an unknown user.
     */
    register: async (f: MediaFileInput): Promise<MediaFileRegistration> => {
      const { data } = await request<S["MediaFileRegistration"]>(
        this.#http,
        "POST",
        "/media_files",
        {
          storage: f.storage,
          key: f.key,
          owner_user_id: f.ownerUserId,
          state: f.state,
        } satisfies S["RegisterMediaFileRequest"],
      );
      return {
        storage: data.storage,
        key: data.key,
        ownerUserId: data.owner_user_id,
        state: data.state ?? "ready",
        registeredAt: data.registered_at,
        expiresAt: data.expires_at,
      };
    },

    /**
     * Mark a file registered or sent `processing` ready or failed, from your server when
     * Cloudflare reports it (Stream's `readyToStream` webhook, say). A message that
     * attaches it moves to its next version and its members get `message.updated` with
     * the signed links. A state changes once: the same state again is a no-op, another
     * fails with media_file_state_final.
     */
    setState: async (
      storage: MediaServiceName,
      key: string,
      state: "ready" | "failed",
    ): Promise<MediaFileState> => {
      const { data } = await request<S["MediaFileStateChange"]>(
        this.#http,
        "PUT",
        "/media_files/state",
        { storage, key, state } satisfies S["SetMediaFileStateRequest"],
      );
      return data.state;
    },
  };

  /** The environment's secret keys. Managing them needs a `full` key. */
  readonly apiKeys = {
    /** Every key of the environment, revoked ones included, without their secrets. */
    list: async (): Promise<ApiKey[]> => {
      const { data } = await request<S["ApiKeyList"]>(this.#http, "GET", "/api_keys");
      return data.data.map(toApiKey);
    },

    /**
     * Create a key. Its `secret` is in this answer only, so store it now; a retry with the
     * same idempotency key within 24 hours gets the same answer. An environment holds at
     * most two active keys of each scope.
     */
    create: async (
      k: { scope: ApiKeyScope; name?: string },
      opts?: WriteOptions,
    ): Promise<ApiKey & { secret: string }> => {
      const body: S["CreateApiKeyRequest"] = { scope: k.scope, name: k.name };
      const { data } = await request<S["CreatedApiKey"]>(
        this.#http,
        "POST",
        "/api_keys",
        body,
        keyed(opts),
      );
      return { ...toApiKey(data), secret: data.secret };
    },

    /**
     * Create a replacement for a key, with its scope and name. The old key keeps working
     * until you revoke it: deploy the new secret first, then revoke the old key.
     */
    rotate: async (keyId: string, opts?: WriteOptions): Promise<ApiKey & { secret: string }> => {
      const { data } = await request<S["CreatedApiKey"]>(
        this.#http,
        "POST",
        apiPath`/api_keys/${keyId}/rotate`,
        undefined,
        keyed(opts),
      );
      return { ...toApiKey(data), secret: data.secret };
    },

    /**
     * Revoke a key. It stops working within seconds on every server. An environment keeps
     * at least one active `full` key, so revoking the last one fails with `last_full_key`.
     */
    revoke: async (keyId: string, opts?: WriteOptions): Promise<ApiKey> => {
      const { data } = await request<S["ApiKey"]>(
        this.#http,
        "POST",
        apiPath`/api_keys/${keyId}/revoke`,
        undefined,
        keyed(opts),
      );
      return toApiKey(data);
    },
  };

  readonly pushProviders = {
    /**
     * Connect an app build to APNs (its .p8 key, key id, team id and bundle id) or to FCM
     * (its Firebase service account file). Devices name the provider they register with.
     */
    create: async (
      p:
        | {
            name: string;
            platform: "apns";
            apns: {
              keyId: string;
              teamId: string;
              bundleId: string;
              environment: S["ApnsEnvironment"];
              privateKey: string;
            };
          }
        | { name: string; platform: "fcm"; fcm: { serviceAccount: string } },
      opts?: WriteOptions,
    ): Promise<PushProvider> => {
      const body: S["CreatePushProviderRequest"] =
        p.platform === "apns"
          ? {
              name: p.name,
              platform: p.platform,
              apns: {
                key_id: p.apns.keyId,
                team_id: p.apns.teamId,
                bundle_id: p.apns.bundleId,
                environment: p.apns.environment,
                private_key: p.apns.privateKey,
              },
            }
          : { name: p.name, platform: p.platform, fcm: { service_account: p.fcm.serviceAccount } };
      const { data } = await request<S["PushProvider"]>(
        this.#http,
        "POST",
        "/push_providers",
        body,
        keyed(opts),
      );
      return toPushProvider(data);
    },

    list: async (): Promise<PushProvider[]> => {
      const { data } = await request<S["PushProviderList"]>(this.#http, "GET", "/push_providers");
      return data.data.map(toPushProvider);
    },

    get: async (name: string): Promise<PushProvider> => {
      const { data } = await request<S["PushProvider"]>(
        this.#http,
        "GET",
        apiPath`/push_providers/${name}`,
      );
      return toPushProvider(data);
    },

    /**
     * Change a provider's settings or replace its credentials; fields left out keep their
     * value. Send `apns` for an APNs provider and `fcm` for an FCM one.
     */
    update: async (
      name: string,
      p: {
        apns?: {
          keyId?: string;
          teamId?: string;
          bundleId?: string;
          environment?: S["ApnsEnvironment"];
          privateKey?: string;
        };
        fcm?: { serviceAccount: string };
      },
      opts?: WriteOptions,
    ): Promise<PushProvider> => {
      const body: S["UpdatePushProviderRequest"] = {
        apns: p.apns && {
          key_id: p.apns.keyId,
          team_id: p.apns.teamId,
          bundle_id: p.apns.bundleId,
          environment: p.apns.environment,
          private_key: p.apns.privateKey,
        },
        fcm: p.fcm && { service_account: p.fcm.serviceAccount },
      };
      const { data } = await request<S["PushProvider"]>(
        this.#http,
        "PATCH",
        apiPath`/push_providers/${name}`,
        body,
        keyed(opts),
      );
      return toPushProvider(data);
    },

    /** Remove a provider with its template overrides. */
    delete: async (name: string): Promise<void> => {
      await request<null>(this.#http, "DELETE", apiPath`/push_providers/${name}`, undefined, {
        goneOnRetry: true,
      });
    },
  };

  readonly pushTemplates = {
    list: async (): Promise<PushTemplate[]> => {
      const { data } = await request<S["PushTemplateList"]>(this.#http, "GET", "/push_templates");
      return data.data.map(toPushTemplate);
    },

    /**
     * Save the payload for a kind and platform: the environment's, or with `provider` an
     * override for that provider, and with `locale` the one for users of that language.
     * PingSpan checks it first and refuses one that cannot render with
     * `invalid_push_template`, and a 51st locale with `too_many_push_locales`.
     */
    put: async (t: {
      kind: PushTemplateKind;
      platform: PushPlatform;
      provider?: string;
      locale?: string;
      payload: Record<string, unknown>;
    }): Promise<PushTemplate> => {
      const { data } = await request<S["PushTemplate"]>(
        this.#http,
        "PUT",
        `${templatePath(t.kind, t.platform)}${query({ provider: t.provider, locale: t.locale })}`,
        { payload: t.payload },
      );
      return toPushTemplate(data);
    },

    /**
     * Remove a saved template; pushes fall back to the next one they try: for each
     * locale in the user's language chain, the provider's override, then the
     * environment's template; then the default.
     */
    delete: async (t: {
      kind: PushTemplateKind;
      platform: PushPlatform;
      provider?: string;
      locale?: string;
    }): Promise<void> => {
      await request<null>(
        this.#http,
        "DELETE",
        `${templatePath(t.kind, t.platform)}${query({ provider: t.provider, locale: t.locale })}`,
        undefined,
        { goneOnRetry: true },
      );
    },

    /**
     * Render a template with sample values: `payload` when given, else the one a push
     * would use for the kind, platform, provider and a user of `locale`.
     */
    preview: async (t: {
      kind: PushTemplateKind;
      platform: PushPlatform;
      provider?: string;
      locale?: string;
      payload?: Record<string, unknown>;
    }): Promise<PushTemplatePreview> => {
      const { data } = await request<S["PushTemplatePreview"]>(
        this.#http,
        "POST",
        "/push_templates/preview",
        {
          kind: t.kind,
          platform: t.platform,
          provider: t.provider,
          locale: t.locale,
          payload: t.payload,
        },
      );
      return {
        source: data.source,
        template: data.template,
        variables: data.variables,
        payload: data.payload,
      };
    },
  };

  readonly tokens = {
    /** Mint a short-lived user token for a device. Never send your API key to a device. */
    create: async (t: {
      userId: string;
      ttlSeconds?: number;
    }): Promise<{ token: string; expiresAt: string }> => {
      const { data } = await request<S["Token"]>(this.#http, "POST", "/tokens", {
        user_id: t.userId,
        ttl_seconds: t.ttlSeconds ?? 3600,
      });
      return { token: data.token, expiresAt: data.expires_at };
    },
  };
}

const templatePath = (kind: PushTemplateKind, platform: PushPlatform) =>
  apiPath`/push_templates/${kind}/${platform}`;

const devicePath = (userId: string, deviceId: string) =>
  apiPath`/users/${userId}/devices/${deviceId}`;

const blockPath = (userId: string, blockedUserId: string) =>
  apiPath`/users/${userId}/blocks/${blockedUserId}`;

export type {
  AgentState,
  AiReply,
  Reply,
  ReplyAnswer,
  ReplyChunk,
  ReplyFinishReason,
  ReplyOptions,
  ReplySource,
  ReplyStatus,
} from "./ai.js";
export {
  type CliAccount,
  type CliEnvironmentToken,
  type CliOrganization,
  type CliPlatform,
  type CliSession,
  type CliSignInStart,
  CommandLineSignIn,
  type CommandLineSignInOptions,
} from "./cli.js";
export { ChatError, type ChatErrorDetails, idempotencyRetryHint } from "./errors.js";
export type { UploadProgress } from "./http.js";
export type { PresenceSettings } from "./presence.js";
export type {
  ActiveUsers,
  ApiKey,
  ApiKeyScope,
  Attachment,
  AttachmentInput,
  AttachmentOpener,
  AttachmentView,
  BeforeDeleteHook,
  BeforeDeleteHookTestResult,
  BeforeSendHook,
  BeforeSendHookTestResult,
  BeforeSendHookTestSample,
  Conversation,
  ConversationEvent,
  ConversationEventPage,
  ConversationPage,
  DeleteFailMode,
  Device,
  Environment,
  ExternalAttachmentInput,
  FailMode,
  LinkPreview,
  LinkPreviewImage,
  ManagedAttachmentInput,
  MediaFileInput,
  MediaFileRegistration,
  MediaFileState,
  MediaReference,
  MediaService,
  MediaServiceAttachmentInput,
  MediaServiceInput,
  MediaServiceName,
  Member,
  MemberPage,
  Message,
  MessageChangeMode,
  MessageContent,
  MessageEdit,
  MessagePage,
  MessageVersion,
  OpenedAttachment,
  PublicJwk,
  PushLevel,
  PushLogEntry,
  PushLogPage,
  PushPlatform,
  PushProvider,
  PushSettings,
  PushSettingsUpdate,
  PushTemplate,
  PushTemplateKind,
  PushTemplatePreview,
  Reaction,
  ReactionChange,
  Report,
  ReportInput,
  ReportPage,
  RequestLogEntry,
  RequestLogPage,
  SigningKey,
  Storage,
  StorageConnection,
  StorageConnectionInput,
  StorageRoleTrust,
  StorageWarning,
  UploadedAttachmentInput,
  Usage,
  UsageBucket,
  UsageCounts,
  User,
  UserExportItem,
  UserExportPage,
  UserFlags,
  UserKind,
  ViewPolicy,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointTestResult,
  WebhookEventPage,
  WebhookEventRecord,
  WebhookEventType,
  WebhookListener,
  WriteOptions,
} from "./types.js";
export type { UnreadCounts } from "./unread.js";
export type { ManagedFile, NewFile, UploadInput } from "./upload.js";
export {
  type AttachmentClosedEvent,
  type AttachmentHeldEvent,
  type AttachmentOpenedEvent,
  type AttachmentReleasedEvent,
  assertWebhookSecret,
  type BeforeDeleteDecision,
  type BeforeDeleteEvent,
  type BeforeSendDecision,
  type BeforeSendEvent,
  beforeDeleteHandler,
  beforeSendHandler,
  type ConversationCreatedEvent,
  type ConversationDeletedEvent,
  type ConversationExpiredEvent,
  type ConversationRequestDeclinedEvent,
  type ConversationUpdatedEvent,
  type DeleteActor,
  type DeleteKind,
  type MessageCreatedEvent,
  type MessageDeletedEvent,
  type MessageStreamStoppedEvent,
  type MessageUpdatedEvent,
  type PushFailedEvent,
  type PushProviderFailingEvent,
  type ReactionAddedEvent,
  type ReactionRemovedEvent,
  type ReportCreatedEvent,
  type StorageFailingEvent,
  toBeforeDeleteEvent,
  toBeforeSendEvent,
  toWebhookEvent,
  type UserDeletedEvent,
  type VerifyOptions,
  verifyWebhook,
  verifyWebhookEvent,
  type WebhookEvent,
  type WebhookHeaders,
  WebhookVerificationError,
} from "./webhooks.js";
