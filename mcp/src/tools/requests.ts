// request_log_list: a driving adapter over chat.requestLog (ADR-0004, ADR-0048). The log
// is read-only; nothing here writes.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChatServer, RequestLogEntry } from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber, specPattern } from "../openapi.js";
import { fromChatError, ok } from "../result.js";
import { UNTRUSTED, userId } from "./schemas.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;
const LIMIT = 20;

const requestId = z.string().regex(specPattern("RequestId"));
// Outputs take strings, not enums: PingSpan may add sources and caller types within v1
// (API-2), and an enum here would fail the tool's output for one this version does not list.
const entryOut = z.object({
  id: z.string().describe("The request id its answer carried."),
  created_at: z.string(),
  source: z.string().describe("http, socket, or a source added later."),
  method: z.string().nullable(),
  operation: z.string().nullable().describe("The operationId, such as sendMessage."),
  conversation_id: z.string().nullable(),
  status: z.number().int(),
  error_code: z.string().nullable(),
  duration_ms: z.number().int(),
  caller: z.string().describe("secret_key, user, agent, cli, or a type added later."),
  key_id: z.string().nullable(),
  user_id: z.string().nullable(),
  // An error's message and parameter can repeat the caller's input; a path (any path a
  // user token asked for, the spec's or not), a frame's type (any op a socket sent) and a
  // User-Agent and a command line's computer name are whatever the client sent.
  untrusted_content: z.object({
    path: z.string().nullable(),
    frame: z.string().nullable().describe("A failed socket frame's type, such as send."),
    error_message: z.string().nullable(),
    error_param: z.string().nullable(),
    user_agent: z.string().nullable(),
    computer: z.string().nullable().describe("The command line's computer, for caller cli."),
  }),
});

const toEntryOut = (e: RequestLogEntry): z.infer<typeof entryOut> => ({
  id: e.id,
  created_at: e.createdAt,
  source: e.source,
  method: e.method,
  operation: e.operation,
  conversation_id: e.conversationId,
  status: e.status,
  error_code: e.error?.code ?? null,
  duration_ms: e.durationMs,
  caller: e.caller.type,
  key_id: e.caller.key?.id ?? null,
  user_id: e.caller.userId,
  untrusted_content: {
    path: e.path,
    frame: e.frame,
    error_message: e.error?.message ?? null,
    error_param: e.error?.param ?? null,
    user_agent: e.userAgent,
    computer: e.caller.computer,
  },
});

export function registerRequestLogTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "request_log_list",
    {
      title: "Read the request log",
      description: `Returns up to ${LIMIT} request log entries, newest first: each REST call of the environment's keys, user tokens, agents and signed-in command lines, and each socket frame that failed, with status, error code and duration, kept 30 days. Use it to debug a failed call: pass the request_id its error carried, or outcome 'failed'. Pass next_before for older ones. Do not use it for pushes: use push_log_list. Example: {outcome: 'failed'}. ${UNTRUSTED}`,
      inputSchema: {
        request_id: requestId.optional().describe("Only this request, as its error carried it."),
        user_id: userId.optional().describe("Only the calls of this user's tokens and socket."),
        outcome: z.enum(["failed", "succeeded"]).optional(),
        source: z.enum(["http", "socket"]).optional(),
        operation: z
          .string()
          .min(specNumber("OperationId", "minLength"))
          .max(specNumber("OperationId", "maxLength"))
          .regex(specPattern("OperationId"))
          .optional()
          .describe("Only calls to this operationId, such as sendMessage."),
        caller: z.enum(["secret_key", "user", "agent", "cli"]).optional(),
        before: requestId.optional().describe("An entry id: only older entries."),
        limit: z.number().int().min(1).max(LIMIT).default(LIMIT),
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
        const page = await chat.requestLog.list({
          requestId: a.request_id,
          userId: a.user_id,
          outcome: a.outcome,
          source: a.source,
          operation: a.operation,
          caller: a.caller,
          before: a.before,
          limit: a.limit,
        });
        const last = page.data.at(-1);
        const n = page.data.length;
        return ok(`${n} request log ${n === 1 ? "entry" : "entries"}.`, {
          entries: page.data.map(toEntryOut),
          next_before: page.hasMore && last ? last.id : null,
        });
      } catch (err) {
        return fromChatError(err);
      }
    },
  );
}
