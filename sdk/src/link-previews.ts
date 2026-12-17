// Link previews for a composer: the preview of the first https link of the text
// being written, looked up once the user pauses, so the message shows it at the send.
// PingSpan fetches the page; the device only asks PingSpan.

import { ChatError } from "./errors.js";
import { type ReadableState, State } from "./state.js";
import { type LinkPreview, renewDueAt } from "./types.js";

/** How long a link must stay in the composer before it is looked up. */
const LOOKUP_DELAY_MS = 500;
/** The most links kept that no composer follows; the oldest go first. */
const MAX_KEPT = 50;
/** How long PingSpan keeps a page that gave nothing before it reads it again. */
const NOTHING_KEPT_MS = 60 * 60_000;

/**
 * Where the lookup of one link stands: `waiting` while the user may still be
 * typing it, `loading` while PingSpan reads the page, `ready` with the preview (null when
 * the page gave nothing to show, or link previews are off), `error` when the lookup
 * failed, such as `rate_limited` past 60 lookups a minute. A failed lookup is not retried
 * on its own: the next follow of the link looks it up again, as when the text changes or
 * the composer opens again.
 */
export type LinkPreviewLookup =
  | { status: "waiting" }
  | { status: "loading" }
  | { status: "ready"; preview: LinkPreview | null }
  | { status: "error"; error: ChatError };

/** `follow`: a composer shows the link; `due`: it stayed; `answered`; `failed`; `dropped`. */
type LookupEvent = "follow" | "due" | "answered" | "failed" | "dropped";

/** The lookup statuses each event moves to; an event missing from a row changes nothing. */
const transitions: Record<
  LinkPreviewLookup["status"] | "none",
  Partial<Record<LookupEvent, LinkPreviewLookup["status"] | "none">>
> = {
  none: { follow: "waiting" },
  waiting: { due: "loading", dropped: "none" },
  loading: { answered: "ready", failed: "error" },
  ready: { follow: "waiting", dropped: "none" },
  error: { follow: "waiting", dropped: "none" },
};

/** A lookup was given an event its status does not take: a bug in the SDK. */
class LookupTransitionError extends Error {
  constructor(status: string, event: string) {
    super(`A ${status} link preview lookup does not take ${event}.`);
    this.name = "LookupTransitionError";
  }
}

/** @internal The lookup status after `event`; throws when `status` does not take it. */
export function lookupTransition(
  status: LinkPreviewLookup["status"] | "none",
  event: LookupEvent,
): LinkPreviewLookup["status"] | "none" {
  const next = transitions[status][event];
  if (next === undefined) throw new LookupTransitionError(status, event);
  return next;
}

interface Entry {
  lookup: LinkPreviewLookup;
  followers: number;
  timer?: ReturnType<typeof setTimeout>;
  /** When the lookup was answered, in milliseconds since the epoch. */
  answeredAt?: number;
}

/**
 * The link previews of the links composers show. Follow the first https link of the text
 * (`firstLink`) while the composer shows it: after {@link LOOKUP_DELAY_MS} without an
 * unfollow, PingSpan is asked for its preview, which `state` then holds. PingSpan keeps
 * what it read for 24 hours, so the send that follows starts with the same preview.
 */
export class LinkPreviews {
  readonly #lookUp: (url: string) => Promise<LinkPreview | null>;
  readonly #entries = new Map<string, Entry>();
  readonly #state: State<ReadonlyMap<string, LinkPreviewLookup>>;
  /** Set by stop(): no lookup starts from then on. */
  #stopped = false;

  /** @internal */
  constructor(lookUp: (url: string) => Promise<LinkPreview | null>) {
    this.#lookUp = lookUp;
    this.#state = new State(
      () => new Map([...this.#entries].map(([url, e]) => [url, e.lookup] as const)),
    );
  }

  /** Each link's lookup, by the link as followed. A link never followed is absent. */
  get state(): ReadableState<ReadonlyMap<string, LinkPreviewLookup>> {
    return this.#state;
  }

  /**
   * Shows `url` in a composer: it is looked up once it stayed {@link LOOKUP_DELAY_MS},
   * unless a preview of it is held whose image link still works. Returns the function
   * that stops following it; a link no one follows before its lookup starts is dropped.
   */
  follow(url: string): () => void {
    // Signed out: a composer still on screen looks nothing up with the old user's token.
    if (this.#stopped) return () => undefined;
    let entry = this.#entries.get(url);
    if (entry === undefined) {
      lookupTransition("none", "follow");
      entry = { lookup: { status: "waiting" }, followers: 0 };
      this.#entries.set(url, entry);
      this.#wait(url, entry);
    } else if (this.#stale(entry)) {
      this.#move(entry, "follow", { status: "waiting" });
      this.#wait(url, entry);
    }
    const followed = entry;
    followed.followers++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      followed.followers--;
      // stop() may have dropped it already: the link's entry may be another one by now.
      if (
        followed.followers === 0 &&
        followed.lookup.status === "waiting" &&
        this.#entries.get(url) === followed
      ) {
        clearTimeout(followed.timer);
        this.#drop(url, followed);
      }
    };
  }

  /**
   * @internal The user signed out: a lookup not yet started never starts, so no request
   * goes out with their token after the sign-out.
   */
  stop() {
    this.#stopped = true;
    for (const [url, entry] of this.#entries)
      if (entry.lookup.status === "waiting") {
        clearTimeout(entry.timer);
        this.#drop(url, entry);
      }
  }

  /**
   * Whether a follow looks the link up again: it failed, PingSpan no longer keeps the
   * nothing the page gave, or its image link expires soon.
   */
  #stale(entry: Entry): boolean {
    const l = entry.lookup;
    if (l.status === "error") return true;
    if (l.status !== "ready") return false;
    if (l.preview === null) return Date.now() - (entry.answeredAt ?? 0) >= NOTHING_KEPT_MS;
    if (l.preview.image == null) return false;
    return renewDueAt(Date.parse(l.preview.image.expiresAt), entry.answeredAt) <= Date.now();
  }

  #wait(url: string, entry: Entry) {
    entry.timer = setTimeout(() => void this.#load(url, entry), LOOKUP_DELAY_MS);
    this.#state.changed();
  }

  async #load(url: string, entry: Entry) {
    if (this.#entries.get(url) !== entry) return;
    this.#move(entry, "due", { status: "loading" });
    this.#state.changed();
    try {
      const preview = await this.#lookUp(url);
      this.#move(entry, "answered", { status: "ready", preview });
      entry.answeredAt = Date.now();
      // The newest answer goes last, so eviction drops the links answered longest ago,
      // not those first followed and since looked up again.
      this.#entries.delete(url);
      this.#entries.set(url, entry);
    } catch (e) {
      const error =
        e instanceof ChatError
          ? e
          : new ChatError(`Network error: ${String(e)}`, "network_error", 0);
      this.#move(entry, "failed", { status: "error", error });
    }
    this.#state.changed();
    this.#evict();
  }

  #move(entry: Entry, event: LookupEvent, next: LinkPreviewLookup) {
    if (lookupTransition(entry.lookup.status, event) !== next.status)
      throw new LookupTransitionError(entry.lookup.status, event);
    entry.lookup = next;
  }

  #drop(url: string, entry: Entry) {
    lookupTransition(entry.lookup.status, "dropped");
    this.#entries.delete(url);
    this.#state.changed();
  }

  /** Keeps at most MAX_KEPT answered links no one follows, dropping the oldest. */
  #evict() {
    const idle = [...this.#entries].filter(
      ([, e]) => e.followers === 0 && (e.lookup.status === "ready" || e.lookup.status === "error"),
    );
    for (const [url, entry] of idle.slice(0, Math.max(0, idle.length - MAX_KEPT)))
      this.#drop(url, entry);
  }
}

// Characters that end a sentence more often than a URL, left off a link's end.
const TRAILING = new Set([".", ",", ";", ":", "!", "?", "'", '"']);
// A link runs to the next space or character that never appears unquoted in a URL, or to
// CJK or full-width punctuation, which a text written without spaces puts right after a
// link. The same rule PingSpan uses at the send.
const LINK = /https:\/\/[^\s<>"`{}|\\^　-〿！-／：-＠]+/iu;

/**
 * @internal The link as getLinkPreview takes it: the API takes the scheme in lowercase
 * (`^https://`), and a text may not write it so, as when a phone capitalizes "Https://"
 * at the start of a sentence.
 */
export const lookupUrl = (link: string): string => link.replace(/^https:\/\//i, "https://");

const count = (s: string, c: string) => s.split(c).length - 1;
/** The longest link previewed, in code points (openapi.yaml `LinkPreview.url`). */
const MAX_URL = 2048;

/**
 * The first https link of `text`, the one PingSpan previews at the send, with its scheme
 * in lowercase and without the punctuation that ends the sentence around it; null when it
 * has none PingSpan would fetch: plain HTTP, a user name or password, no host, or over 2,048 characters.
 */
export function firstLink(text: string | null | undefined): string | null {
  const found = text ? LINK.exec(text) : null;
  if (!found) return null;
  let link = found[0];
  for (;;) {
    const last = link.at(-1) ?? "";
    const unbalanced =
      (last === ")" && count(link, "(") < count(link, ")")) ||
      (last === "]" && count(link, "[") < count(link, "]"));
    if (!TRAILING.has(last) && !unbalanced) break;
    link = link.slice(0, -1);
  }
  if ([...link].length > MAX_URL) return null;
  // Read the host and user info as written, as PingSpan does: `new URL` finds a host in
  // "https:///example.com" and no user info in "https://@example.com", both refused there.
  const authority = link.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
  if (authority === "" || authority.includes("@")) return null;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && url.hostname !== "" ? lookupUrl(link) : null;
  } catch {
    return null;
  }
}
