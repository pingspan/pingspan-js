// Mappers for the server-only resources (keys, environments, webhooks, push, usage, user
// exports). They live apart from types.ts, which client.ts imports, so app bundles do not
// carry them.
import type { components } from "./gen/openapi.js";
import {
  type ActiveUsers,
  type ApiKey,
  type BeforeDeleteHook,
  type BeforeSendHook,
  type Environment,
  type MediaService,
  type MediaServiceInput,
  type PushLogEntry,
  type PushProvider,
  type PushTemplate,
  type RequestLogEntry,
  type SigningKey,
  type Storage,
  type StorageConnection,
  type StorageConnectionInput,
  type StorageRoleTrust,
  type StorageWarning,
  toAttachment,
  toMessageVersion,
  type Usage,
  type UsageCounts,
  type User,
  type UserExportItem,
  type UserExportPage,
  type WebhookEndpoint,
  type WebhookEventRecord,
  type WebhookListener,
  type WireUser,
} from "./types.js";

type S = components["schemas"];

const toUserExportItem = (i: S["UserExportItem"]): UserExportItem | null => {
  switch (i.type) {
    case "conversation":
      return {
        type: i.type,
        conversationId: i.conversation_id,
        state: i.state,
        otherMemberIds: i.other_member_ids,
        joinedAt: i.joined_at,
        leftAt: i.left_at,
        createdAt: i.created_at,
      };
    case "message":
      return {
        type: i.type,
        messageId: i.message_id,
        conversationId: i.conversation_id,
        text: i.text,
        attachments: i.attachments.map(toAttachment),
        parentMessageId: i.parent_message_id,
        metadata: i.metadata,
        mentionedUserIds: i.mentioned_user_ids,
        mentionAll: i.mention_all,
        createdAt: i.created_at,
        editedAt: i.edited_at,
      };
    case "reaction":
      return {
        type: i.type,
        conversationId: i.conversation_id,
        messageId: i.message_id,
        kind: i.kind,
        createdAt: i.created_at,
      };
    case "report":
      return {
        type: i.type,
        reportId: i.report_id,
        conversationId: i.conversation_id,
        reportedUserId: i.reported_user_id,
        messageId: i.message_id,
        reason: i.reason,
        note: i.note,
        createdAt: i.created_at,
      };
    case "block":
      return { type: i.type, blockedUserId: i.blocked_user_id, createdAt: i.created_at };
    case "message_version":
      return { type: i.type, conversationId: i.conversation_id, ...toMessageVersion(i) };
    default:
      return null;
  }
};

export const toUserExportPage = (p: S["UserExportPage"]): UserExportPage => ({
  data: p.data.map(toUserExportItem).filter((i) => i !== null),
  nextCursor: p.next_cursor,
});

export const toUser = (u: WireUser): User => ({
  id: u.id,
  kind: u.kind,
  name: u.name,
  imageUrl: u.image_url,
  metadata: u.metadata,
  flags: { shadowBanned: u.flags.shadow_banned, deactivated: u.flags.deactivated },
  createdAt: u.created_at,
  updatedAt: u.updated_at,
  lastActiveAt: u.last_active_at,
});

export const toBeforeSendHook = (h: S["BeforeSendHook"]): BeforeSendHook => ({
  url: h.url,
  timeoutMs: h.timeout_ms,
  failMode: h.fail_mode,
  contextMessages: h.context_messages,
  createdAt: h.created_at,
  updatedAt: h.updated_at,
});

export const toBeforeDeleteHook = (h: S["BeforeDeleteHook"]): BeforeDeleteHook => ({
  url: h.url,
  timeoutMs: h.timeout_ms,
  failMode: h.fail_mode,
  secretKeyDeletes: h.secret_key_deletes,
  scheduledRemovals: h.scheduled_removals,
  createdAt: h.created_at,
  updatedAt: h.updated_at,
});

export const toWebhookEndpoint = (e: S["WebhookEndpoint"]): WebhookEndpoint => ({
  id: e.id,
  url: e.url,
  events: e.events,
  enabled: e.enabled,
  disabledReason: e.disabled_reason,
  failingSince: e.failing_since,
  createdAt: e.created_at,
  updatedAt: e.updated_at,
});

export const toWebhookListener = (l: S["WebhookListener"]): WebhookListener => ({
  url: l.url,
  ticket: l.ticket,
  secret: l.secret,
  expiresIn: l.expires_in,
});

export const toWebhookEventRecord = (e: S["WebhookEventRecord"]): WebhookEventRecord => ({
  id: e.id,
  type: e.type,
  createdAt: e.created_at,
  data: e.data,
  deliveries: e.deliveries.map((d) => ({
    endpointId: d.endpoint_id,
    state: d.state,
    attempts: d.attempts,
    nextAttemptAt: d.next_attempt_at,
    lastStatus: d.last_status,
    lastError: d.last_error,
    deliveredAt: d.delivered_at,
  })),
});

export const toSigningKey = (k: S["SigningKey"]): SigningKey => ({
  kid: k.kid,
  type: k.type,
  status: k.status,
  publicKey: k.public_key,
  createdAt: k.created_at,
});

export const toEnvironment = (e: S["Environment"]): Environment => ({
  id: e.id,
  mode: e.mode,
  messageEditWindowSeconds: e.message_edit_window_seconds,
  messageEditMode: e.message_edit_mode,
  messageEditTimeLimitSeconds: e.message_edit_time_limit_seconds,
  messageDeleteMode: e.message_delete_mode,
  messageDeleteTimeLimitSeconds: e.message_delete_time_limit_seconds,
  attachmentAllowedHosts: e.attachment_allowed_hosts,
  attachmentMaxBytes: e.attachment_max_bytes,
  attachmentLinkTtlSeconds: e.attachment_link_ttl_seconds,
  reportRetentionDays: e.report_retention_days,
  viewPolicySenderAccess: e.view_policy_sender_access,
  viewPolicyReportDays: e.view_policy_report_days,
  mediaFilesRequireOwner: e.media_files_require_owner,
  messageVersionsDays: e.message_versions_days,
  deletedMessageFilesDays: e.deleted_message_files_days,
  sendLimitPerMinute: e.send_limit_per_minute,
  sendLimitPerDay: e.send_limit_per_day,
  sendsPaused: e.sends_paused,
  presenceEnabled: e.presence_enabled,
  linkPreviews: e.link_previews,
  pushBadge: e.push_badge,
  historyDays: e.history_days,
  webhookEndpointLimit: e.webhook_endpoint_limit,
});

export const toStorageConnection = (c: S["StorageConnection"]): StorageConnection => ({
  store: c.store,
  bucket: c.bucket,
  accountId: c.account_id,
  jurisdiction: c.jurisdiction,
  region: c.region,
  accessKeyId: c.access_key_id,
  roleArn: c.role_arn,
  state: c.state,
  failingReason: c.failing_reason,
  failingSince: c.failing_since,
  connectedAt: c.connected_at,
});

export const toConnectedStorage = (
  c: S["ConnectedStorage"],
): StorageConnection & { warnings: StorageWarning[] } => ({
  ...toStorageConnection(c),
  warnings: c.warnings.map((w) => ({ code: w.code, message: w.message })),
});

export const toStorageRoleTrust = (t: S["StorageRoleTrust"]): StorageRoleTrust => ({
  awsPrincipal: t.aws_principal,
  externalId: t.external_id,
});

export const connectStorageBody = (c: StorageConnectionInput): S["ConnectStorageRequest"] => {
  switch (c.store) {
    case "s3":
      return {
        store: "s3",
        region: c.region,
        bucket: c.bucket,
        role_arn: c.roleArn,
        browser_origin: c.browserOrigin,
      };
    case "r2":
      return {
        store: "r2",
        account_id: c.accountId,
        jurisdiction: c.jurisdiction ?? "default",
        bucket: c.bucket,
        access_key_id: c.accessKeyId,
        secret_access_key: c.secretAccessKey,
        browser_origin: c.browserOrigin,
      };
    case "gcs":
      return {
        store: "gcs",
        bucket: c.bucket,
        access_key_id: c.accessKeyId,
        secret_access_key: c.secretAccessKey,
        browser_origin: c.browserOrigin,
      };
  }
};

export const toApiKey = (k: S["ApiKey"]): ApiKey => ({
  id: k.id,
  scope: k.scope,
  name: k.name,
  last4: k.last4,
  status: k.status,
  createdAt: k.created_at,
  revokedAt: k.revoked_at,
  lastUsedAt: k.last_used_at,
});

export const toPushProvider = (p: S["PushProvider"]): PushProvider => ({
  name: p.name,
  platform: p.platform,
  apns: p.apns && {
    keyId: p.apns.key_id,
    teamId: p.apns.team_id,
    bundleId: p.apns.bundle_id,
    environment: p.apns.environment,
  },
  fcm: p.fcm && { projectId: p.fcm.project_id, clientEmail: p.fcm.client_email },
  createdAt: p.created_at,
  updatedAt: p.updated_at,
});

export const toPushTemplate = (t: S["PushTemplate"]): PushTemplate => ({
  kind: t.kind,
  platform: t.platform,
  provider: t.provider,
  locale: t.locale,
  payload: t.payload,
  createdAt: t.created_at,
  updatedAt: t.updated_at,
});

export const toPushLogEntry = (e: S["PushLogEntry"]): PushLogEntry => ({
  id: e.id,
  kind: e.kind,
  conversationId: e.conversation_id,
  messageId: e.message_id,
  userId: e.user_id,
  deviceId: e.device_id,
  provider: e.provider,
  attempt: e.attempt,
  outcome: e.outcome,
  reason: e.reason,
  latencyMs: e.latency_ms,
  locale: e.locale,
  createdAt: e.created_at,
});

const toUsageCounts = (c: S["UsageCounts"]): UsageCounts => ({
  messages: c.messages,
  conversations: c.conversations,
});

export const toUsage = (u: S["Usage"]): Usage => ({
  granularity: u.granularity,
  from: u.from,
  to: u.to,
  totals: toUsageCounts(u.totals),
  data: u.data.map((b) => ({ start: b.start, ...toUsageCounts(b) })),
});

export const toActiveUsers = (a: S["ActiveUsers"]): ActiveUsers => ({
  countedAt: a.counted_at,
  last24Hours: a.last_24_hours,
  last7Days: a.last_7_days,
  last30Days: a.last_30_days,
});

export const toStorage = (s: S["Storage"]): Storage => ({
  storedBytes: s.stored_bytes,
  storageLimitBytes: s.storage_limit_bytes,
  uploadsPaused: s.uploads_paused,
});

export const toRequestLogEntry = (e: S["RequestLogEntry"]): RequestLogEntry => ({
  id: e.id,
  createdAt: e.created_at,
  source: e.source,
  method: e.method,
  path: e.path,
  operation: e.operation,
  frame: e.frame,
  conversationId: e.conversation_id,
  status: e.status,
  error: e.error,
  durationMs: e.duration_ms,
  caller: {
    type: e.caller.type,
    key: e.caller.key,
    userId: e.caller.user_id,
    computer: e.caller.computer,
  },
  userAgent: e.user_agent,
});

export const toMediaService = (m: S["MediaService"]): MediaService => ({
  service: m.service,
  cloudflareImages: m.cloudflare_images && {
    accountHash: m.cloudflare_images.account_hash,
    variant: m.cloudflare_images.variant,
    thumbnailVariant: m.cloudflare_images.thumbnail_variant,
    variants: m.cloudflare_images.variants,
    deliveryBaseUrl: m.cloudflare_images.delivery_base_url,
  },
  cloudflareStream: m.cloudflare_stream && {
    customerCode: m.cloudflare_stream.customer_code,
    keyId: m.cloudflare_stream.key_id,
  },
  createdAt: m.created_at,
  updatedAt: m.updated_at,
});

export const mediaServiceBody = (m: MediaServiceInput): S["PutMediaServiceRequest"] => ({
  ...serviceKeys(m),
  ...(m.testKey === undefined ? {} : { test_key: m.testKey }),
});

const serviceKeys = (m: MediaServiceInput): S["PutMediaServiceRequest"] =>
  m.service === "cloudflare_images"
    ? {
        cloudflare_images: {
          account_hash: m.accountHash,
          signing_key: m.signingKey,
          variant: m.variant,
          thumbnail_variant: m.thumbnailVariant ?? null,
          ...(m.variants === undefined ? {} : { variants: m.variants }),
          ...(m.deliveryBaseUrl === undefined ? {} : { delivery_base_url: m.deliveryBaseUrl }),
        },
      }
    : {
        cloudflare_stream: {
          customer_code: m.customerCode,
          key_id: m.keyId,
          private_key: m.privateKey,
        },
      };
