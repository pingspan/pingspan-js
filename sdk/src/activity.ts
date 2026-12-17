// The inbox's order: shared by the inbox, its overlays and the stores.

/**
 * Microseconds since the epoch of an RFC 3339 time, which Date.parse would cut to
 * milliseconds: the inbox's order, newest `lastActivityAt` first, for a store to keep it in.
 */
export function activityMicros(t: string): number {
  const m = /^(.*?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(t);
  if (!m) return Date.parse(t) * 1000;
  const fraction = (m[2] ?? "").padEnd(6, "0").slice(0, 6);
  return Date.parse(`${m[1]}${m[3]}`) * 1000 + Number(fraction);
}

/**
 * @internal `entries` in the server's order: last activity in microseconds, then
 * conversation id, both descending. Public ids sort as the uuids they encode. Each entry's
 * time is parsed once rather than once per comparison; up to two entries take at most one
 * comparison, which parses no more, so they are sorted without the parsed copies.
 */
export function newestFirst<E extends { lastActivityAt: string; conversation: { id: string } }>(
  entries: E[],
): E[] {
  if (entries.length < 3) {
    return entries.sort(
      (a, b) =>
        activityMicros(b.lastActivityAt) - activityMicros(a.lastActivityAt) ||
        (b.conversation.id < a.conversation.id ? -1 : 1),
    );
  }
  return entries
    .map((entry) => ({ entry, at: activityMicros(entry.lastActivityAt) }))
    .sort((a, b) => b.at - a.at || (b.entry.conversation.id < a.entry.conversation.id ? -1 : 1))
    .map((k) => k.entry);
}
