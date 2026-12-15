// The published docs, read over HTTP for docs_search and docs_read (ADR-0049): the one
// place tools use `fetch` instead of the SDK (MCP-2), because the docs are not part of the
// API the SDK wraps. Answers are validated with zod (TS-10) and every failure is a
// DocsError with a fixed reason; no message repeats what the docs host sent.
import { z } from "zod";

export const DEFAULT_DOCS_URL = "https://pingspan.dev/docs";
/** The longest page docs_read returns whole; the SDK reference's longest pages fit. */
export const MAX_PAGE_CHARS = 100_000;
const TIMEOUT_MS = 15_000;

export type DocsFailure =
  | "unavailable"
  | "rate_limited"
  | "not_found"
  | "invalid_response"
  | "unauthorized";

export class DocsError extends Error {
  override name = "DocsError";
  constructor(readonly reason: DocsFailure) {
    super(reason);
  }
}

const SearchAnswer = z.object({
  query: z.string(),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      markdown_url: z.string(),
      score: z.number(),
      passages: z.array(z.string()),
    }),
  ),
});
export type SearchAnswer = z.infer<typeof SearchAnswer>;

export interface Page {
  url: string;
  markdown_url: string;
  markdown: string;
  truncated: boolean;
}

export interface DocsOptions {
  /** The docs root, such as https://pingspan.dev/docs. */
  baseUrl?: string;
  /**
   * Sent as a bearer to the search URL by the hosted server, whose agents all search from
   * one address: the docs Worker gives it a limit of its own instead of one address's.
   */
  searchKey?: string;
  fetch?: typeof fetch;
}

export class Docs {
  readonly root: URL;
  readonly #searchKey: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: DocsOptions = {}) {
    this.root = new URL(`${(options.baseUrl ?? DEFAULT_DOCS_URL).replace(/\/$/, "")}/`);
    this.#searchKey = options.searchKey;
    this.#fetch = options.fetch ?? fetch;
  }

  async search(query: string): Promise<SearchAnswer> {
    const url = new URL(".well-known/search", this.root);
    url.searchParams.set("q", query);
    // A 404 here means the docs host has no search endpoint, not that a page is missing.
    const response = await this.#get(url, {
      Accept: "application/json",
      ...(this.#searchKey ? { Authorization: `Bearer ${this.#searchKey}` } : {}),
    }).catch((err: unknown) => {
      if (err instanceof DocsError && err.reason === "not_found")
        throw new DocsError("unavailable");
      throw err;
    });
    let body: string;
    try {
      body = await response.text();
    } catch {
      // The timeout, or the connection, can end the body after the status arrived.
      throw new DocsError("unavailable");
    }
    const parsed = SearchAnswer.safeParse(parseJson(body));
    if (!parsed.success) throw new DocsError("invalid_response");
    return parsed.data;
  }

  /** The Markdown of the docs page at `page`, a path under the root or a full docs URL. */
  async read(page: URL): Promise<Page> {
    const markdownUrl = this.twin(page);
    // No key goes with a page, so a 401 is the host failing, not this server's key.
    const response = await this.#get(markdownUrl, { Accept: "text/markdown" }).catch(
      (err: unknown) => {
        if (err instanceof DocsError && err.reason === "unauthorized")
          throw new DocsError("unavailable");
        throw err;
      },
    );
    let text: string;
    try {
      text = await response.text();
    } catch {
      // The timeout, or the connection, can end the body after the status arrived.
      throw new DocsError("unavailable");
    }
    let end = Math.min(text.length, MAX_PAGE_CHARS);
    // Never split a surrogate pair: half an emoji is not valid text.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    return {
      url: page.href,
      markdown_url: markdownUrl.href,
      markdown: text.slice(0, end),
      truncated: text.length > end,
    };
  }

  /** The docs' llms.txt, which lists every page. */
  get index(): URL {
    return new URL("llms.txt", this.root);
  }

  /** The docs page `input` names, or undefined when it names none under the root. */
  page(input: string): URL | undefined {
    let url: URL;
    try {
      url = new URL(input, this.root.origin);
    } catch {
      return undefined;
    }
    url.search = "";
    url.hash = "";
    url.username = "";
    url.password = "";
    const root = this.root.pathname.replace(/\/$/, "");
    // The docs Worker answers searches with the published docs' URLs, whatever host it
    // runs on: a page there is the same page under this root.
    const published = new URL(`${DEFAULT_DOCS_URL}/`);
    const publishedRoot = published.pathname.replace(/\/$/, "");
    if (
      url.origin === published.origin &&
      url.origin !== this.root.origin &&
      (url.pathname === publishedRoot || url.pathname.startsWith(`${publishedRoot}/`))
    )
      url = new URL(`${root}${url.pathname.slice(publishedRoot.length)}`, this.root.origin);
    const inside = url.pathname === root || url.pathname.startsWith(`${root}/`);
    if (
      url.origin !== this.root.origin ||
      !inside ||
      /(^|\/)\.\.?(\/|$)/.test(input) ||
      // An encoded slash or backslash could climb out of the root on a host that decodes it.
      /%2f|%5c/i.test(url.pathname)
    )
      return undefined;
    return url;
  }

  /** A page's Markdown twin: its URL plus .md; the root's is llms.txt; a .md or .txt as is. */
  twin(page: URL): URL {
    if (/\.(md|txt)$/.test(page.pathname)) return page;
    const path = page.pathname.replace(/\/$/, "");
    if (`${path}/` === this.root.pathname) return new URL("llms.txt", this.root);
    return new URL(`${path}.md`, page);
  }

  async #get(url: URL, headers: Record<string, string>): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new DocsError("unavailable");
    }
    if (response.ok) return response;
    if (response.status === 404) throw new DocsError("not_found");
    if (response.status === 429) throw new DocsError("rate_limited");
    if (response.status === 401) throw new DocsError("unauthorized");
    throw new DocsError("unavailable");
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
