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
