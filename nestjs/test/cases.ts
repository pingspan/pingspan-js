// The module's wiring in a real Nest application context, run against each Nest major the
// package supports: test/nest12.test.ts here, and compat/nest11 with its own Nest and its own copy of the package. The calls ChatServer makes are the SDK's,
// which the e2e journey nestjs.test.ts runs against the stack.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Module, ModuleMetadata } from "@nestjs/common";
import type { Test } from "@nestjs/testing";
import { ChatServer } from "@pingspan/sdk/server";
import type { PingSpanModule } from "../src/index.ts";

/**
 * What a test entry passes in: its own Nest major's exports, and the package as it resolves
 * it. Typed by Nest 12's declarations, which the older majors' match for what the cases use.
 */
export interface Nest {
  Module: typeof Module;
  Test: typeof Test;
  PingSpanModule: typeof PingSpanModule;
}

export function moduleTests({ Module, Test, PingSpanModule }: Nest): void {
  const options = { apiKey: "sk_test_unit", baseUrl: "http://localhost:1/v1" };

  /** A module class, built without decorator syntax, which Node's type stripping refuses. */
  function module(metadata: ModuleMetadata) {
    const cls = class {};
    Module(metadata)(cls);
    return cls;
  }

  /** A module of the app's that injects ChatServer without importing PingSpanModule. */
  const Feature = module({
    providers: [{ provide: "uses", inject: [ChatServer], useFactory: (chat: ChatServer) => chat }],
  });

  test("forRoot provides ChatServer to the module that imports it", async () => {
    const app = await Test.createTestingModule({
      imports: [PingSpanModule.forRoot(options)],
    }).compile();
    assert.ok(app.get(ChatServer) instanceof ChatServer);
  });

  test("forRootAsync builds the options from the app's own providers", async () => {
    const Config = module({
      providers: [{ provide: "config", useValue: options }],
      exports: ["config"],
    });
    const app = await Test.createTestingModule({
      imports: [
        PingSpanModule.forRootAsync({
          imports: [Config],
          inject: ["config"],
          useFactory: (config: typeof options) => config,
        }),
      ],
    }).compile();
    assert.ok(app.get(ChatServer) instanceof ChatServer);
  });

  test("isGlobal makes ChatServer injectable in every module", async () => {
    const app = await Test.createTestingModule({
      imports: [PingSpanModule.forRoot({ ...options, isGlobal: true }), Feature],
    }).compile();
    assert.equal(app.get("uses"), app.get(ChatServer));
  });

  test("without isGlobal, a module that does not import PingSpanModule cannot inject it", async () => {
    await assert.rejects(
      Test.createTestingModule({ imports: [PingSpanModule.forRoot(options), Feature] }).compile(),
      /ChatServer/,
    );
  });

  test("a key that is not a secret key stops the application at startup", async () => {
    await assert.rejects(
      Test.createTestingModule({
        imports: [PingSpanModule.forRoot({ ...options, apiKey: "pk_test_unit" })],
      }).compile(),
      /secret API key/,
    );
  });
}
