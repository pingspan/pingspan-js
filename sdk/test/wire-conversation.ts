// A conversation as the server lists it in the inbox: yours and one other member's, as a
// user token sees them, and an inbox over them. Shared by the inbox tests.

import { Inbox } from "../dist/esm/inbox.js";

/** `id` with your member at `status` and `unread` unread messages. */
export function wireConversation(id: string, status = "accepted", unread = 1) {
  const member = (userId: string, own: boolean) => ({
    user_id: userId,
    role: "member",
    status: own ? status : "accepted",
    send: null,
    read_seq: 0,
    delivered_seq: 0,
    muted_until: null,
    hidden: own ? false : null,
    unread_count: own ? unread : null,
    mention_count: own ? 0 : null,
    notify: null,
    joined_at: "2026-12-09T12:00:00Z",
  });
  return {
    id,
    type: "direct",
    name: null,
    history: null,
    send: null,
    state: "active",
    frozen_reason: null,
    expires_at: null,
    key: null,
    members: [member("me", true), member("them", false)],
    request_message_limit: status === "accepted" ? null : 1,
    last_seq: 1,
    version: 1,
    last_message: null,
    metadata: {},
    created_at: "2026-12-09T12:00:00Z",
    updated_at: "2026-12-09T12:00:00Z",
  };
}

/**
 * A stand-in client for an Inbox, always connected, answering each request with `rest`;
 * `extra` adds to or replaces its members.
 */
export function standInClient(
  rest: (method: string, path: string) => Promise<unknown>,
  extra: object = {},
) {
  return {
    rest,
    state: "connected",
    connection: 1,
    waitOnConnection: (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
    ack: () => {},
    presence: { receive: () => {} },
    ...extra,
  };
}

/**
 * An inbox on a stand-in client whose server answers each request with `rest`, the
 * writes a previous run left queued as `queued`, started with its unread totals.
 */
export async function startedInbox(
  rest: (path: string) => Promise<unknown>,
  queued: readonly unknown[] = [],
): Promise<Inbox> {
  const inbox = new Inbox(
    standInClient((_method, path) => rest(path), { queuedMarks: async () => queued }) as never,
  );
  await inbox.start();
  await inbox.unread.start();
  return inbox;
}
