// reports_list: a driving adapter over chat.reports (ADR-0004).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChatServer, Report } from "@pingspan/sdk/server";
import { z } from "zod";
import { fromChatError, ok } from "../result.js";
import { messageData, messageOut, UNTRUSTED, userId } from "./schemas.js";

const LIST_LIMIT = 10;

const reportOut = z.object({
  id: z.string(),
  conversation_id: z.string(),
  reporter_id: z.string(),
  reporter_deleted: z
    .boolean()
    .describe("The reporter was deleted since; reporter_id may now name a new user."),
  reported_user_id: z.string(),
  reported_user_deleted: z
    .boolean()
    .describe("The reported user was deleted since; reported_user_id may now name a new user."),
  message_id: z.string().nullable(),
  created_at: z.string(),
  message: messageOut.nullable(),
  context_size: z
    .number()
    .int()
    .describe(
      "How many messages before the reported one the report keeps; listReports returns them.",
    ),
  untrusted_content: z.object({ reason: z.string(), note: z.string().nullable() }),
});

const reportData = (r: Report): z.infer<typeof reportOut> => ({
  id: r.id,
  conversation_id: r.conversationId,
  reporter_id: r.reporterId,
  reporter_deleted: r.reporterDeleted,
  reported_user_id: r.reportedUserId,
  reported_user_deleted: r.reportedUserDeleted,
  message_id: r.messageId,
  created_at: r.createdAt,
  message: r.message && messageData(r.message),
  context_size: r.context.length,
  untrusted_content: { reason: r.reason, note: r.note },
});

export function registerReportTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "reports_list",
    {
      title: "List user reports",
      description: `Returns up to ${LIST_LIMIT} reports users made of each other, newest first, each with the reported message as the reporter saw it and how many messages before it the report keeps. Use it to check a report flow end to end, or what was reported about one user (reported_user_id). Pass next_before to read older ones. It does not make reports. Example: {reported_user_id: 'alice'}. ${UNTRUSTED}`,
      inputSchema: {
        reported_user_id: userId.optional(),
        before: z.string().regex(/^rpt_/).optional().describe("A report id: only older reports."),
        limit: z.number().int().min(1).max(LIST_LIMIT).default(LIST_LIMIT),
      },
      outputSchema: {
        reports: z.array(reportOut),
        next_before: z
          .string()
          .nullable()
          .describe("Pass as before for the next page, or null at the end."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      try {
        const page = await chat.reports.list({
          reportedUserId: a.reported_user_id,
          before: a.before,
          limit: a.limit,
        });
        const next = page.hasMore ? (page.data.at(-1)?.id ?? null) : null;
        return ok(`${page.data.length} reports; has_more ${page.hasMore}.`, {
          reports: page.data.map(reportData),
          next_before: next,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
}
