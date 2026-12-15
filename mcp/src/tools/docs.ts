// Docs tools and resources. docs_get_openapi, errors_explain and the OpenAPI resource read
// the document bundled at build time, so they work offline and match the API version this
// server was built for; docs_search and docs_read read the published docs (src/docs.ts).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Docs, DocsError, type DocsFailure, MAX_PAGE_CHARS } from "../docs.js";
import { errorCatalog, openApiDocument, operations } from "../openapi.js";
import { failLocal, ok } from "../result.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;
const OPENAPI_URI = "pingspan://openapi.json";

// A docs failure as a tool error: fixed text (MCP-6), with the way forward. `index` is the
// configured docs' llms.txt, so the way forward names the host this server reads.
const docsFailures = (
  index: string,
): Record<DocsFailure, { code: string; message: string; fix: string }> => ({
  unavailable: {
    code: "docs_unavailable",
    message: "The docs could not be reached.",
    fix: `Retry in a minute, or read ${index} for every page.`,
  },
  rate_limited: {
    code: "docs_rate_limited",
    message: "Too many docs requests; the docs limit how many a client makes a minute.",
    fix: "Wait a minute before trying again, or use what you already found.",
  },
  not_found: {
    code: "docs_page_not_found",
    message: "No docs page has that path.",
    fix: `Use a url from docs_search, or find the page in ${index}.`,
  },
  unauthorized: {
    code: "docs_unavailable",
    message: "The docs refused this server's search key.",
    fix: `Tell the server's operator: DOCS_SEARCH_KEY must equal the docs Worker's MCP_SEARCH_KEY. Meanwhile read ${index} for every page.`,
  },
  invalid_response: {
    code: "docs_unavailable",
    message: "The docs answered with something other than search results.",
    fix: `Retry in a minute, or read ${index} for every page.`,
  },
});

const SearchResultSchema = z.object({
  title: z.string(),
  url: z.string(),
  markdown_url: z.string(),
  score: z.number(),
  passages: z.array(z.string()),
});

export function registerDocsTools(server: McpServer, docs: Docs): void {
  const index = docs.index.href;
  const failures = docsFailures(index);
  const docsFailure = (err: unknown) => {
    if (!(err instanceof DocsError)) throw err;
    const { code, message, fix } = failures[err.reason];
    return failLocal(code, message, fix);
  };

  server.registerTool(
    "docs_search",
    {
      title: "Search the docs",
      description:
        "Searches the PingSpan docs and returns the passages that answer a question, grouped by page, best first, each with the page's url. Use it before writing code against a feature you have not used, or when a call does not behave as you expected. Read a whole page with docs_read. Do not use it for one REST operation's fields (docs_get_openapi) or an error code (errors_explain). Example: {query: 'How do I verify webhook signatures?'}.",
      inputSchema: {
        query: z.string().trim().min(1).max(500).describe("A question or keywords."),
      },
      outputSchema: { query: z.string(), results: z.array(SearchResultSchema) },
      annotations: { ...READ, openWorldHint: true },
    },
    async (a) => {
      try {
        const answer = await docs.search(a.query);
        const pages = answer.results.length;
        return ok(
          pages === 0
            ? `No docs page matches; try other words, or read ${index}.`
            : `${pages} docs page${pages === 1 ? "" : "s"} match; read one whole with docs_read.`,
          { ...answer },
        );
      } catch (err) {
        return docsFailure(err);
      }
    },
  );

  server.registerTool(
    "docs_read",
    {
      title: "Read a docs page",
      description: `Returns one PingSpan docs page as Markdown, by its path or url (from docs_search or llms.txt). Use it to read a guide or reference page in full before following it. Pages longer than ${MAX_PAGE_CHARS.toLocaleString("en")} characters are cut, with truncated: true. Do not use it for pages outside the docs. Example: {path: '/docs/guides/webhooks/'}.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .max(512)
          .describe(
            "A docs path such as /docs/guides/webhooks/, or its full https://pingspan.dev URL.",
          ),
      },
      outputSchema: {
        url: z.string(),
        markdown_url: z.string(),
        markdown: z.string(),
        truncated: z.boolean(),
      },
      annotations: { ...READ, openWorldHint: true },
    },
    async (a) => {
      const page = docs.page(a.path);
      if (!page)
        return failLocal(
          "not_a_docs_page",
          "That path is not a page of the PingSpan docs.",
          "Pass a path under /docs/, such as /docs/guides/webhooks/, or a url from docs_search.",
        );
      try {
        const read = await docs.read(page);
        const title = /^# (.+)$/m.exec(read.markdown)?.[1] ?? read.url;
        return ok(`${title}${read.truncated ? " (cut short)" : ""}`, { ...read });
      } catch (err) {
        return docsFailure(err);
      }
    },
  );

  server.registerTool(
    "docs_get_openapi",
    {
      title: "Look up a REST operation",
      description: `Returns one REST operation by operationId: path, method, parameters, request body and responses, with every schema inline. Without operation_id, lists the operations. Use it to check exact fields, limits and status codes before writing API calls; the whole document is the resource ${OPENAPI_URI}. Do not use it for SDK usage; the SDK wraps these operations. Example: {operation_id: 'sendMessage'}.`,
      inputSchema: { operation_id: z.string().optional() },
      outputSchema: {
        operation_id: z.string().optional(),
        method: z.string().optional(),
        path: z.string().optional(),
        operation: z.record(z.string(), z.unknown()).optional(),
        operations: z
          .array(
            z.object({
              operation_id: z.string(),
              method: z.string(),
              path: z.string(),
              summary: z.string(),
            }),
          )
          .optional(),
        resource: z.string(),
      },
      annotations: READ,
    },
    (a) => {
      if (a.operation_id === undefined)
        return ok(`${operations.length} operations; pass one operation_id for its details.`, {
          operations: operations.map(({ operation_id, method, path, summary }) => ({
            operation_id,
            method,
            path,
            summary,
          })),
          resource: OPENAPI_URI,
        });
      const found = operations.find((o) => o.operation_id === a.operation_id);
      if (!found)
        return failLocal(
          "unknown_operation",
          "No operation has that operationId.",
          `Use one of: ${operations.map((o) => o.operation_id).join(", ")}.`,
        );
      const { summary, ...details } = found;
      return ok(`${found.method.toUpperCase()} ${found.path}: ${summary}`, {
        ...details,
        resource: OPENAPI_URI,
      });
    },
  );

  server.registerTool(
    "errors_explain",
    {
      title: "Explain an API error",
      description:
        "Explains an API error code: the HTTP statuses it comes with, whether a retry can succeed, the cause and the fix. Pass the code, or paste the error body (the JSON with error.code). Use it whenever a call fails and the fix is not obvious. Do not use it for SDK type errors. Example: {code: 'not_a_member'}.",
      inputSchema: {
        code: z.string().optional(),
        error_body: z.string().max(20_000).optional().describe("A pasted error response body."),
      },
      outputSchema: {
        code: z.string(),
        statuses: z.array(z.number().int()),
        retryable: z.boolean(),
        cause: z.string(),
        fix: z.string(),
        doc_url: z.string(),
      },
      annotations: READ,
    },
    (a) => {
      const code = a.code ?? codeFromBody(a.error_body);
      const entry = code === undefined ? undefined : errorCatalog.get(code);
      if (!entry)
        return failLocal(
          "unknown_error_code",
          code === undefined
            ? "Pass code, or an error_body that contains error.code."
            : "That code is not an API error code.",
          `Known codes: ${[...errorCatalog.keys()].join(", ")}.`,
        );
      return ok(`${entry.code} (HTTP ${entry.statuses.join(" or ")}): ${entry.fix}`, { ...entry });
    },
  );

  server.registerResource(
    "openapi",
    OPENAPI_URI,
    { title: "PingSpan OpenAPI 3.1 document", mimeType: "application/json" },
    (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "application/json", text: JSON.stringify(openApiDocument) },
      ],
    }),
  );
}

// An API error body, or the bare error object inside one.
const ErrorBodySchema = z.union([
  z.object({ error: z.object({ code: z.string() }) }).transform((b) => b.error.code),
  z.object({ code: z.string() }).transform((e) => e.code),
]);

/** error.code from a pasted error body, or undefined when it holds none. */
function codeFromBody(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return ErrorBodySchema.safeParse(parsed).data;
}
