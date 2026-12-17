# @pingspan/ai

Stream a model's answer into a PingSpan conversation as an
[AI reply](https://pingspan.dev/docs/guides/stream-ai-replies/): the adapters turn
Vercel AI SDK, OpenAI and Anthropic streams into the text and agent status that
`chat.ai.reply` from `@pingspan/sdk/server` sends.

```sh
npm install @pingspan/ai @pingspan/sdk
```

```ts
import { fromAISDK } from "@pingspan/ai";
import { ChatServer } from "@pingspan/sdk/server";
import { streamText } from "ai";

const chat = new ChatServer({ apiKey: process.env.PINGSPAN_API_KEY! });

await chat.ai.reply(
  conversationId,
  (signal) => fromAISDK(streamText({ model, prompt, tools, abortSignal: signal })),
  { as: "concierge" },
);
```

- `fromAISDK(result)`: a `streamText` result, its `fullStream` or its `textStream`.
- `fromOpenAI(stream)`: Chat Completions or Responses, created with `stream: true`.
- `fromAnthropic(stream)`: `messages.stream()` or `messages.create({ stream: true })`.

Reasoning shows the agent as thinking, a tool call as using the tool (its name as words,
or your own `toolLabel`), and the text streams as it comes. Pass the signal to the model
call, so a member's Stop stops the tokens. The package imports no provider SDK.

Docs: https://pingspan.dev/docs/sdks/ai/
