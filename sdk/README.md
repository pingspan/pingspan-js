# @pingspan/sdk

The TypeScript SDK for [PingSpan](https://pingspan.dev) chat. One package has both clients:

- `@pingspan/sdk/server`: `ChatServer`, for your backend. Creates users and conversations,
  sends messages, signs user tokens and verifies webhooks, with retries and idempotency
  built in.
- `@pingspan/sdk`: `ChatClient`, for browsers and apps. Connects a signed-in user over a
  WebSocket and keeps their conversations, messages, typing and receipts in sync.

```sh
npm install @pingspan/sdk
```

Set your secret key and the API's address in your server's environment:

```sh
PINGSPAN_API_KEY=sk_test_…
PINGSPAN_API_URL=https://api.pingspan.dev/v1
```

```ts
import { ChatServer } from "@pingspan/sdk/server";

// Reads PINGSPAN_API_URL for the address; pass `baseUrl` to set it in code.
const server = new ChatServer({ apiKey: process.env.PINGSPAN_API_KEY! });

await server.users.upsert({ id: "alice", name: "Alice" });
await server.users.upsert({ id: "bob", name: "Bob" });
const conversation = await server.conversations.create({
  type: "direct",
  members: ["alice", "bob"],
});
```

Ships ES modules and CommonJS, with types. Start with the
[quickstart](https://pingspan.dev/docs/get-started/quickstart/), then the
[server](https://pingspan.dev/docs/sdks/typescript/server/) and
[browser](https://pingspan.dev/docs/sdks/typescript/browser/) guides. With React, use
[`@pingspan/react`](https://www.npmjs.com/package/@pingspan/react).

MIT licensed.
