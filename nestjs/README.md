# @pingspan/nestjs

PingSpan for a [NestJS](https://nestjs.com) backend: the server SDK, configured once and
injected where you need it.

Install it with the SDK:

```sh
pnpm add @pingspan/nestjs @pingspan/sdk
```

`@pingspan/sdk` is a peer dependency: your app imports `ChatServer` from it, and the module
provides that same class.

```ts
// app.module.ts
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { PingSpanModule } from "@pingspan/nestjs";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PingSpanModule.forRootAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        apiKey: config.getOrThrow("PINGSPAN_API_KEY"),
        baseUrl: config.get("PINGSPAN_API_URL"),
      }),
    }),
  ],
})
export class AppModule {}
```

```ts
// chat.service.ts
import { Injectable } from "@nestjs/common";
import { ChatServer } from "@pingspan/sdk/server";

@Injectable()
export class ChatService {
  constructor(private readonly chat: ChatServer) {}

  /** Called when one of your users opens the chat: their PingSpan user and a token for the app. */
  async openChat(user: { id: string; name: string }) {
    await this.chat.users.upsert({ id: user.id, name: user.name });
    return this.chat.tokens.create({ userId: user.id });
  }
}
```

`forRoot(options)` takes the same options directly. A key that is not a secret key (`sk_`)
stops the application at startup. Works with Nest 11 and 12, from ES modules or
CommonJS.

## Webhooks and hooks

PingSpan signs what it sends to your app (Standard Webhooks). Verify it on the raw body:
create the app with `rawBody: true` and give the module the secrets PingSpan returned when
you created the webhook endpoint, the pre-send hook and the pre-delete hook.

```ts
// main.ts: the adapter options are explained below
const app = await NestFactory.create(
  AppModule,
  new FastifyAdapter({
    bodyLimit: 4 * 1024 * 1024,
    onProtoPoisoning: "remove",
    onConstructorPoisoning: "remove",
  }),
  { rawBody: true },
);

// app.module.ts: in forRootAsync's useFactory, with isGlobal: true when the controller
// below lives in another module than the one that imports PingSpanModule
({
  apiKey: config.getOrThrow("PINGSPAN_API_KEY"),
  webhookSecret: config.getOrThrow("PINGSPAN_WEBHOOK_SECRET"),
  beforeSendSecret: config.getOrThrow("PINGSPAN_BEFORE_SEND_SECRET"),
  beforeDeleteSecret: config.getOrThrow("PINGSPAN_BEFORE_DELETE_SECRET"),
});

// pingspan.controller.ts
import { Controller, Post } from "@nestjs/common";
import {
  PingSpanBeforeDeleteEvent,
  PingSpanBeforeSendEvent,
  PingSpanWebhookEvent,
  VerifyPingSpanBeforeDelete,
  VerifyPingSpanBeforeSend,
  VerifyPingSpanWebhook,
} from "@pingspan/nestjs";
import type {
  BeforeDeleteDecision,
  BeforeDeleteEvent,
  BeforeSendDecision,
  BeforeSendEvent,
  WebhookEvent,
} from "@pingspan/sdk/server";

@Controller("pingspan")
export class PingSpanController {
  @Post("events")
  @VerifyPingSpanWebhook()
  async receive(@PingSpanWebhookEvent() event: WebhookEvent | null) {
    if (!event) return; // a type this SDK version does not know: answered 200 too
    // Deliveries are retried until a 2xx: drop an event.id you already handled.
  }

  @Post("before-send")
  @VerifyPingSpanBeforeSend()
  decide(@PingSpanBeforeSendEvent() draft: BeforeSendEvent): BeforeSendDecision {
    return draft.message.text?.includes("spam")
      ? { action: "reject", reason: "looks like spam" }
      : { action: "allow" };
  }

  @Post("before-delete")
  @VerifyPingSpanBeforeDelete()
  hold(@PingSpanBeforeDeleteEvent() event: BeforeDeleteEvent): BeforeDeleteDecision {
    return isOnHold(event) // your own legal-hold check
      ? { action: "reject", reason: "This chat is on hold." }
      : { action: "allow" };
  }
}
```

A request that fails verification gets 401 and never reaches the handler. A signed body of a
known event type whose `data` is missing or cannot be read gets 400, so PingSpan retries it
rather than the handler losing it. The SDK does not check each of the type's fields. A
pre-send request can reach about 3 MiB, and the message's metadata is whatever the sender wrote, so set the
body parser for these routes:

- Fastify: `new FastifyAdapter({ bodyLimit: 4 * 1024 * 1024, onProtoPoisoning: "remove",
  onConstructorPoisoning: "remove" })`. Fastify's defaults refuse bodies over 1 MiB and
  answer 400 to a body with a `__proto__` or `constructor.prototype` key, so a signed delivery
  would be refused and retried. The signature is checked on the raw body either way.
- Express: `app.useBodyParser("json", { limit: "4mb" })`, since Express stops at 100 kB.

The typed event is read from the raw body, not from `request.body`, so a message's metadata
keeps any `__proto__` or `constructor` key the sender wrote, as an own property. Treat it as
untrusted input: don't deep-merge it into your own objects.

If your app has a global authentication
guard, mark these routes public the way your app does: the signature is their
authentication.

### With Nest's `@nestjs/webhooks` (Nest 12)

`@nestjs/webhooks` verifies Standard Webhooks itself and skips redeliveries through its
inbox. Register PingSpan as a receiver and type the payloads with the package's pipes:

```ts
// app.module.ts imports: the inbox that skips redeliveries lives in @nestjs/outbox
OutboxModule.forRoot(),
WebhooksModule.forRoot({
  outgoing: false,
  receivers: {
    pingspan: { scheme: "standard", secret: process.env.PINGSPAN_WEBHOOK_SECRET! },
    // A retried pre-send request needs its decision again.
    "pingspan-before-send": {
      scheme: "standard",
      secret: process.env.PINGSPAN_BEFORE_SEND_SECRET!,
      dedupe: false,
    },
    "pingspan-before-delete": {
      scheme: "standard",
      secret: process.env.PINGSPAN_BEFORE_DELETE_SECRET!,
      dedupe: false,
    },
  },
}),

@Post("events")
@HttpCode(200)
@VerifyWebhook("pingspan")
receive(@WebhookPayload(PingSpanWebhookEventPipe) event: WebhookEvent | null) {}
```
