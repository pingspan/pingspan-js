// What one member may do with a file that has a view policy, worked out from the
// attachment's `view`, which is the same for every member, as the server decides an open.

import type { Attachment } from "./types.js";

/** How long an open's links last at least, so a slow network still loads the file. */
const MIN_LINKS_MS = 90_000;

/** A member's state on a file with a view policy, at one moment. */
export interface AttachmentViewer {
  /**
   * Whether the member may show the file now: their window is open (an open gives its
   * links again), or an open would start a new window, with opens left. False after
   * their window ended while its links still last (up to 90 s from the open, for a slow
   * network to finish loading; an open then gives only those links and starts nothing),
   * and once the file closed or expired or their opens are used. A member who joined
   * after the send cannot open it, which the view does not say: the open rejects with
   * `view_closed`.
   */
  canOpen: boolean;
  /** How many more windows the member may open after any open now. */
  opensLeft: number;
  /** The end of the member's window while it is open; null when none is. */
  windowEndsAt: string | null;
  /**
   * When this state changes with no event, as a window ends or the file expires; null
   * when only an event changes it. Work it out again then.
   */
  changesAt: string | null;
}

/**
 * The state of `userId` on `attachment` at `now` (milliseconds since the epoch, the
 * device's clock by default), or null for a file with no view policy. A window the member
 * closed (`closeAttachment`) is over, and gives no links again.
 */
export function attachmentViewer(
  attachment: Attachment,
  userId: string,
  now: number = Date.now(),
): AttachmentViewer | null {
  const view = attachment.view;
  if (view === undefined) return null;
  const entry = view.openedBy.find((e) => e.userId === userId);
  const opensLeft = Math.max(view.maxOpens - (entry?.opens ?? 0), 0);
  const open = view.state === "open";
  const windowEnds = entry ? Date.parse(entry.windowEndsAt) : Number.NaN;
  // The links of the member's last open, while the server gives them again. A message a
  // store kept from before closing existed has no `closedAt`: its open was not closed.
  const linksEnd =
    entry && (entry.closedAt ?? null) === null
      ? Math.max(windowEnds, Date.parse(entry.openedAt) + MIN_LINKS_MS)
      : Number.NaN;
  const linksValid = open && now < linksEnd;
  const expiresAt = view.expiresAt === null ? Number.NaN : Date.parse(view.expiresAt);
  const expired = now >= expiresAt;
  const windowOpen = linksValid && now < windowEnds;
  const changes = [windowOpen ? windowEnds : Number.NaN, linksValid ? linksEnd : Number.NaN];
  // Expiry ends only a new window, which needs an open left.
  if (open && !expired && opensLeft > 0) changes.push(expiresAt);
  const next = Math.min(...changes.filter((t) => t > now));
  return {
    canOpen: windowOpen || (!linksValid && open && !expired && opensLeft > 0),
    opensLeft,
    windowEndsAt: windowOpen && entry ? entry.windowEndsAt : null,
    changesAt: Number.isFinite(next) ? new Date(next).toISOString() : null,
  };
}
