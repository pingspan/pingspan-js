// Parts of a stand-in conversation handle, shared by the tests of a conversation's snapshot.
// Through the build: the source imports its siblings by their .js names.
import { ConversationState } from "../dist/esm/conversation-state.js";

type Handler = (value: never) => void;

export interface Msg {
  id: string;
  seq: number;
  version: number;
  clientMessageId: string;
  senderId: string;
  text: string;
  /** expiresAt is missing from a message an earlier SDK version stored. */
  attachments: { expiresAt?: string | null }[];
  deletedAt: string | null;
  reactions: { kind: string; userId: string; createdAt: string }[];
}

/** Message `seq` from bob, with `extra` over it. */
export const msg = (seq: number, extra: Partial<Msg> = {}): Msg => ({
  id: `m${seq}`,
  seq,
  version: seq,
  clientMessageId: `c${seq}`,
  senderId: "bob",
  text: `hello ${seq}`,
  attachments: [],
  deletedAt: null,
  reactions: [],
  ...extra,
});

/** A handle's on(), and emit() that sends an event to its listeners. */
export function events() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on(event: string, fn: Handler) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => set.delete(fn);
    },
    emit(event: string, value: unknown) {
      for (const fn of listeners.get(event) ?? []) (fn as (v: unknown) => void)(value);
    },
  };
}

const noAgents: readonly unknown[] = [];

/** The handle's reads a test does not change: nothing pending, an active conversation. */
export const quiet = {
  stored: async (): Promise<Msg[]> => [],
  pending: async (): Promise<unknown[]> => [],
  pendingReactions: async (): Promise<unknown[]> => [],
  pendingDeletes: async (): Promise<unknown[]> => [],
  pendingEdits: async (): Promise<unknown[]> => [],
  userId: (): string | null => "me",
  renewLinks: async (_messages: Msg[]): Promise<Msg[]> => [],
  get: async () => ({ id: "c", state: "active", members: [] }),
  status: () => "sent",
  quote: (_messageId: string): unknown => undefined,
  heldConversation: (): unknown => null,
  streamed: (_messageId: string): string | undefined => undefined,
  agentStatuses: (): readonly unknown[] => noAgents,
};

// The state reads only the methods the stand-in has.
export const open = (h: object) => new ConversationState(h as never);
export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A stand-in handle whose store and server hold `held`, with `extra` reads over it. */
export const holding = (held: Msg[], extra: object = {}) => ({
  ...events(),
  ...quiet,
  stored: async () => held,
  load: async () => held,
  loadBefore: async () => ({ data: [], hasMore: false }),
  ...extra,
});

/** Message `seq` replying to message m1, quoting it as first sent. */
export const replyToFirst = (seq: number): Msg =>
  msg(seq, {
    parentMessageId: "m1",
    parent: {
      id: "m1",
      unavailable: false,
      seq: 1,
      version: 1,
      senderId: "me",
      type: "text",
      text: "hello 1",
      attachments: [],
      createdAt: "2026-12-14T00:00:00Z",
      editedAt: null,
      deletedAt: null,
      moderation: "allowed",
    },
  } as Partial<Msg>);
