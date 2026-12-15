import { ConfigurableModuleBuilder } from "@nestjs/common";
import type { ChatServerOptions } from "@pingspan/sdk/server";

/** The SDK's options, and the secrets that verify what PingSpan sends to the app. */
export interface PingSpanModuleOptions extends ChatServerOptions {
  /** The `whsec_` secret of the app's webhook endpoint, for `@VerifyPingSpanWebhook()`. */
  webhookSecret?: string;
  /** The `whsec_` secret of the app's pre-send hook, for `@VerifyPingSpanBeforeSend()`. */
  beforeSendSecret?: string;
  /** The `whsec_` secret of the app's pre-delete hook, for `@VerifyPingSpanBeforeDelete()`. */
  beforeDeleteSecret?: string;
}

/**
 * `forRoot()` and `forRootAsync()`, from Nest's builder for dynamic modules. `forRoot`, as Nest's
 * own packages name it, because an application configures PingSpan once. The options token
 * is a registered symbol rather than the builder's random one, so the ES module and CommonJS
 * builds' guards find the options either build's module provides, and a missing import names
 * it in Nest's error.
 */
export const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN, OPTIONS_TYPE, ASYNC_OPTIONS_TYPE } =
  new ConfigurableModuleBuilder<PingSpanModuleOptions>({
    optionsInjectionToken: Symbol.for("@pingspan/nestjs.options"),
  })
    .setClassMethodName("forRoot")
    .setExtras({ isGlobal: false }, (definition, extras) => ({
      ...definition,
      global: extras.isGlobal,
    }))
    .build();
