// The adapters against each provider's own stream shapes: fixtures are typed with the
// provider SDKs' published types, so a field they rename fails the type check, and the AI
// SDK runs for real on its mock model.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages";
import { jsonSchema, simulateReadableStream, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
// Through the build, as an app imports it.
import { fromAISDK, fromAnthropic, fromOpenAI, type ReplyChunk } from "../dist/esm/index.js";

async function collect(chunks: AsyncIterable<ReplyChunk>): Promise<ReplyChunk[]> {
  const out: ReplyChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

async function* from<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

test("fromAISDK reads a streamText run: thinking, a tool and its result, then the answer", async () => {
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: simulateReadableStream({
          chunks: [
            { type: "reasoning-start", id: "r1" },
            { type: "reasoning-delta", id: "r1", delta: "The user wants flights." },
            { type: "reasoning-end", id: "r1" },
            { type: "tool-input-start", id: "call_1", toolName: "search_flights" },
            { type: "tool-input-delta", id: "call_1", delta: '{"to":"LIS"}' },
            { type: "tool-input-end", id: "call_1" },
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "search_flights",
              input: '{"to":"LIS"}',
            },
            { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage },
          ],
        }),
      },
      {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Three flights " },
            { type: "text-delta", id: "t1", delta: "on Saturday." },
            { type: "text-end", id: "t1" },
            { type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage },
          ],
        }),
      },
    ],
  });
  const result = streamText({
    model,
    prompt: "Flights to Lisbon?",
    tools: {
      search_flights: tool({
        inputSchema: jsonSchema<{ to: string }>({
          type: "object",
          properties: { to: { type: "string" } },
        }),
        execute: async ({ to }) => ({ flights: 3, to }),
      }),
    },
    stopWhen: ({ steps }) => steps.length >= 2,
  });
  assert.deepEqual(await collect(fromAISDK(result)), [
    { type: "status", state: "thinking" },
    { type: "status", state: "tool", label: "Search flights" },
    { type: "status", state: "thinking" },
    "Three flights ",
    "on Saturday.",
  ]);
});

test("fromAISDK reads a textStream as plain text, and a tool label of your own", async () => {
  assert.deepEqual(await collect(fromAISDK(from(["Hi", " there"]))), ["Hi", " there"]);
  const parts = from([{ type: "tool-call", toolCallId: "c", toolName: "lookupOrder", input: {} }]);
  assert.deepEqual(await collect(fromAISDK(parts, { toolLabel: () => "Checking your order" })), [
    { type: "status", state: "tool", label: "Checking your order" },
  ]);
});

test("fromAISDK throws a stream's error part", async () => {
  const boom = new Error("overloaded");
  await assert.rejects(
    collect(fromAISDK(from([{ type: "error", error: boom }]))),
    (e) => e === boom,
  );
});

test("fromOpenAI reads Chat Completions chunks: tool calls by name, then content", async () => {
  const chunk = (delta: ChatCompletionChunk.Choice.Delta): ChatCompletionChunk => ({
    id: "c1",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt",
    choices: [{ index: 0, delta, finish_reason: null }],
  });
  const chunks = [
    chunk({
      role: "assistant",
      tool_calls: [
        { index: 0, id: "t", type: "function", function: { name: "get_weather", arguments: "" } },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":"Lisbon"}' } }] }),
    chunk({ content: "Sunny, " }),
    chunk({ content: "24°C." }),
  ];
  assert.deepEqual(await collect(fromOpenAI(from(chunks))), [
    { type: "status", state: "tool", label: "Get weather" },
    "Sunny, ",
    "24°C.",
  ]);
});

test("fromOpenAI reads Responses events: reasoning, a built-in tool, text, and a failure", async () => {
  const events: ResponseStreamEvent[] = [
    {
      type: "response.output_item.added",
      output_index: 0,
      sequence_number: 1,
      item: { type: "reasoning", id: "rs", summary: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 1,
      sequence_number: 2,
      item: {
        type: "web_search_call",
        id: "ws",
        status: "in_progress",
        action: { type: "search", query: "Lisbon flights" },
      },
    },
    {
      type: "response.output_text.delta",
      item_id: "m",
      output_index: 2,
      content_index: 0,
      delta: "Found three.",
      logprobs: [],
      sequence_number: 3,
    },
    {
      type: "error",
      code: "server_error",
      message: "The server had an error",
      param: null,
      sequence_number: 4,
    },
  ];
  const seen: ReplyChunk[] = [];
  await assert.rejects(
    (async () => {
      for await (const chunk of fromOpenAI(from(events))) seen.push(chunk);
    })(),
    /The server had an error/,
  );
  assert.deepEqual(seen, [
    { type: "status", state: "thinking" },
    { type: "status", state: "tool", label: "Web search" },
    "Found three.",
  ]);
});

test("fromAnthropic reads thinking, a tool use and text deltas", async () => {
  const events: RawMessageStreamEvent[] = [
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    },
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "tu",
        name: "search_flights",
        input: {},
        caller: { type: "direct" },
      },
    },
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "text", text: "", citations: null },
    },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Three " } },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: "{}" },
    },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "flights." } },
  ];
  assert.deepEqual(await collect(fromAnthropic(from(events))), [
    { type: "status", state: "thinking" },
    { type: "status", state: "tool", label: "Search flights" },
    "Three ",
    "flights.",
  ]);
});
