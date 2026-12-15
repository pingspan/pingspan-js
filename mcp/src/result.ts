// Tool results in one shape (ADR-0004). The text names the environment, gives a one-line
// summary and carries the same data as compact JSON, for clients that pass only text to the
// model; a success also sets structuredContent. An error sets none: it would not match the
// tool's outputSchema, and clients validate structuredContent even on errors.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ChatError, idempotencyRetryHint } from "@pingspan/sdk/server";
import { errorCatalog } from "./openapi.js";

const ENV_LINE = "env: test";

export interface NextStep {
  tool: string;
  arguments: Record<string, unknown>;
  why: string;
}

const text = (summary: string, data: Record<string, unknown>) => ({
  type: "text" as const,
  text: `${ENV_LINE}\n${summary}\n${JSON.stringify(data)}`,
});

export function ok(summary: string, data: Record<string, unknown>): CallToolResult {
  return { content: [text(summary, data)], structuredContent: data };
}

interface ToolError {
  code: string;
  message: string;
  fix: string;
  status: number | null;
  request_id: string | null;
  doc_url: string | null;
  partial?: Record<string, unknown>;
  /**
   * The Idempotency-Key of a write that may have been applied, for a tool that takes an
   * `idempotency_key` argument: retry with it, not without.
   */
  idempotency_key?: string;
  untrusted_content?: { detail: string };
}

/**
 * A failure the agent can act on: the code, a fixed message, a one-line fix and where to
 * read more. Nothing here repeats caller input except `untrusted_content` (MCP-6).
 */
function fail(error: ToolError): CallToolResult {
  return { content: [text(`Error ${error.code}: ${error.message}`, { error })], isError: true };
}

/** A failure found by this server itself, before any API call. */
export const failLocal = (code: string, message: string, fix: string): CallToolResult =>
  fail({ code, message, fix, status: null, request_id: null, doc_url: null });

// Codes the SDK raises itself, before or instead of an API response.
const CLIENT_ERRORS: Record<string, { message: string; fix: string }> = {
  network_error: {
    message: "The API could not be reached, or its answer was lost, on every attempt.",
    fix: "Check that PINGSPAN_API_URL points at a running PingSpan API, then retry.",
  },
  invalid_response: {
    message: "The API's answer was not the JSON object it documents, so the result is unknown.",
    fix: "Check that PINGSPAN_API_URL points at the PingSpan API. The request may still have been applied; the tool's description says whether calling it again is safe.",
  },
  // files_upload's PUT of the bytes to the store's signed URL.
  upload_refused: {
    message:
      "The file store refused the upload: its signed URL expired, or the bytes were not the size or type declared.",
    fix: "Upload the file again; it gets a new URL.",
  },
  upload_failed: {
    message: "The file store failed on every attempt to put the bytes.",
    fix: "Upload the file again in a minute.",
  },
};

/** Tool-specific recovery advice, for a failure the code's own fix does not describe. */
export interface Recovery {
  /** Replaces the code's own fix. */
  fix?: string;
  /** What a tool that makes several writes had done when it stopped. */
  partial?: Record<string, unknown>;
  /**
   * Set by a tool with an `idempotency_key` argument, so its error names the key the SDK
   * sent when the call may have been applied (MCP-3). Other tools cannot take a key, so
   * naming one would only tell the agent to pass an argument the tool drops.
   */
  namesKey?: boolean;
}

/**
 * Maps an SDK ChatError to a tool error; anything else is a bug and is rethrown. The
 * message is fixed text for the code; the API's own message can repeat caller input, so
 * it goes under untrusted_content.detail.
 */
export function fromChatError(err: unknown, recovery?: Recovery): CallToolResult {
  if (!(err instanceof ChatError)) throw err;
  const known = errorCatalog.get(err.code);
  const client = CLIENT_ERRORS[err.code];
  return fail({
    code: err.code,
    message:
      known?.cause ?? client?.message ?? "The API returned an error this server does not know.",
    fix: recovery?.fix ?? known?.fix ?? client?.fix ?? unknownFix(err.status),
    status: err.status === 0 ? null : err.status,
    request_id: err.requestId,
    doc_url: err.docUrl ?? known?.doc_url ?? null,
    ...(recovery?.partial && { partial: recovery.partial }),
    ...(recovery?.namesKey &&
      err.idempotencyKey !== null && { idempotency_key: err.idempotencyKey }),
    untrusted_content: { detail: detail(err, recovery?.namesKey ?? false) },
  });
}

// A tool that cannot take a key leaves out the SDK's advice to retry with one.
function detail(err: ChatError, namesKey: boolean): string {
  const hint = err.idempotencyKey === null ? "" : idempotencyRetryHint(err.idempotencyKey);
  return !namesKey && hint !== "" && err.message.endsWith(hint)
    ? err.message.slice(0, -hint.length)
    : err.message;
}

/** Advice for a code outside the catalog, such as a proxy's answer, from its status alone. */
function unknownFix(status: number): string {
  if (status === 429) return "Too many requests: wait a few seconds before calling again.";
  if (status >= 500) return "Something in front of or inside the API failed; try again later.";
  return "The request was refused. Check the arguments against docs_get_openapi for this operation.";
}
