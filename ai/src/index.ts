// @pingspan/ai: turns the streams of AI SDK, OpenAI and Anthropic into the source that
// `chat.ai.reply` from @pingspan/sdk/server streams into a conversation.
// It reads each provider's events by their documented shape and imports none of them,
// so an app installs only the provider it uses.
import type { ReplyChunk } from "@pingspan/sdk/server";

export type { ReplyChunk } from "@pingspan/sdk/server";

export interface AdapterOptions {
  /**
   * The label members see while the agent calls a tool, at most 80 characters. Defaults
   * to the tool's name as words: `search_flights` shows as "Search flights".
   */
  toolLabel?: (toolName: string) => string;
}

/** A provider's stream event or chunk, read by its documented fields. */
type Event = object;

/** `o[key]` when `o` is an object that has it, else undefined. */
function field(o: unknown, key: string): unknown {
  return typeof o === "object" && o !== null && Object.hasOwn(o, key)
    ? (Reflect.get(o, key) as unknown)
    : undefined;
}

function text(o: unknown, key: string): string | undefined {
  const value = field(o, key);
  return typeof value === "string" ? value : undefined;
}

/** A tool's name as words for people: `searchFlights` and `search_flights` read "Search flights". */
function words(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

const thinking: ReplyChunk = { type: "status", state: "thinking" };

function tool(name: string, opts: AdapterOptions): ReplyChunk {
  return { type: "status", state: "tool", label: (opts.toolLabel ?? words)(name) };
}

/** The error a stream reported, as an Error to throw. */
function failure(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  return new Error(text(error, "message") ?? fallback, { cause: error });
}

/**
 * Reads a Vercel AI SDK stream: the result of `streamText` (its `fullStream`), its
 * `fullStream`, or its `textStream`. Text deltas become text; reasoning shows the agent
 * `thinking`, a tool call shows `tool` with its label (the tool's `title`, else its name as
 * words), and a tool's result `thinking` until the model writes again. An `error` part
 * throws its error, so `chat.ai.reply` sets status `error`.
 *
 * @example
 * await chat.ai.reply(conversationId, (signal) =>
 *   fromAISDK(streamText({ model, prompt, tools, abortSignal: signal })),
 * { as: "concierge" });
 */
export async function* fromAISDK(
  stream: { readonly fullStream: AsyncIterable<Event> } | AsyncIterable<Event | string>,
  opts: AdapterOptions = {},
): AsyncGenerator<ReplyChunk, void, undefined> {
  const parts = "fullStream" in stream ? stream.fullStream : stream;
  // A tool's call already shown from the start of its input.
  const shown = new Set<string>();
  for await (const part of parts) {
    if (typeof part === "string") {
      yield part;
      continue;
    }
    switch (field(part, "type")) {
      case "text-delta": {
        const delta = text(part, "text");
        if (delta) yield delta;
        break;
      }
      case "reasoning-start":
        yield thinking;
        break;
      case "tool-input-start":
      case "tool-call": {
        const id = text(part, "id") ?? text(part, "toolCallId");
        if (id !== undefined && shown.has(id)) break;
        if (id !== undefined) shown.add(id);
        const title = text(part, "title");
        const name = text(part, "toolName") ?? "tool";
        yield title ? { type: "status", state: "tool", label: title } : tool(name, opts);
        break;
      }
      case "tool-result":
      case "tool-error":
        yield thinking;
        break;
      case "error":
        throw failure(field(part, "error"), "The model's stream failed.");
      case "abort":
        return;
    }
  }
}

/**
 * Reads an OpenAI stream: Chat Completions (`chat.completions.create({ stream: true })`)
 * or Responses (`responses.create({ stream: true })`, `responses.stream()`). Text deltas
 * and refusals become text; reasoning shows the agent `thinking`; a function, custom or
 * MCP tool call shows `tool` with its name as words, and a built-in tool (web search,
 * file search, code interpreter) its kind. An `error` or `response.failed` event throws.
 *
 * @example
 * await chat.ai.reply(conversationId, async (signal) =>
 *   fromOpenAI(await openai.responses.create({ model, input, stream: true }, { signal })),
 * { as: "concierge" });
 */
export async function* fromOpenAI(
  stream: AsyncIterable<Event>,
  opts: AdapterOptions = {},
): AsyncGenerator<ReplyChunk, void, undefined> {
  for await (const event of stream) {
    const choices = field(event, "choices");
    if (Array.isArray(choices)) {
      yield* chatCompletionChunk(choices, opts);
      continue;
    }
    switch (field(event, "type")) {
      case "response.output_text.delta":
      case "response.refusal.delta": {
        const delta = text(event, "delta");
        if (delta) yield delta;
        break;
      }
      case "response.output_item.added": {
        const item = field(event, "item");
        const kind = text(item, "type") ?? "";
        if (kind === "reasoning") yield thinking;
        else if (kind.endsWith("_call"))
          yield tool(text(item, "name") ?? kind.slice(0, -"_call".length), opts);
        break;
      }
      case "error":
        throw failure(event, "The model's stream failed.");
      case "response.failed":
        throw failure(field(field(event, "response"), "error"), "The model's response failed.");
    }
  }
}

/** One Chat Completions chunk: its first choice's text and the tool calls it starts. */
function* chatCompletionChunk(choices: unknown[], opts: AdapterOptions): Generator<ReplyChunk> {
  // With `n` above 1, a chunk carries any one choice, by its `index`: read the first's only.
  const first = choices.find((choice) => (field(choice, "index") ?? 0) === 0);
  const delta = field(first, "delta");
  const calls = field(delta, "tool_calls");
  if (Array.isArray(calls))
    for (const call of calls) {
      // Only a call's first delta carries its name.
      const name = text(field(call, "function"), "name") ?? text(field(call, "custom"), "name");
      if (name) yield tool(name, opts);
    }
  const content = text(delta, "content") || text(delta, "refusal");
  if (content) yield content;
}

/**
 * Reads an Anthropic Messages stream: `messages.stream()` or
 * `messages.create({ stream: true })`. Text deltas become text; a thinking block shows the
 * agent `thinking`; a tool use (client, server or MCP tool) shows `tool` with its name as
 * words. The SDK throws a stream's error itself.
 *
 * @example
 * await chat.ai.reply(conversationId, (signal) =>
 *   fromAnthropic(anthropic.messages.stream({ model, max_tokens, messages }, { signal })),
 * { as: "concierge" });
 */
export async function* fromAnthropic(
  stream: AsyncIterable<Event>,
  opts: AdapterOptions = {},
): AsyncGenerator<ReplyChunk, void, undefined> {
  for await (const event of stream) {
    const kind = field(event, "type");
    if (kind === "content_block_start") {
      const block = field(event, "content_block");
      const blockKind = text(block, "type") ?? "";
      if (blockKind === "thinking" || blockKind === "redacted_thinking") yield thinking;
      else if (blockKind.endsWith("tool_use")) yield tool(text(block, "name") ?? "tool", opts);
      else if (blockKind === "text") {
        const start = text(block, "text");
        if (start) yield start;
      }
    } else if (kind === "content_block_delta") {
      const delta = field(event, "delta");
      if (text(delta, "type") === "text_delta") {
        const chunk = text(delta, "text");
        if (chunk) yield chunk;
      }
    }
  }
}
