import { Module } from "@nestjs/common";
import { ChatServer } from "@pingspan/sdk/server";
import {
  ConfigurableModuleClass,
  MODULE_OPTIONS_TOKEN,
  type PingSpanModuleOptions,
} from "./pingspan.module-definition.js";

/**
 * PingSpan for a Nest application. Import it once, with `forRoot()` or `forRootAsync()`, and
 * inject the SDK's `ChatServer` by its class wherever the backend calls PingSpan. Its options
 * are exported too, for the guards of `@VerifyPingSpanWebhook()` and
 * `@VerifyPingSpanBeforeSend()` and `@VerifyPingSpanBeforeDelete()` in the app's controllers.
 */
@Module({
  providers: [
    {
      provide: ChatServer,
      inject: [MODULE_OPTIONS_TOKEN],
      useFactory: ({
        webhookSecret,
        beforeSendSecret,
        beforeDeleteSecret,
        ...options
      }: PingSpanModuleOptions) => new ChatServer(options),
    },
  ],
  exports: [ChatServer, MODULE_OPTIONS_TOKEN],
})
export class PingSpanModule extends ConfigurableModuleClass {}
