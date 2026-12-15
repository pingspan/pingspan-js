// push_templates_list, push_templates_preview, devices_list, devices_test_push, push_log_list,
// push_settings_get and push_settings_update: driving adapters over chat.pushTemplates,
// chat.devices, chat.pushLog and chat.pushSettings (ADR-0004, ADR-0018). Saving templates and providers
// and registering or removing devices are left to the tenant's own server and app (MCP-3:
// no deletes); a test push removes a device only as a real push would, when its token is dead.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChatServer, PushLogEntry, PushSettings } from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber, specPattern } from "../openapi.js";
import { failLocal, fromChatError, ok } from "../result.js";
import { idempotencyKey, jsonObjectIn, UNTRUSTED, userId, WRITE } from "./schemas.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;
const LOG_LIMIT = 20;

const kind = z
  .enum(["message", "message_hidden", "message_request"])
  .describe(
    "message, message_hidden for a recipient who hides previews, or message_request for a message request they have not accepted.",
  );
const platform = z.enum(["apns", "fcm"]);
// Outputs take strings, not enums: PingSpan may add kinds, platforms and sources within v1
// (API-2), and an enum here would fail the tool's output for one this version does not list.
const kindOut = z
  .string()
  .describe("message, message_hidden, message_request, or a kind added later.");
const platformOut = z.string().describe("apns, fcm, or a platform added later.");
const json = z.record(z.string(), z.unknown());
const locale = z
  .string()
  .max(specNumber("Locale", "maxLength"))
  .regex(specPattern("Locale"))
  .describe("A BCP 47 language tag in canonical case, such as en, pt-BR or zh-Hant.");
// notify is a string, not an enum, for a level added later (API-2).
const settingsOut = {
  user_id: z.string(),
  hide_previews: z.boolean(),
  notify: z.string().describe("all, mentions, none, or a level added later."),
  message_requests: z.boolean(),
  paused_until: z.string().nullable(),
  locale: z.string().nullable().describe("The user's language, or null."),
};
const toSettingsOut = (
  userId: string,
  s: PushSettings,
): z.infer<z.ZodObject<typeof settingsOut>> => ({
  user_id: userId,
  hide_previews: s.hidePreviews,
  notify: s.notify,
  message_requests: s.messageRequests,
  paused_until: s.pausedUntil,
  locale: s.locale,
});
const LEVELS = new Map([
  ["all", "pushes for every message"],
  ["mentions", "pushes for mentions only"],
  ["none", "no message pushes"],
]);
const describeSettings = (userId: string, s: PushSettings): string =>
  [
    `${userId} gets ${LEVELS.get(s.notify) ?? `pushes at level ${s.notify}`}`,
    `${s.messageRequests ? "and" : "but not"} pushes for message requests`,
    `${s.hidePreviews ? "hides" : "shows"} previews`,
    s.locale ? `language ${s.locale}` : "no language",
    // A pause already past pauses nothing, though the settings still hold its time.
    s.pausedUntil === null || Date.parse(s.pausedUntil) <= Date.now()
      ? "and is not paused."
      : `and is paused until ${s.pausedUntil}.`,
  ].join(", ");
const deviceId = z
  .string()
  .min(specNumber("DeviceId", "minLength"))
  .max(specNumber("DeviceId", "maxLength"))
  .regex(specPattern("DeviceId"));
const entryOut = z.object({
  id: z.string(),
  kind: z.string().describe("message, test, read (a read's silent push), or one added later."),
  message_id: z.string().nullable().describe("null for a test push or a read's."),
  user_id: z.string().nullable(),
  device_id: z.string(),
  provider: z.string(),
  attempt: z.number().int(),
  outcome: z
    .string()
    .describe(
      "sending, sent, skipped, retrying, dropped, rejected, invalid_token, or one added later.",
    ),
  latency_ms: z.number().int().nullable(),
  locale: z
    .string()
    .nullable()
    .describe("The language of the template the push used, or null for one without."),
  created_at: z.string(),
  // A provider's answer can repeat the app's own payload.
  untrusted_content: z.object({ reason: z.string().nullable() }),
});

const toEntryOut = (e: PushLogEntry): z.infer<typeof entryOut> => ({
  id: e.id,
  kind: e.kind,
  message_id: e.messageId,
  user_id: e.userId,
  device_id: e.deviceId,
  provider: e.provider,
  attempt: e.attempt,
  outcome: e.outcome,
  latency_ms: e.latencyMs,
  locale: e.locale,
  created_at: e.createdAt,
  untrusted_content: { reason: e.reason },
});

export function registerPushTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "push_templates_list",
    {
      title: "List saved push templates",
      description:
        "Lists the environment's saved push notification templates: one per kind and platform, plus overrides for single push providers, each optionally for one language (locale; a user gets the template of their language, then its base language such as pt for pt-BR, then the one without a language). Use it to see what notifications look like before changing the app's templates; a slot with none uses the built-in default. Do not use it to render one: use push_templates_preview. Example: {}. " +
        UNTRUSTED,
      inputSchema: {},
      outputSchema: {
        templates: z.array(
          z.object({
            kind: kindOut,
            platform: platformOut,
            provider: z.string().nullable(),
            locale: z.string().nullable(),
            updated_at: z.string(),
            untrusted_content: z.object({ payload: json }),
          }),
        ),
      },
      annotations: READ,
    },
    async () => {
      try {
        const templates = await chat.pushTemplates.list();
        return ok(`${templates.length} saved push templates.`, {
          templates: templates.map((t) => ({
            kind: t.kind,
            platform: t.platform,
            provider: t.provider,
            locale: t.locale,
            updated_at: t.updatedAt,
            untrusted_content: { payload: t.payload },
          })),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "push_templates_preview",
    {
      title: "Render a push template with sample values",
      description:
        "Renders a push payload with sample values, as a device would get it: the payload given, else the template a push of that kind, platform and provider would use for a user of the locale given. Use it to check a template before the tenant's server saves it; a template that cannot render fails with invalid_push_template and the field at fault. It saves nothing. Do not use it to list saved templates: use push_templates_list. Example: {kind: 'message', platform: 'apns', payload: {aps: {alert: {body: '{{sender.name}}: {{message.preview}}'}}}}. " +
        UNTRUSTED,
      inputSchema: {
        kind,
        platform,
        provider: z
          .string()
          .regex(specPattern("PushProviderName"))
          .optional()
          .describe("A push provider's name, to preview its override."),
        locale: locale
          .optional()
          .describe("A user's language, to preview the template that user would get."),
        payload: jsonObjectIn(specNumber("PreviewPushTemplateRequest", "payload", "x-max-bytes"))
          .optional()
          .describe("A template to try; left out, the saved one is used."),
      },
      outputSchema: {
        source: z
          .string()
          .describe("Which template was rendered: request, provider, environment or default."),
        untrusted_content: z.object({
          template: json.describe("The rendered template as written, to start a new one from."),
          variables: json,
          payload: json,
        }),
      },
      annotations: READ,
    },
    async (a) => {
      try {
        const p = await chat.pushTemplates.preview(a);
        return ok(`Rendered the ${p.source} template.`, {
          source: p.source,
          untrusted_content: { template: p.template, variables: p.variables, payload: p.payload },
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "devices_list",
    {
      title: "List a user's push devices",
      description:
        "Lists the devices a user's app registered for push notifications, the most recently seen first, with the push provider and platform each registered with and whether its message pushes wake the app on iOS (background_sync). Use it to see why a user gets no pushes: no device, an old last_seen_at (a device unseen for 60 days is removed) or the wrong provider. Device tokens are left out. Do not use it to stop pushes to a device: the tenant's server removes it. Example: {user_id: 'alice'}.",
      inputSchema: { user_id: userId },
      outputSchema: {
        devices: z.array(
          z.object({
            id: z.string(),
            provider: z.string(),
            platform: platformOut,
            background_sync: z.boolean(),
            created_at: z.string(),
            last_seen_at: z.string(),
          }),
        ),
      },
      annotations: READ,
    },
    async (a) => {
      try {
        const devices = await chat.devices.list(a.user_id);
        return ok(`${a.user_id} has ${devices.length} devices.`, {
          devices: devices.map((d) => ({
            id: d.id,
            provider: d.provider,
            platform: d.platform,
            background_sync: d.backgroundSync,
            created_at: d.createdAt,
            last_seen_at: d.lastSeenAt,
          })),
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "devices_test_push",
    {
      title: "Send a test push to a device",
      description: `Sends one of a user's devices a sample push, rendered from the app's template with the user's real badge, and returns the provider's answer as a push log entry. Use it to check a push provider or a device's token. It can take 100 s; a token the provider no longer knows removes the device. To retry after a timeout without a second push, repeat your idempotency_key, or the error's. Do not use it to message a user: use messages_send. Example: {user_id: 'alice', device_id: 'phone-1', idempotency_key: '<new UUID>'}. ${UNTRUSTED}`,
      inputSchema: { user_id: userId, device_id: deviceId, idempotency_key: idempotencyKey },
      outputSchema: { entry: entryOut },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (a) => {
      try {
        const entry = await chat.devices.testPush(a.user_id, a.device_id, {
          idempotencyKey: a.idempotency_key,
        });
        return ok(testPushSummary(entry.outcome), { entry: toEntryOut(entry) });
      } catch (err) {
        return fromChatError(err, { namesKey: true });
      }
    },
  );

  server.registerTool(
    "push_log_list",
    {
      title: "Read the push log",
      description: `Returns up to ${LOG_LIMIT} push log entries, newest first: for each member device, whether a message's push was sent, skipped (reason says why) or failed (reason is the provider's answer), kept 14 days. Use it to find why a user's push did or did not arrive: pass user_id (and device_id), or message_id. Pass next_before for older ones. It sends nothing. Do not use it to see which devices a user has now: use devices_list. Example: {user_id: 'alice'}. ${UNTRUSTED}`,
      inputSchema: {
        user_id: userId.optional(),
        device_id: deviceId.optional().describe("One of user_id's devices; needs user_id."),
        message_id: z.string().regex(/^msg_/).optional(),
        before: z.string().regex(/^psh_/).optional().describe("An entry id: only older entries."),
        limit: z.number().int().min(1).max(LOG_LIMIT).default(LOG_LIMIT),
      },
      outputSchema: {
        entries: z.array(entryOut),
        next_before: z
          .string()
          .nullable()
          .describe("Pass as before for the next page, or null at the end."),
      },
      annotations: READ,
    },
    async (a) => {
      try {
        const page = await chat.pushLog.list({
          userId: a.user_id,
          deviceId: a.device_id,
          messageId: a.message_id,
          before: a.before,
          limit: a.limit,
        });
        const last = page.data.at(-1);
        return ok(`${page.data.length} push log entries.`, {
          entries: page.data.map(toEntryOut),
          next_before: page.hasMore && last ? last.id : null,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "push_settings_get",
    {
      title: "Read a user's push settings",
      description:
        "Reads which pushes reach a user in every conversation: notify (all, mentions or none; a member's notify on one conversation wins), message_requests (pushes of unaccepted requests), paused_until (no message pushes until then), hide_previews (the message_hidden template) and locale (the language whose templates pushes use). Use it to see why a user gets no pushes, or pushes without the message or in the wrong language. Do not use it to change them: use push_settings_update. Example: {user_id: 'alice'}.",
      inputSchema: { user_id: userId },
      outputSchema: settingsOut,
      annotations: READ,
    },
    async (a) => {
      try {
        const s = await chat.pushSettings.get(a.user_id);
        return ok(describeSettings(a.user_id, s), toSettingsOut(a.user_id, s));
      } catch (err) {
        return fromChatError(err);
      }
    },
  );

  server.registerTool(
    "push_settings_update",
    {
      title: "Change a user's push settings",
      description:
        "Changes which pushes reach a user in every conversation and returns the settings; fields left out keep their value (at least one). notify: all, mentions or none. message_requests: false turns off pushes of requests. paused_until: ISO time to pause message pushes until, null ends it. hide_previews: use the message_hidden template. locale: the user's language, picking its templates (null clears it). Repeating it is safe. Do not use it to silence one conversation: mute it. Example: {user_id: 'alice', notify: 'none'}.",
      inputSchema: {
        user_id: userId,
        hide_previews: z.boolean().optional(),
        notify: z.enum(["all", "mentions", "none"]).optional(),
        message_requests: z.boolean().optional(),
        paused_until: z.iso
          .datetime({ offset: true })
          .max(specNumber("UpdatePushSettingsRequest", "paused_until", "maxLength"))
          .nullable()
          .optional(),
        locale: locale.nullable().optional(),
      },
      outputSchema: settingsOut,
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const { user_id: _, ...settings } = a;
      if (Object.values(settings).every((v) => v === undefined))
        return failLocal(
          "invalid_request",
          "Changing push settings needs at least one setting.",
          "Pass notify, message_requests, paused_until, hide_previews or locale.",
        );
      try {
        const s = await chat.pushSettings.update(a.user_id, {
          hidePreviews: a.hide_previews,
          locale: a.locale,
          notify: a.notify,
          messageRequests: a.message_requests,
          pausedUntil: a.paused_until,
        });
        return ok(`Now ${describeSettings(a.user_id, s)}`, toSettingsOut(a.user_id, s));
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
}

// What each test push outcome means, with the next step. A test push is never retried, so
// it does not end at `retrying`; an outcome added later gets the last line (API-2).
const TEST_PUSH_SUMMARIES = new Map<string, string>([
  ["sent", "The provider took the test push; check that it shows on the device."],
  [
    "skipped",
    "The test push was not sent: the user is deactivated, so their devices get no pushes.",
  ],
  [
    "dropped",
    "The provider did not take the test push in time or asked to try later; send it again in a minute.",
  ],
  [
    "rejected",
    "The provider refused the test push; fix the provider's settings or the template as the reason says, then send it again.",
  ],
  [
    "invalid_token",
    "The provider no longer knows the device's token, so the device was removed; register it again from the app.",
  ],
]);

function testPushSummary(outcome: string): string {
  return (
    TEST_PUSH_SUMMARIES.get(outcome) ??
    "The test push got an answer this server does not describe; see the entry's outcome and reason."
  );
}
