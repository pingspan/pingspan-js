// Your own queued writes shown on a message before the server answers them, as the server
// will make it: shared by `handle.state` (conversation-state.ts) and the inbox
// (inbox-writes.ts), so both show a message the same way.

import type { Message, MessageEdit } from "./types.js";

/**
 * The text and metadata of `base` with `edits` applied in order, as the server makes them:
 * each edit sets only the fields it gives.
 */
export function foldEdits(
  base: { text: string | null; metadata: Record<string, unknown> },
  edits: readonly { edit: MessageEdit }[],
): { text: string | null; metadata: Record<string, unknown> } {
  let { text, metadata } = base;
  for (const { edit } of edits) {
    if (edit.text !== undefined) text = edit.text;
    if (edit.metadata !== undefined) metadata = edit.metadata;
  }
  return { text, metadata };
}

/** `m` as a tombstone deleted at `at`, with the fields the server's tombstone erases. */
export const tombstoneOf = (m: Message, at: string): Message => ({
  ...m,
  type: "text",
  customType: null,
  text: null,
  attachments: [],
  parent: null,
  metadata: {},
  mentionedUserIds: [],
  mentionAll: false,
  reactions: [],
  linkPreview: null,
  deletedAt: at,
});

/** A link in text, as the server finds one to preview (Core's `LinkPreview`). */
const LINK = /https:\/\/[^\s<>"`{}|\\^　-〿！-／：-＠]+/iu;
const TRAILING = new Set([".", ",", ";", ":", "!", "?", "'", '"']);

const count = (s: string, c: string): number => s.split(c).length - 1;

/**
 * The first link of `text`, as the server reads it on an edit: trailing punctuation and an
 * unopened closing bracket trimmed, the scheme in lowercase; null when it has none.
 */
const firstLink = (text: string): string | null => {
  let link = LINK.exec(text)?.[0];
  if (link === undefined) return null;
  for (;;) {
    const last = link.slice(-1);
    if (
      TRAILING.has(last) ||
      (last === ")" && count(link, "(") < count(link, ")")) ||
      (last === "]" && count(link, "[") < count(link, "]"))
    )
      link = link.slice(0, -1);
    else break;
  }
  return `https://${link.slice("https://".length)}`;
};

/**
 * `m` with the text and metadata an edit gives it, edited at `at`, as the server makes it:
 * the link preview stays only while its link is still the text's first.
 */
export function editedTo(
  m: Message,
  text: string | null,
  metadata: Record<string, unknown>,
  at: string | null,
): Message {
  const preview =
    text !== null && m.linkPreview?.url !== undefined && firstLink(text) === m.linkPreview.url
      ? m.linkPreview
      : null;
  return {
    ...m,
    text,
    metadata,
    editedAt: at,
    linkPreview: text === m.text ? m.linkPreview : preview,
  };
}
