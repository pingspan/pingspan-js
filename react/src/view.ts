// What the user may do with a file that has a view policy. The SDK works it
// out from the attachment's `view`; this redraws when it changes with the clock, as a
// window ends or the file expires, which no event announces.

import { type Attachment, type AttachmentViewer, attachmentViewer } from "@pingspan/sdk";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useClientOrNull } from "./context.js";

/** The longest delay a timer takes: about 24.8 days, past which it fires at once. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/**
 * The signed-in user's state on `attachment`: whether they may open it now
 * (`canOpen`), the opens they have left and the end of their open window. Null for a
 * file with no view policy, or while the client knows no user yet (a client made from a
 * token alone learns it at its first connect). The component redraws when a window ends,
 * its links end or the file expires, and when the client learns its user; an open or a
 * close by anyone comes as the message's own update.
 */
export function useAttachmentViewer(
  attachment: Attachment | null | undefined,
): AttachmentViewer | null {
  const client = useClientOrNull();
  const viewerNow = useCallback(
    () => (attachment && client?.userId ? attachmentViewer(attachment, client.userId) : null),
    [attachment, client],
  );
  // The clock is the source: a timer at each change, set again after each one fires (it
  // may fire a little early), plus the connection, after which a client made from a token
  // knows its user.
  const subscribe = useCallback(
    (onChange: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = undefined;
        const changesAt = viewerNow()?.changesAt;
        if (changesAt === undefined || changesAt === null) return;
        const delay = Math.min(Math.max(Date.parse(changesAt) - Date.now(), 0), MAX_DELAY_MS);
        timer = setTimeout(() => {
          onChange();
          arm();
        }, delay);
      };
      arm();
      // A user learned at the connect has their own next change: time it too.
      const off =
        client?.on("connection.changed", () => {
          onChange();
          arm();
        }) ?? (() => {});
      return () => {
        clearTimeout(timer);
        off();
      };
    },
    [viewerNow, client],
  );
  // A string snapshot, so the same state reads as unchanged between redraws.
  const read = () => JSON.stringify(viewerNow());
  const snapshot = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => JSON.parse(snapshot) as AttachmentViewer | null, [snapshot]);
}
