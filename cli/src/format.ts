// Times and durations as people read them, in the computer's own time zone.
import { usageError } from "./errors.js";

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** 21:14:03 */
export const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString("en-GB", { hour12: false });

/** 2 Dec 2026 */
export const day = (iso: string): string =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** 09:12 today, else 7 Dec 2026: for "failing since". */
export const since = (iso: string, now = new Date()): string =>
  sameDay(new Date(iso), now) ? clock(iso).slice(0, 5) : day(iso);

/** 2 min ago, 3 h ago, else the day. */
export const ago = (iso: string, now = new Date()): string => {
  const s = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return day(iso);
};

/** in 4 min, in 20 s */
export const until = (iso: string, now = new Date()): string => {
  const s = Math.max(0, Math.round((new Date(iso).getTime() - now.getTime()) / 1000));
  return s < 60 ? `in ${s} s` : `in ${Math.round(s / 60)} min`;
};

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;

/** 30s, 2m, 1h or 500ms, as milliseconds. */
export const parseDuration = (flag: string, v: string): number => {
  const m = /^(\d+)(ms|s|m|h)$/.exec(v.trim());
  if (!m) throw usageError(`${flag} takes a duration such as 30s, 2m or 1h.`, "invalid_flag");
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
};

/** A duration back from now (2m) or a time (2026-12-08T21:14:00Z), as a Date. */
export const parseSince = (v: string, now = new Date()): Date => {
  if (/^\d+(ms|s|m|h)$/.test(v.trim()))
    return new Date(now.getTime() - parseDuration("--since", v));
  // A bare number (5) is a duration without its unit, not a year for Date to guess.
  const t = /^\s*\d+\s*$/.test(v) ? new Date(Number.NaN) : new Date(v);
  if (Number.isNaN(t.getTime()))
    throw usageError("--since takes a duration back from now (2m) or an ISO time.", "invalid_flag");
  return t;
};
