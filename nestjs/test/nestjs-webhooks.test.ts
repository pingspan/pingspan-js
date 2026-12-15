// PingSpan's requests through Nest's own @nestjs/webhooks (Nest 12): its `standard` scheme
// verifies Chat Core's signatures, its inbox skips a redelivered webhook id, and the package's
// pipes type the payloads.
import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Controller, Module, Post } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { OutboxModule } from "@nestjs/outbox";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { VerifyWebhook, WebhookPayload, WebhooksModule } from "@nestjs/webhooks";
import type {
  BeforeDeleteDecision,
  BeforeDeleteEvent,
  BeforeSendDecision,
  BeforeSendEvent,
  WebhookEvent,
} from "@pingspan/sdk/server";
import {
  PingSpanBeforeDeleteEventPipe,
  PingSpanBeforeSendEventPipe,
  PingSpanWebhookEventPipe,
} from "../dist/esm/index.js";
import {
  beforeDelete,
  beforeDeleteSecret,
  beforeSend,
  beforeSendSecret,
  decorateMethods,
  webhookSecret as secret,
  signed,
  userDeleted,
} from "./webhook-cases.ts";

const received: (WebhookEvent | null)[] = [];

class HooksController {
  receive(event: WebhookEvent | null): void {
    received.push(event);
  }

  decide(event: BeforeSendEvent): BeforeSendDecision {
    return event.message.text === "hello"
      ? { action: "reject", reason: "no" }
      : { action: "allow" };
  }

  hold(event: BeforeDeleteEvent): BeforeDeleteDecision {
    return event.kind === "conversation"
      ? { action: "reject", reason: "Held." }
      : { action: "allow" };
  }
}
decorateMethods(HooksController, {
  receive: [Post("events"), VerifyWebhook("pingspan")],
  decide: [Post("before-send"), VerifyWebhook("pingspan-before-send")],
  hold: [Post("before-delete"), VerifyWebhook("pingspan-before-delete")],
});
WebhookPayload(PingSpanWebhookEventPipe)(HooksController.prototype, "receive", 0);
WebhookPayload(PingSpanBeforeSendEventPipe)(HooksController.prototype, "decide", 0);
WebhookPayload(PingSpanBeforeDeleteEventPipe)(HooksController.prototype, "hold", 0);
Controller("pingspan")(HooksController);

class AppModule {}
Module({
  imports: [
    OutboxModule.forRoot(),
    WebhooksModule.forRoot({
      outgoing: false,
      receivers: {
        pingspan: { scheme: "standard", secret },
        // A pre-send request is answered every time: a retry after a timeout needs the decision.
        "pingspan-before-send": { scheme: "standard", secret: beforeSendSecret, dedupe: false },
        "pingspan-before-delete": {
          scheme: "standard",
          secret: beforeDeleteSecret,
          dedupe: false,
        },
      },
    }),
  ],
  controllers: [HooksController],
})(AppModule);

for (const platform of ["express", "fastify"] as const) {
  test(`${platform}: Nest's standard scheme verifies PingSpan's events, skips a redelivery, and the pipes type them`, async (t) => {
    const app =
      platform === "fastify"
        ? await NestFactory.create(AppModule, new FastifyAdapter(), {
            rawBody: true,
            logger: false,
            abortOnError: false,
          })
        : await NestFactory.create(AppModule, {
            rawBody: true,
            logger: false,
            abortOnError: false,
          });
    await app.listen(0, "127.0.0.1");
    t.after(() => app.close());
    const url = (await app.getUrl()).replace("[::1]", "127.0.0.1");
    received.length = 0;
    const headers = signed(secret, userDeleted);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${url}/pingspan/events`, {
        method: "POST",
        body: userDeleted,
        headers,
      });
      assert.ok(response.ok, `delivery ${attempt + 1} answered ${response.status}`);
    }
    assert.deepEqual(received, [
      {
        id: "evt_1",
        type: "user.deleted",
        createdAt: "2026-12-05T00:00:00Z",
        data: { userId: "alice" },
      },
    ]);

    // A retry carries the same webhook-id and still gets the decision: the hook's receiver
    // does not dedupe.
    const hookHeaders = signed(beforeSendSecret, beforeSend);
    for (let attempt = 0; attempt < 2; attempt++) {
      const decision = await fetch(`${url}/pingspan/before-send`, {
        method: "POST",
        body: beforeSend,
        headers: hookHeaders,
      });
      assert.deepEqual(await decision.json(), { action: "reject", reason: "no" });
    }

    const deleteHeaders = signed(beforeDeleteSecret, beforeDelete);
    for (let attempt = 0; attempt < 2; attempt++) {
      const held = await fetch(`${url}/pingspan/before-delete`, {
        method: "POST",
        body: beforeDelete,
        headers: deleteHeaders,
      });
      assert.deepEqual(await held.json(), { action: "reject", reason: "Held." });
    }
  });
}
