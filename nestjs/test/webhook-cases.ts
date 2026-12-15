// The webhook, pre-send and pre-delete hook decorators in a real Nest HTTP server, on Express and on
// Fastify, run against each Nest major the package supports, as test/cases.ts is. Requests
// are signed the Standard Webhooks way (ADR-0005), as Chat Core signs them.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Controller, Module, Post } from "@nestjs/common";
import type { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import type {
  BeforeDeleteDecision,
  BeforeDeleteEvent,
  BeforeSendDecision,
  BeforeSendEvent,
  WebhookEvent,
} from "@pingspan/sdk/server";
import type * as Package from "../src/index.ts";

/** A test entry's own Nest major, and the package as it resolves it. */
export interface NestHttp {
  Module: typeof Module;
  Controller: typeof Controller;
  Post: typeof Post;
  NestFactory: typeof NestFactory;
  FastifyAdapter: typeof FastifyAdapter;
  pkg: typeof Package;
}

export const webhookSecret = `whsec_${Buffer.from("webhook secret for tests").toString("base64")}`;
export const beforeSendSecret = `whsec_${Buffer.from("pre-send hook secret for tests").toString("base64")}`;
export const beforeDeleteSecret = `whsec_${Buffer.from("pre-delete hook secret for tests").toString("base64")}`;

/** Headers for a request signed with `secret`, as Chat Core signs one, under a new webhook id. */
export function signed(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const id = `msg_${randomUUID()}`;
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${signature}`,
  };
}

export const userDeleted = JSON.stringify({
  id: "evt_1",
  type: "user.deleted",
  created_at: "2026-12-05T00:00:00Z",
  data: { user_id: "alice" },
});

export const beforeSend = JSON.stringify({
  type: "message.before_send",
  timestamp: "2026-12-05T00:00:00Z",
  data: {
    conversation_id: "conv_1",
    sender_id: "alice",
    message: {
      id: null,
      client_message_id: "c1",
      type: "text",
      text: "hello",
      attachments: [],
      parent_message_id: null,
      metadata: {},
    },
    context: [],
  },
});

export const beforeDelete = JSON.stringify({
  type: "message.before_delete",
  timestamp: "2026-12-14T00:00:00Z",
  data: {
    kind: "conversation",
    actor: { type: "server", user_id: null, via: "secret_key" },
    conversation_id: "cnv_1",
    message: null,
    user_id: null,
    attachment_ids: null,
  },
});

/** A pre-send request over Fastify's and Express's default body limits (1 MiB and 100 kB). */
function largeBeforeSend(): string {
  const draft = JSON.parse(beforeSend);
  draft.data.context = Array.from({ length: 20 }, (_, i) => ({
    id: `msg_${i}`,
    conversation_id: "conv_1",
    seq: i + 1,
    version: 1,
    client_message_id: null,
    sender_id: "bob",
    type: "text",
    text: "x".repeat(4000),
    attachments: [],
    parent_message_id: null,
    metadata: { padding: "y".repeat(60_000) },
    moderation: null,
    moderation_skipped: false,
    created_at: "2026-12-05T00:00:00Z",
    edited_at: null,
    deleted_at: null,
    reactions: [],
    link_preview: null,
  }));
  return JSON.stringify(draft);
}

/** An event whose sender-written metadata has keys a JSON parser may refuse as prototype pollution. */
const pollutedMetadata = `{"id":"evt_3","type":"user.deleted","created_at":"2026-12-05T00:00:00Z","data":{"user_id":"alice","__proto__":{"x":1},"constructor":{"prototype":{"y":2}}}}`;

/**
 * Applies method decorators to a class's methods without decorator syntax, which Node's type
 * stripping refuses.
 */
export function decorateMethods(
  cls: { prototype: object },
  methods: Record<string, MethodDecorator[]>,
) {
  for (const [name, decorators] of Object.entries(methods))
    Reflect.decorate(
      decorators,
      cls.prototype,
      name,
      Object.getOwnPropertyDescriptor(cls.prototype, name),
    );
}

export function webhookTests(nest: NestHttp): void {
  const { Module, Controller, Post, NestFactory, FastifyAdapter, pkg } = nest;

  /** What the handlers received, per test app. */
  const received: {
    events: (WebhookEvent | null)[];
    drafts: BeforeSendEvent[];
    deletes: BeforeDeleteEvent[];
  } = { events: [], drafts: [], deletes: [] };

  // The app's controller, decorated without decorator syntax, which Node's type stripping
  // refuses: Reflect.decorate is what TypeScript's emitted code calls.
  class HooksController {
    receive(event: WebhookEvent | null): void {
      received.events.push(event);
    }

    decide(event: BeforeSendEvent): BeforeSendDecision {
      received.drafts.push(event);
      return event.message.text === "hello"
        ? { action: "rewrite", text: "hi" }
        : { action: "allow" };
    }

    hold(event: BeforeDeleteEvent): BeforeDeleteDecision {
      received.deletes.push(event);
      return { action: "reject", reason: "Held." };
    }
  }
  decorateMethods(HooksController, {
    receive: [Post("events"), pkg.VerifyPingSpanWebhook()],
    decide: [Post("before-send"), pkg.VerifyPingSpanBeforeSend()],
    hold: [Post("before-delete"), pkg.VerifyPingSpanBeforeDelete()],
  });
  pkg.PingSpanWebhookEvent()(HooksController.prototype, "receive", 0);
  pkg.PingSpanBeforeSendEvent()(HooksController.prototype, "decide", 0);
  pkg.PingSpanBeforeDeleteEvent()(HooksController.prototype, "hold", 0);
  Controller("pingspan")(HooksController);

  class AppModule {}
  Module({
    imports: [
      pkg.PingSpanModule.forRoot({
        apiKey: "sk_test_unit",
        webhookSecret,
        beforeSendSecret,
        beforeDeleteSecret,
      }),
    ],
    controllers: [HooksController],
  })(AppModule);

  for (const platform of ["express", "fastify"] as const) {
    // Set up as the README says: body limits above the largest pre-send request, and
    // Fastify told to strip, not refuse, prototype keys in what senders wrote.
    const start = async (options: { rawBody: boolean }) => {
      let app: Awaited<ReturnType<typeof NestFactory.create>>;
      if (platform === "express") {
        const express = await NestFactory.create<NestExpressApplication>(AppModule, {
          ...options,
          logger: false,
        });
        express.useBodyParser("json", { limit: "4mb" });
        app = express;
      } else {
        const adapter = new FastifyAdapter({
          bodyLimit: 4 * 1024 * 1024,
          onProtoPoisoning: "remove",
          onConstructorPoisoning: "remove",
        });
        app = await NestFactory.create(AppModule, adapter, { ...options, logger: false });
      }
      await app.listen(0, "127.0.0.1");
      const url = (await app.getUrl()).replace("[::1]", "127.0.0.1");
      const post = (path: string, body: string, headers: Record<string, string>) =>
        fetch(`${url}/pingspan/${path}`, { method: "POST", body, headers });
      return { app, post };
    };

    test(`${platform}: a signed event reaches the handler typed, and is answered 200`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.events.length = 0;

      const response = await post("events", userDeleted, signed(webhookSecret, userDeleted));
      assert.equal(response.status, 200);
      assert.deepEqual(received.events, [
        {
          id: "evt_1",
          type: "user.deleted",
          createdAt: "2026-12-05T00:00:00Z",
          data: { userId: "alice" },
        },
      ]);
    });

    test(`${platform}: an event type the SDK does not know reaches the handler as null`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.events.length = 0;
      const body = JSON.stringify({ id: "evt_2", type: "later.added", data: {} });

      const response = await post("events", body, signed(webhookSecret, body));
      assert.equal(response.status, 200);
      assert.deepEqual(received.events, [null]);
    });

    test(`${platform}: a known event type without its data gets 400, so it is retried`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.events.length = 0;
      const body = JSON.stringify({
        id: "evt_4",
        type: "message.created",
        created_at: "2026-12-05T00:00:00Z",
        data: {},
      });

      const response = await post("events", body, signed(webhookSecret, body));
      assert.equal(response.status, 400);
      const noData = JSON.stringify({
        id: "evt_5",
        type: "user.deleted",
        created_at: "2026-12-05T00:00:00Z",
      });
      const withoutData = await post("events", noData, signed(webhookSecret, noData));
      assert.equal(withoutData.status, 400, "a known type without data is not an unknown event");
      assert.deepEqual(received.events, []);
    });

    test(`${platform}: a forged, tampered or stale request gets 401 and never runs the handler`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.events.length = 0;

      const forged = signed(
        `whsec_${Buffer.from("not the secret").toString("base64")}`,
        userDeleted,
      );
      assert.equal((await post("events", userDeleted, forged)).status, 401);
      const tampered = userDeleted.replace("alice", "mallory");
      assert.equal(
        (await post("events", tampered, signed(webhookSecret, userDeleted))).status,
        401,
      );
      const stale = signed(webhookSecret, userDeleted, Math.floor(Date.now() / 1000) - 600);
      assert.equal((await post("events", userDeleted, stale)).status, 401);
      assert.equal(
        (await post("events", userDeleted, { "content-type": "application/json" })).status,
        401,
      );
      assert.deepEqual(received.events, []);
    });

    test(`${platform}: the webhook secret does not verify the pre-send hook`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      assert.equal(
        (await post("before-send", beforeSend, signed(webhookSecret, beforeSend))).status,
        401,
      );
    });

    test(`${platform}: the pre-send hook gets the draft typed and answers its decision`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.drafts.length = 0;

      const response = await post("before-send", beforeSend, signed(beforeSendSecret, beforeSend));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { action: "rewrite", text: "hi" });
      assert.equal(received.drafts[0]?.message.text, "hello");
      assert.equal(received.drafts[0]?.senderId, "alice");
    });

    test(`${platform}: the pre-delete hook gets the delete typed and answers its decision`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.deletes.length = 0;

      const response = await post(
        "before-delete",
        beforeDelete,
        signed(beforeDeleteSecret, beforeDelete),
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { action: "reject", reason: "Held." });
      assert.equal(received.deletes[0]?.kind, "conversation");
      assert.deepEqual(received.deletes[0]?.actor, { type: "server", via: "secret_key" });
      assert.equal(
        (await post("before-delete", beforeDelete, signed(beforeSendSecret, beforeDelete))).status,
        401,
      );
      assert.equal(
        (await post("before-delete", beforeSend, signed(beforeDeleteSecret, beforeSend))).status,
        400,
      );
    });

    test(`${platform}: a signed body that is not a pre-send request gets 400`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      const response = await post(
        "before-send",
        userDeleted,
        signed(beforeSendSecret, userDeleted),
      );
      assert.equal(response.status, 400);
    });

    test(`${platform}: a pre-send request over the default body limits is verified and answered`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      const body = largeBeforeSend();
      assert.ok(body.length > 1024 * 1024);
      const response = await post("before-send", body, signed(beforeSendSecret, body));
      assert.equal(response.status, 200);
    });

    test(`${platform}: prototype keys in a signed body still verify`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      received.events.length = 0;
      const response = await post(
        "events",
        pollutedMetadata,
        signed(webhookSecret, pollutedMetadata),
      );
      assert.equal(response.status, 200);
      assert.equal(received.events.length, 1);
    });

    test(`${platform}: an unsigned request without a body gets 401, not a setup error`, async (t) => {
      const { app, post } = await start({ rawBody: true });
      t.after(() => app.close());
      assert.equal((await post("events", "", {})).status, 401);
      assert.equal((await post("events", "hello", { "content-type": "text/plain" })).status, 401);
    });

    test(`${platform}: an app created without rawBody answers 500 and never runs the handler`, async (t) => {
      const { app, post } = await start({ rawBody: false });
      t.after(() => app.close());
      received.events.length = 0;
      const response = await post("events", userDeleted, signed(webhookSecret, userDeleted));
      assert.equal(response.status, 500);
      assert.deepEqual(received.events, []);
    });
  }

  test("a malformed secret stops the application at startup, without repeating it", async () => {
    class BadSecret {}
    Module({
      imports: [
        pkg.PingSpanModule.forRoot({
          apiKey: "sk_test_unit",
          webhookSecret: "not-a-whsec-secret",
          beforeSendSecret,
        }),
      ],
      controllers: [HooksController],
    })(BadSecret);
    await assert.rejects(
      NestFactory.create(BadSecret, { logger: false, abortOnError: false }),
      (e: Error) =>
        /webhookSecret must be the whsec_/.test(e.message) && !e.message.includes("not-a-whsec"),
    );
  });

  test("a decorator whose secret is not configured stops the application at startup", async () => {
    class NoSecrets {}
    Module({
      imports: [pkg.PingSpanModule.forRoot({ apiKey: "sk_test_unit" })],
      controllers: [HooksController],
    })(NoSecrets);
    await assert.rejects(
      NestFactory.create(NoSecrets, { logger: false, abortOnError: false }),
      /webhookSecret/,
    );
  });
}
