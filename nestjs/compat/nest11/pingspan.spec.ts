// A CommonJS Nest 11 app's Jest 29 test, compiled by ts-jest: it loads @pingspan/nestjs and
// the server SDK with require(), which Jest 29 cannot do for an ES-module-only package
// (ADR-0038).
import "reflect-metadata";
import { Injectable, Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PingSpanModule } from "@pingspan/nestjs";
import { ChatServer } from "@pingspan/sdk/server";

@Injectable()
class ChatService {
  constructor(readonly chat: ChatServer) {}
}

@Module({
  imports: [PingSpanModule.forRoot({ apiKey: "sk_test_jest", baseUrl: "http://localhost:1/v1" })],
  providers: [ChatService],
})
class AppModule {}

test("a service gets ChatServer injected by its type, under Jest and CommonJS", async () => {
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  expect(app.get(ChatService).chat).toBeInstanceOf(ChatServer);
  expect(require.resolve("@pingspan/nestjs")).toMatch(/dist[\\/]cjs[\\/]index\.js$/);
});
