// The message box of a conversation: what the SDK's Composer holds, with its
// actions, in the `{ state, actions }` shape the registry's Composer parts read. A change
// re-renders at once, so a text input bound to `state.text` keeps its caret.

import type { AttachmentInput, ComposerSnapshot, Message, QuotedMessage } from "@pingspan/sdk";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useClientOrNull } from "./context.js";

/** What the composer can do. Each function stays the same for a conversation. */
export interface ComposerActions {
  setText(text: string): void;
  reply(message: Message | QuotedMessage): void;
  cancelReply(): void;
  edit(message: Message): void;
  cancelEdit(): void;
  /** Adds files to the next send; returns their ids. */
  addAttachments(inputs: readonly AttachmentInput[]): string[];
  removeAttachment(id: string): void;
  /** Sends, or saves the edit, and empties the box at once. Never rejects. */
  submit(): Promise<void>;
}

export interface ComposerResult {
  state: ComposerSnapshot;
  actions: ComposerActions;
}

const EMPTY: ComposerSnapshot = {
  text: "",
  replyTo: null,
  editing: null,
  attachments: [],
  canSubmit: false,
  restored: false,
};
const NO_USER: ComposerActions = {
  setText: () => {},
  reply: () => {},
  cancelReply: () => {},
  edit: () => {},
  cancelEdit: () => {},
  addAttachments: () => [],
  removeAttachment: () => {},
  submit: async () => {},
};

/**
 * The conversation's message box, kept by the client so it survives remounts, with its
 * draft (the text and the reply) saved in the client's store. Showing it reads the saved
 * draft. While the provider has no user, it is empty and its actions do nothing.
 */
export function useComposer(conversationId: string): ComposerResult {
  const client = useClientOrNull();
  const composer = client === null ? null : client.conversation(conversationId).composer;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (composer === null) return () => {};
      const off = composer.subscribe(onChange);
      void composer.start();
      return off;
    },
    [composer],
  );
  const read = () => composer?.get() ?? EMPTY;
  const state = useSyncExternalStore(subscribe, read, read);
  const actions = useMemo<ComposerActions>(
    () =>
      composer === null
        ? NO_USER
        : {
            setText: (text) => composer.setText(text),
            reply: (message) => composer.reply(message),
            cancelReply: () => composer.cancelReply(),
            edit: (message) => composer.edit(message),
            cancelEdit: () => composer.cancelEdit(),
            addAttachments: (inputs) => composer.addAttachments(inputs),
            removeAttachment: (id) => composer.removeAttachment(id),
            submit: () => composer.submit(),
          },
    [composer],
  );
  return useMemo(() => ({ state, actions }), [state, actions]);
}
