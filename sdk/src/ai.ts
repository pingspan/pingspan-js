// AI replies from your server: streams a model's answer into a conversation as
// an agent's reply, and stores it once when it ends.
import { ChatError, clientMessageIdRetryHint } from "./errors.js";
import type { components } from "./gen/openapi.js";
import { apiPath, type HttpOptions, request } from "./http.js";
import { keyed, type Message, toMessage, type WriteOptions } from "./types.js";
import { uuidv7 } from "./uuid.js";
import type { MessageStreamStoppedEvent } from "./webhooks.js";

type S = components["schemas"];

/** How often a reply's text is sent while the model writes: about 5 calls a second. */
const PART_INTERVAL_MS = 200;
/**
 * How long a reply may go without a call before the SDK re-sends its status, well inside
 * the 30 seconds after which PingSpan ends a silent reply as `interrupted`.
 */
const HEARTBEAT_MS = 10_000;
/** The longest tool label PingSpan takes, in code points. */
const LABEL_MAX = 80;
/** The most text one part may carry, in code points. */
const PART_MAX = 20_000;

/**
 * What an agent is doing while its reply streams. Members' devices show it, as they show
 * typing; nothing is stored. New states may come from PingSpan.
 */
export type AgentState = S["AgentState"];

/** A status the agent's server sets: `tool` names what the tool does, for people. */
export type ReplyStatus =
  | { state: "thinking" | "writing" | "error" }
  | { state: "tool"; label: string };

/**
 * One item of a reply's source: text the model wrote (a string, or a `text` event), or a
 * `status` of the agent. `@pingspan/ai` turns AI SDK, OpenAI and Anthropic streams into these.
 */
export type ReplyChunk =
  | string
  | { type: "text"; text: string }
  | ({ type: "status" } & ReplyStatus);

/**
 * The model's answer as it streams. A function is called once the reply has started, with
 * a signal that aborts when the reply is stopped or cancelled: pass it to the model call
 * (`abortSignal` in the AI SDK, `signal` in OpenAI's and Anthropic's), so a stop stops
 * the tokens being bought. Prefer it to an iterable: a model request already running when
 * the reply is refused or answered from an earlier run is never started by the function.
 */
export type ReplySource =
  | AsyncIterable<ReplyChunk>
  | ((signal: AbortSignal) => AsyncIterable<ReplyChunk> | Promise<AsyncIterable<ReplyChunk>>);

export interface ReplyOptions {
  /** The agent the reply is from: a user with kind `agent` and a member of the conversation. */
  as: string;
  /**
   * Makes the start idempotent: a retry with the same id gets the reply already started.
   * One is generated if omitted.
   */
  clientMessageId?: string;
  /** The message the reply answers, shown as its quote. */
  parentMessageId?: string;
  metadata?: Record<string, unknown>;
  /**
   * Cancels the reply: the source is aborted, the reply is stopped with the text sent so
   * far, and `reply` rejects with `aborted`.
   */
  signal?: AbortSignal;
}

/** How a reply ended. New reasons may come from PingSpan. */
export type ReplyFinishReason = NonNullable<S["MessageStream"]["finish_reason"]>;

/** A reply that ended, and its message. */
export interface ReplyAnswer {
  replyId: string;
  /** The message as stored: deleted when the reply ended with no text or was rejected. */
  message: Message;
  /**
   * `done` when it was finished, `stopped` when a member or your server stopped it,
   * `rejected` when the pre-send hook did, or `interrupted` when it went silent too long.
   */
  finishReason: ReplyFinishReason;
}

/** A reply `reply` streamed, once it ended. */
export interface AiReply extends ReplyAnswer {
  /**
   * The source wrote more than a reply holds (20,000 characters, `reply_too_long`): the
   * reply was finished with the text that fit, and the source aborted. Send the rest as a
   * new reply if you need it.
   */
  truncated: boolean;
}

/** A reply as it is now: its text so far while it streams, its stored message once it ended. */
export type Reply =
  | {
      replyId: string;
      state: "streaming";
      conversationId: string;
      messageId: string;
      text: string;
      /** The text's length in Unicode code points: the next part's offset. */
      length: number;
      /** What the agent is doing: `label` names the tool for `tool`, else null. */
      status: { state: AgentState; label: string | null } | null;
    }
  | ({ state: "done" } & ReplyAnswer);

/** The replies streaming in this process, by id, so a stop webhook can end them. */
export type RunningReplies = Map<string, () => void>;

/** A reply as getReply answers it. */
export async function getReply(http: HttpOptions, replyId: string): Promise<Reply> {
  const { data } = await request<S["Reply"]>(http, "GET", apiPath`/replies/${replyId}`);
  if (data.state === "done" && data.message)
    return { state: "done", ...toAnswer(data.reply_id, data.message, "done") };
  return {
    replyId: data.reply_id,
    state: "streaming",
    conversationId: data.conversation_id ?? "",
    messageId: data.message_id ?? "",
    text: data.text ?? "",
    length: data.length ?? 0,
    status: data.status ? { state: data.status.state, label: data.status.label } : null,
  };
}

/**
 * A reply's id and stored message, with how it ended; `fallback` stands in for a message
 * without its `stream`, which every reply's message has.
 */
const toAnswer = (
  replyId: string,
  message: S["Message"],
  fallback: ReplyFinishReason,
): ReplyAnswer => ({
  replyId,
  message: toMessage(message),
  finishReason: message.stream?.finish_reason ?? fallback,
});

/** Ends a reply with finishReply or stopReply, keyed so a retry gets the first answer. */
export async function endReply(
  http: HttpOptions,
  replyId: string,
  how: "finish" | "stop",
  opts?: WriteOptions,
): Promise<ReplyAnswer> {
  const { data } = await request<S["ReplyAnswer"]>(
    http,
    "POST",
    how === "finish" ? apiPath`/replies/${replyId}/finish` : apiPath`/replies/${replyId}/stop`,
    undefined,
    keyed(opts),
  );
  return toAnswer(data.reply_id, data.message, how === "finish" ? "done" : "stopped");
}

/** Ends the reply running in this process that `event` names; false when none does. */
export function stopRunning(running: RunningReplies, event: MessageStreamStoppedEvent): boolean {
  const stop = running.get(event.data.replyId);
  stop?.();
  return stop !== undefined;
}

const isCode = (e: unknown, code: string): e is ChatError =>
  e instanceof ChatError && e.code === code;

/** The number of Unicode code points in `s`. */
function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    n++;
    if (isHighSurrogate(s.charCodeAt(i)) && isLowSurrogate(s.charCodeAt(i + 1))) i++;
  }
  return n;
}

/** The UTF-16 index in `s` after its first `points` code points, or its length. */
function unitIndex(s: string, points: number): number {
  let i = 0;
  for (let n = 0; n < points && i < s.length; n++)
    i += isHighSurrogate(s.charCodeAt(i)) && isLowSurrogate(s.charCodeAt(i + 1)) ? 2 : 1;
  return i;
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

const sameStatus = (a: ReplyStatus | null, b: ReplyStatus | null): boolean =>
  a?.state === b?.state &&
  (a?.state === "tool" ? a.label : null) === (b?.state === "tool" ? b.label : null);

/** A tool label PingSpan takes: trimmed to 80 code points, never empty. */
function toLabel(label: string): string {
  const trimmed = label.trim();
  return trimmed === "" ? "Using a tool" : trimmed.slice(0, unitIndex(trimmed, LABEL_MAX));
}

/**
 * Streams `source` into `conversationId` as a reply from `opts.as`: starts it, sends the
 * text every 200 ms from the offset PingSpan holds, re-sends the status after 10 s of
 * silence, and finishes it when the source ends. A stop (a part or status answered
 * `reply_ended`, or `stopRunning` from the `message.stream_stopped` webhook) aborts the
 * source and answers the stopped reply. A source that throws gets status `error`, its
 * reply is finished with the text so far, and the source's error is thrown.
 */
export async function streamReply(
  http: HttpOptions,
  running: RunningReplies,
  conversationId: string,
  source: ReplySource,
  opts: ReplyOptions,
): Promise<AiReply> {
  const cancelled = () =>
    new ChatError("The reply was cancelled.", "aborted", 0, { mayHaveApplied: false });
  if (opts.signal?.aborted) {
    discard(source);
    throw cancelled();
  }
  const clientMessageId = opts.clientMessageId ?? uuidv7();
  const body: S["StartReplyRequest"] = {
    sender_id: opts.as,
    client_message_id: clientMessageId,
  };
  if (opts.parentMessageId !== undefined) body.parent_message_id = opts.parentMessageId;
  if (opts.metadata !== undefined) body.metadata = opts.metadata;
  let replyId: string;
  let started: boolean;
  try {
    const { status, data } = await request<S["ReplyAnswer"]>(
      http,
      "POST",
      apiPath`/conversations/${conversationId}/replies`,
      body,
      { signal: opts.signal },
    );
    replyId = data.reply_id;
    started = status === 201;
    // A retry of a reply that already ended answers it as stored, without calling the model.
    if (data.message.stream && data.message.stream.state !== "streaming") {
      discard(source);
      return { ...toAnswer(data.reply_id, data.message, "done"), truncated: false };
    }
  } catch (e) {
    // The reply never runs the source: a stream given as one is closed here.
    discard(source);
    if (!(e instanceof ChatError && e.mayHaveApplied)) throw e;
    throw new ChatError(
      `${e.message}${clientMessageIdRetryHint(clientMessageId)}`,
      e.code,
      e.status,
      {
        ...e.details,
        clientMessageId,
        keyGenerated: opts.clientMessageId === undefined,
      },
    );
  }
  // A retry of a reply that is still streaming and already holds text: another run, such as
  // one whose process went away or a second delivery of the same question, wrote it, and
  // this source's answer would not continue that text.
  // This process already streams it, such as for a second delivery of the same webhook.
  if (running.has(replyId)) {
    discard(source);
    throw new ChatError(
      `Reply ${replyId} (clientMessageId ${clientMessageId}) is already streaming in this process. Wait for it to end, or start a new reply with a new clientMessageId.`,
      "reply_streaming",
      409,
    );
  }
  if (!started) {
    const reply = await getReply(http, replyId).catch((e: unknown) => {
      discard(source);
      throw e;
    });
    if (reply.state === "done") {
      discard(source);
      const { replyId: id, message, finishReason } = reply;
      return { replyId: id, message, finishReason, truncated: false };
    }
    if (reply.length > 0) {
      discard(source);
      throw new ChatError(
        `Reply ${replyId} (clientMessageId ${clientMessageId}) is already streaming with text another run sent. Wait for it to end, or start a new reply with a new clientMessageId.`,
        "reply_streaming",
        409,
      );
    }
  }
  return new ReplyRun(http, replyId, opts.signal).run(running, source);
}

/** Closes a source given as a stream that no reply will read; a function was never called. */
function discard(source: ReplySource): void {
  if (typeof source === "function") return;
  void source[Symbol.asyncIterator]()
    .return?.()
    ?.catch(() => undefined);
}

/** One reply streaming: the text the source wrote, what PingSpan holds, and the status. */
class ReplyRun {
  readonly #http: HttpOptions;
  readonly #replyId: string;
  readonly #signal: AbortSignal | undefined;
  /** Aborts the source: the reply was stopped or cancelled, or can take no more text. */
  readonly #abort = new AbortController();
  /** Everything the source wrote. */
  #text = "";
  /** The UTF-16 units and code points of `#text` PingSpan holds. */
  #sentUnits = 0;
  #sentPoints = 0;
  #status: ReplyStatus | null = null;
  /** How much of `#text` came before `#status`, so it is sent before the status. */
  #statusMark = 0;
  #statusSent: ReplyStatus | null = null;
  #sourceDone = false;
  #sourceFailed: { error: unknown } | null = null;
  /** PingSpan ended the reply: a member or your server stopped it, or it timed out. */
  #ended = false;
  #cancelled = false;
  #truncated = false;
  #lastPartAt = 0;
  #lastCallAt = Date.now();
  #wake: (() => void) | null = null;

  constructor(http: HttpOptions, replyId: string, signal: AbortSignal | undefined) {
    this.#http = http;
    this.#replyId = replyId;
    this.#signal = signal;
  }

  async run(running: RunningReplies, source: ReplySource): Promise<AiReply> {
    const cancel = () => {
      this.#cancelled = true;
      this.#abort.abort();
      this.#notify();
    };
    const stop = () => {
      this.#ended = true;
      this.#abort.abort();
      this.#notify();
    };
    running.set(this.#replyId, stop);
    this.#signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (this.#signal?.aborted) {
        // Cancelled before the source was read, such as while a retried start was checked:
        // a stream given as one is closed here, as no pump will close it.
        discard(source);
        cancel();
      } else void this.#pump(source);
      return await this.#send();
    } finally {
      if (running.get(this.#replyId) === stop) running.delete(this.#replyId);
      this.#signal?.removeEventListener("abort", cancel);
      // Ends a source still running, such as after a failed call.
      this.#abort.abort();
    }
  }

  /** Reads the source into `#text` and `#status` until it ends or the reply does. */
  async #pump(source: ReplySource): Promise<void> {
    let iterator: AsyncIterator<ReplyChunk> | undefined;
    const close = () => void iterator?.return?.()?.catch(() => undefined);
    this.#abort.signal.addEventListener("abort", close, { once: true });
    try {
      const iterable = typeof source === "function" ? await source(this.#abort.signal) : source;
      iterator = iterable[Symbol.asyncIterator]();
      // The reply ended while the source was being made: close it, as the listener could not.
      if (this.#abort.signal.aborted) close();
      while (!this.#abort.signal.aborted) {
        const next = await iterator.next();
        if (next.done || this.#abort.signal.aborted) break;
        this.#take(next.value);
      }
    } catch (error) {
      // A source aborted because the reply ended throws as it stops; that is no failure.
      if (!this.#abort.signal.aborted) this.#sourceFailed = { error };
    } finally {
      this.#abort.signal.removeEventListener("abort", close);
      this.#sourceDone = true;
      this.#notify();
    }
  }

  #take(chunk: ReplyChunk): void {
    if (typeof chunk === "string" || chunk.type === "text") {
      const text = typeof chunk === "string" ? chunk : chunk.text;
      if (text === "") return;
      // Text after a tool or thinking status: the agent is writing again.
      if (this.#status !== null && this.#status.state !== "writing")
        this.#setStatus({ state: "writing" });
      this.#text += text;
    } else {
      this.#setStatus(
        chunk.state === "tool"
          ? { state: "tool", label: toLabel(chunk.label) }
          : { state: chunk.state },
      );
    }
    this.#notify();
  }

  #setStatus(status: ReplyStatus): void {
    this.#status = status;
    this.#statusMark = this.#text.length;
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  /** Waits `ms`, or until the source or a stop changes something. */
  #wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(ms, 0));
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.#wake = done;
    });
  }

  /**
   * The text PingSpan does not hold yet, up to the UTF-16 index `upTo`, without a trailing
   * half of a surrogate pair.
   */
  #unsent(upTo: number): { text: string; end: number } {
    let end = upTo;
    if (!this.#sourceDone && isHighSurrogate(this.#text.charCodeAt(end - 1))) end--;
    let text = this.#text.slice(this.#sentUnits, end);
    // A reply holds PART_MAX code points in all, so a part takes only what still fits.
    const room = Math.max(PART_MAX - this.#sentPoints, 0);
    if (codePoints(text) > room) {
      text = text.slice(0, unitIndex(text, room));
      end = this.#sentUnits + text.length;
    }
    return { text, end };
  }

  /** Sends the calls the reply needs, in order, until it ends; answers how it ended. */
  async #send(): Promise<AiReply> {
    for (;;) {
      if (this.#cancelled) {
        await this.#stopQuietly();
        throw new ChatError("The reply was cancelled.", "aborted", 0);
      }
      if (this.#ended) return this.#endedReply();
      const now = Date.now();
      // The status matters only while the source writes; ending clears it. A source that set
      // none has none due, even after a heartbeat sent `thinking` for it.
      const statusDue =
        !this.#sourceDone && this.#status !== null && !sameStatus(this.#status, this.#statusSent);
      // A new status goes out at once, after the text written before it.
      const before = statusDue ? this.#unsent(this.#statusMark) : null;
      const unsent = this.#unsent(this.#text.length);
      // The reply holds all it can, and the source wrote more: finish with what fits.
      if (
        unsent.text === "" &&
        this.#sentPoints >= PART_MAX &&
        this.#sentUnits < this.#text.length &&
        !this.#truncated
      ) {
        this.#truncated = true;
        this.#abort.abort();
      }
      try {
        if (this.#truncated) return await this.#finish();
        if (before !== null && before.text !== "") {
          await this.#part(before);
          continue;
        }
        if (
          !statusDue &&
          unsent.text !== "" &&
          (this.#sourceDone || now - this.#lastPartAt >= PART_INTERVAL_MS)
        ) {
          await this.#part(unsent);
          continue;
        }
        if (statusDue && this.#status !== null) {
          await this.#sendStatus(this.#status);
          continue;
        }
        if (this.#sourceDone && unsent.text === "") return await this.#finish();
        if (now - this.#lastCallAt >= HEARTBEAT_MS) {
          await this.#sendStatus(this.#status ?? { state: "thinking" });
          continue;
        }
      } catch (e) {
        if (isCode(e, "reply_ended")) {
          // Stop the model at once, before the ended reply is read: a source failing while
          // that read runs would otherwise be thrown instead of the stopped reply.
          this.#ended = true;
          this.#abort.abort();
          continue;
        }
        throw e;
      }
      const partDue = unsent.text === "" ? Infinity : this.#lastPartAt + PART_INTERVAL_MS - now;
      await this.#wait(Math.min(partDue, this.#lastCallAt + HEARTBEAT_MS - now));
    }
  }

  async #part(unsent: { text: string; end: number }): Promise<void> {
    let length: number;
    try {
      const { data } = await request<S["ReplyLength"]>(
        this.#http,
        "POST",
        apiPath`/replies/${this.#replyId}/parts`,
        { offset: this.#sentPoints, text: unsent.text } satisfies S["AppendReplyPartRequest"],
      );
      length = data.length;
    } catch (e) {
      if (isCode(e, "reply_too_long")) {
        // Nothing more fits: finish with what PingSpan holds, and stop the model.
        this.#truncated = true;
        this.#abort.abort();
        return;
      }
      if (!isCode(e, "offset_gap")) throw e;
      // A part before this one was lost: resend from what PingSpan holds.
      const reply = await getReply(this.#http, this.#replyId);
      if (reply.state === "done") {
        this.#ended = true;
        this.#abort.abort();
        return;
      }
      length = reply.length;
    }
    this.#lastPartAt = this.#lastCallAt = Date.now();
    if (length === this.#sentPoints + codePoints(unsent.text)) {
      this.#sentUnits = unsent.end;
      this.#sentPoints = length;
    } else {
      this.#sentUnits = unitIndex(this.#text, length);
      this.#sentPoints = Math.min(length, codePoints(this.#text));
    }
  }

  async #sendStatus(status: ReplyStatus): Promise<void> {
    const body: S["ReplyStatusRequest"] = { state: status.state };
    if (status.state === "tool") body.label = status.label;
    await request<S["ReplyStatus"]>(
      this.#http,
      "POST",
      apiPath`/replies/${this.#replyId}/status`,
      body,
      keyed(),
    );
    this.#statusSent = status;
    this.#lastCallAt = Date.now();
  }

  /**
   * Finishes the reply with the text PingSpan holds. A source that failed sets status
   * `error` first, and its error is thrown once the reply is stored.
   */
  async #finish(): Promise<AiReply> {
    const failed = this.#sourceFailed;
    let answer: ReplyAnswer;
    try {
      if (failed) await this.#sendStatus({ state: "error" });
      answer = await endReply(this.#http, this.#replyId, "finish");
    } catch (e) {
      if (!isCode(e, "reply_ended")) throw e;
      return this.#endedReply();
    }
    if (failed) throw failed.error;
    return { ...answer, truncated: this.#truncated };
  }

  /** The reply PingSpan ended (stopped, or timed out), as it stored it. */
  async #endedReply(): Promise<AiReply> {
    const reply = await getReply(this.#http, this.#replyId);
    if (reply.state !== "done")
      throw new ChatError(
        `Reply ${this.#replyId} was answered as ended, but PingSpan still streams it.`,
        "invalid_response",
        0,
      );
    // A source that failed before the reply ended still has its error thrown.
    if (this.#sourceFailed) throw this.#sourceFailed.error;
    const { replyId, message, finishReason } = reply;
    return { replyId, message, finishReason, truncated: this.#truncated };
  }

  /** Stops the reply for a caller that cancelled; a reply that already ended stays as it is. */
  async #stopQuietly(): Promise<void> {
    try {
      await endReply(this.#http, this.#replyId, "stop");
    } catch (e) {
      if (!isCode(e, "reply_ended")) throw e;
    }
  }
}
