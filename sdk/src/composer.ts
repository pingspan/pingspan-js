// The message box of a conversation: the text, the message it replies to, the
// message being edited and the files to attach, with what submit() sends. Framework-free,
// so every UI binding and every set of parts behave the same. The draft, the text and the
// reply, is kept in the client's store, so it survives a restart and is cleared with the
// rest of the user's data at sign-out.

import type {
  AttachmentInput,
  Message,
  MessageContent,
  MessageEdit,
  QuotedMessage,
} from "./types.js";
import { quoteOf } from "./types.js";
import { uuidv4 } from "./uuid.js";

/** How long typing pauses before the draft is saved. */
const SAVE_DELAY_MS = 400;

/** What a store keeps of an unsent message: its text and the message it replies to. */
export interface Draft {
  text: string;
  replyTo: QuotedMessage | null;
  /** When the draft was last changed. */
  savedAt: string;
}

/** A file waiting in the composer, with an id to remove it by. */
export interface ComposerAttachment {
  id: string;
  input: AttachmentInput;
}

/** The message being edited: its id and the text it had, to tell an edit from no change. */
export interface ComposerEditing {
  messageId: string;
  text: string;
}

export interface ComposerSnapshot {
  text: string;
  /** The message the next send replies to, or null. */
  replyTo: QuotedMessage | null;
  /** The message submit() edits instead of sending a new one, or null. */
  editing: ComposerEditing | null;
  /** Files the next send attaches. None while editing: an edit changes the text only. */
  attachments: readonly ComposerAttachment[];
  /**
   * Whether submit() would do something: a send needs text or a file; an edit needs text
   * that differs from the message's.
   */
  canSubmit: boolean;
  /** The saved draft was read, or there was none to read. */
  restored: boolean;
}

/** The handle and client parts a composer uses, so tests can drive a stand-in. */
export interface ComposerHost {
  readonly id: string;
  send(m: MessageContent & { parentMessageId?: string; clientMessageId: string }): Promise<Message>;
  /** Whether the write queue holds the send with this clientMessageId, as failed ones. */
  queued(clientMessageId: string): Promise<boolean>;
  edit(messageId: string, e: MessageEdit): Promise<Message>;
  /** The saved draft, or null; null too when the store keeps none or is not the user's. */
  draft(): Promise<Draft | null>;
  /** Saves the draft, or deletes it for null. */
  saveDraft(draft: Draft | null): Promise<void>;
}

const EMPTY: ComposerSnapshot = {
  text: "",
  replyTo: null,
  editing: null,
  attachments: [],
  canSubmit: false,
  restored: false,
};

/**
 * A conversation's message box: read it with get() and subscribe(), change it with its
 * methods, from `handle.composer`. Unlike the conversation's snapshot, a change is told
 * at once, so a text input bound to it keeps its caret. Call start() when the box shows:
 * it reads the saved draft, unless the user already typed.
 */
export class Composer {
  readonly #host: ComposerHost;
  #snapshot: ComposerSnapshot = EMPTY;
  readonly #listeners = new Set<() => void>();
  #restoring: Promise<void> | null = null;
  /** The user typed in the box (not in an edit): a draft read late must not replace the text. */
  #typed = false;
  /** The user set or cancelled the reply: a draft read late must not replace it. */
  #replied = false;
  /** The text, reply and files put aside while a message is edited, back on cancelEdit(). */
  #aside: {
    text: string;
    replyTo: QuotedMessage | null;
    attachments: readonly ComposerAttachment[];
  } | null = null;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(host: ComposerHost) {
    this.#host = host;
  }

  get(): ComposerSnapshot {
    return this.#snapshot;
  }

  /** Calls `listener` after each change, at once; returns a function that stops it. */
  subscribe(listener: () => void): () => void {
    const entry = () => listener();
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }

  /**
   * Reads the saved draft once: its text, unless the user already typed, and its reply,
   * unless the user already picked or cancelled one.
   */
  start(): Promise<void> {
    this.#restoring ??= this.#restore();
    return this.#restoring;
  }

  setText(text: string): void {
    if (this.#snapshot.editing === null) this.#typed = true;
    this.#change({ text });
  }

  /** Makes the next send a reply to `message`. Ends an edit. */
  reply(message: Message | QuotedMessage): void {
    const replyTo = "unavailable" in message ? message : quoteOf(message);
    if (this.#snapshot.editing !== null) this.cancelEdit();
    this.#replied = true;
    this.#change({ replyTo });
  }

  cancelReply(): void {
    this.#replied = true;
    this.#change({ replyTo: null });
  }

  /**
   * Edits `message`, one of the user's own: the box shows its text, and submit() saves the
   * change. What the box held is put aside, and comes back on cancelEdit() or the submit.
   */
  edit(message: Message): void {
    const s = this.#snapshot;
    if (s.editing === null)
      this.#aside = { text: s.text, replyTo: s.replyTo, attachments: s.attachments };
    const text = message.text ?? "";
    this.#change({
      text,
      replyTo: null,
      attachments: [],
      editing: { messageId: message.id, text },
    });
  }

  /** Ends an edit and gives the box back what it held; does nothing when no edit is on. */
  cancelEdit(): void {
    if (this.#snapshot.editing === null) return;
    this.#change({ editing: null, ...this.#takeAside() });
  }

  /** Adds files to the next send; returns their ids. Ignored while editing. */
  addAttachments(inputs: readonly AttachmentInput[]): string[] {
    if (this.#snapshot.editing !== null) return [];
    const added = inputs.map((input) => ({ id: uuidv4(), input }));
    this.#change({ attachments: [...this.#snapshot.attachments, ...added] });
    return added.map((a) => a.id);
  }

  removeAttachment(id: string): void {
    this.#change({ attachments: this.#snapshot.attachments.filter((a) => a.id !== id) });
  }

  /**
   * Sends the message, or saves the edit, and empties the box at once: the send waits in
   * the write queue and shows in the list as it goes, so a refusal shows there as a
   * failed row (retry or discard it), not here. A send refused before it entered the queue,
   * as after the client stopped, comes back to the box if the user has not typed since. Resolves once the server answered, and
   * never rejects: the conversation's `write.failed` tells a refusal.
   */
  async submit(): Promise<void> {
    const s = this.#snapshot;
    if (!s.canSubmit) return;
    const text = s.text.trim();
    let writing: Promise<unknown>;
    if (s.editing !== null) {
      writing = this.#host.edit(s.editing.messageId, { text });
      this.#change({ editing: null, ...this.#takeAside() });
    } else {
      const [first, ...rest] = s.attachments.map((a) => a.input);
      const content: MessageContent =
        first === undefined
          ? { text }
          : { attachments: [first, ...rest], ...(text === "" ? {} : { text }) };
      const clientMessageId = uuidv4();
      const sent = { text: s.text, replyTo: s.replyTo, attachments: s.attachments };
      writing = this.#host
        .send({
          ...content,
          clientMessageId,
          ...(s.replyTo === null ? {} : { parentMessageId: s.replyTo.id }),
        })
        .catch(async () => {
          // A send refused before it entered the queue (the client stopped, or the store
          // failed to keep it) shows no failed row: give the box back what was sent, if
          // the user has not typed since.
          if (await this.#host.queued(clientMessageId).catch(() => true)) return;
          const now = this.#snapshot;
          if (now.editing === null && now.text === "" && now.attachments.length === 0)
            this.#change({ ...sent, replyTo: now.replyTo ?? sent.replyTo });
        });
      // What was sent stands for the draft: a draft read after it brings nothing back.
      this.#typed = true;
      this.#replied = true;
      this.#change({ text: "", replyTo: null, attachments: [] });
    }
    // The emptied box is saved at once, so an app ended right after the send does not
    // bring the sent text back as a draft, to be sent twice.
    void this.flush();
    await writing.then(
      () => undefined,
      () => undefined,
    );
  }

  /** Saves the draft now rather than after the pause, as when the app goes to the background. */
  flush(): Promise<void> {
    if (this.#saveTimer === undefined) return Promise.resolve();
    clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    return this.#save();
  }

  /** What was put aside for an edit, now taken back. */
  #takeAside(): Pick<ComposerSnapshot, "text" | "replyTo" | "attachments"> {
    const aside = this.#aside ?? { text: "", replyTo: null, attachments: [] };
    this.#aside = null;
    return { text: aside.text, replyTo: aside.replyTo, attachments: aside.attachments };
  }

  async #restore(): Promise<void> {
    let draft: Draft | null = null;
    try {
      // A store opened from a promise answers undefined when it keeps no drafts.
      draft = (await this.#host.draft()) ?? null;
    } catch {
      // A store that fails to read leaves an empty box; the next save writes over it.
    }
    // Only what the user changed first stands: a reply picked, an edit begun or a file added
    // before the read keeps the draft's text, so the next save does not write over it.
    const restoring: Partial<Pick<ComposerSnapshot, "text" | "replyTo">> = {};
    if (draft !== null && !this.#typed) restoring.text = draft.text;
    if (draft !== null && !this.#replied) restoring.replyTo = draft.replyTo;
    if (this.#snapshot.editing !== null && this.#aside !== null) {
      // An edit began before the read: the draft goes where the box's content was put aside.
      this.#aside = { ...this.#aside, ...restoring };
      this.#set({ restored: true });
    } else this.#set({ ...restoring, restored: true });
  }

  #change(patch: Partial<ComposerSnapshot>) {
    this.#set(patch);
    this.#scheduleSave();
  }

  #set(patch: Partial<ComposerSnapshot>) {
    const next = { ...this.#snapshot, ...patch };
    next.canSubmit =
      next.editing !== null
        ? next.text.trim() !== "" && next.text.trim() !== next.editing.text.trim()
        : next.text.trim() !== "" || next.attachments.length > 0;
    this.#snapshot = next;
    for (const listener of [...this.#listeners]) listener();
  }

  #scheduleSave() {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.#save();
    }, SAVE_DELAY_MS);
  }

  /** Saves what the box holds as the draft: the text put aside while editing. */
  async #save(): Promise<void> {
    // The saved draft is read first, so a save never writes over one not read yet, as when
    // the user replies before start() was called or before its read ended.
    await this.start();
    const s = this.#snapshot;
    const kept = s.editing !== null ? (this.#aside ?? { text: "", replyTo: null }) : s;
    const draft =
      kept.text.trim() === "" && kept.replyTo === null
        ? null
        : { text: kept.text, replyTo: kept.replyTo, savedAt: new Date().toISOString() };
    try {
      await this.#host.saveDraft(draft);
    } catch {
      // A draft is a convenience: a failed save leaves the box as it is.
    }
  }
}
