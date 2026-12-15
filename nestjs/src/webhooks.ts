// Verifies the requests PingSpan sends to the app's own controllers: event webhooks and the
// pre-send and pre-delete hooks, all signed as Standard Webhooks (ADR-0005). The SDK checks the signature on
// the raw body; these guards and parameter decorators put it in Nest's request pipeline.
import {
  applyDecorators,
  BadRequestException,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  type PipeTransform,
  type RawBodyRequest,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import {
  assertWebhookSecret,
  type BeforeDeleteEvent,
  type BeforeSendEvent,
  toBeforeDeleteEvent,
  toBeforeSendEvent,
  toWebhookEvent,
  verifyWebhook,
  type WebhookEvent,
  type WebhookHeaders,
  WebhookVerificationError,
} from "@pingspan/sdk/server";
import { MODULE_OPTIONS_TOKEN, type PingSpanModuleOptions } from "./pingspan.module-definition.js";

/**
 * Where a guard leaves what it verified on the request, for the parameter decorators, as
 * Nest's guards leave `request.user`. Registered symbols, so the ES module and CommonJS
 * builds share them when an app loads both.
 */
const WEBHOOK_EVENT: unique symbol = Symbol.for("@pingspan/nestjs.webhookEvent");
const BEFORE_SEND_EVENT: unique symbol = Symbol.for("@pingspan/nestjs.beforeSendEvent");
const BEFORE_DELETE_EVENT: unique symbol = Symbol.for("@pingspan/nestjs.beforeDeleteEvent");

type SignedRequest = RawBodyRequest<{
  headers: WebhookHeaders;
  body?: unknown;
  [WEBHOOK_EVENT]?: WebhookEvent | null;
  [BEFORE_SEND_EVENT]?: BeforeSendEvent;
  [BEFORE_DELETE_EVENT]?: BeforeDeleteEvent;
}>;

/** The verified body, from the bytes PingSpan signed; 401 when the signature does not hold. */
async function verifiedBody(secret: string, request: SignedRequest): Promise<unknown> {
  try {
    return await verifyWebhook(secret, rawBody(request), request.headers);
  } catch (e) {
    if (e instanceof WebhookVerificationError) throw new UnauthorizedException();
    throw e;
  }
}

/**
 * The bytes as received. The body parser keeps them only when the app was created with
 * `rawBody: true`. PingSpan always sends a JSON body, so one the parser read into an object
 * without keeping its bytes means the app is set up wrong; any other request verifies as no
 * bytes, and fails like every request PingSpan did not sign.
 */
function rawBody(request: SignedRequest): Uint8Array {
  if (request.rawBody) return request.rawBody;
  if (typeof request.body === "object" && request.body !== null)
    throw new Error(
      "PingSpan's signature covers the raw body: create the app with NestFactory.create(AppModule, { rawBody: true }), and raise its body limit with app.useBodyParser() rather than a JSON parser of the app's own, which reads the body before Nest keeps its bytes.",
    );
  return new Uint8Array();
}

/** The secret, checked when Nest builds the guard: a missing or malformed one stops startup. */
function required(secret: string | undefined, name: string, decorator: string): string {
  if (!secret) throw new Error(`PingSpanModule needs ${name} for ${decorator}.`);
  try {
    assertWebhookSecret(secret);
  } catch {
    throw new Error(`PingSpanModule's ${name} must be the whsec_ secret PingSpan returned.`);
  }
  return secret;
}

/**
 * The verified body, typed. A known type whose data is missing or cannot be read, which PingSpan
 * never sends, gets 400: the delivery is retried and shows as failed, rather than acknowledged and lost.
 */
function typed<T>(toEvent: (payload: unknown) => T, payload: unknown): T {
  try {
    return toEvent(payload);
  } catch {
    throw new BadRequestException();
  }
}

/** A hook request, verified and typed; 400 for a signed body that is not this hook's. */
async function hookEvent<T>(
  secret: string,
  request: SignedRequest,
  toEvent: (payload: unknown) => T | null,
): Promise<T> {
  const event = typed(toEvent, await verifiedBody(secret, request));
  if (!event) throw new BadRequestException();
  return event;
}

/** A hook payload another verifier checked, typed; 400 when it is not this hook's. */
function hookPayload<T>(toEvent: (payload: unknown) => T | null, payload: unknown): T {
  const event = typed(toEvent, payload);
  if (!event) throw new BadRequestException();
  return event;
}

/** What the route's guard verified; a parameter decorator without its guard is a wiring mistake. */
function stored<T>(value: T | undefined, decorator: string, guard: string): T {
  if (value === undefined) throw new Error(`${decorator} needs ${guard} on the same route.`);
  return value;
}

/** The request a parameter decorator reads. */
const signedRequest = (context: ExecutionContext): SignedRequest =>
  context.switchToHttp().getRequest<SignedRequest>();

@Injectable()
class PingSpanWebhookGuard implements CanActivate {
  readonly #secret: string;

  constructor(@Inject(MODULE_OPTIONS_TOKEN) options: PingSpanModuleOptions) {
    this.#secret = required(options.webhookSecret, "webhookSecret", "@VerifyPingSpanWebhook()");
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SignedRequest>();
    request[WEBHOOK_EVENT] = typed(toWebhookEvent, await verifiedBody(this.#secret, request));
    return true;
  }
}

@Injectable()
class PingSpanBeforeSendGuard implements CanActivate {
  readonly #secret: string;

  constructor(@Inject(MODULE_OPTIONS_TOKEN) options: PingSpanModuleOptions) {
    this.#secret = required(
      options.beforeSendSecret,
      "beforeSendSecret",
      "@VerifyPingSpanBeforeSend()",
    );
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SignedRequest>();
    request[BEFORE_SEND_EVENT] = await hookEvent(this.#secret, request, toBeforeSendEvent);
    return true;
  }
}

@Injectable()
class PingSpanBeforeDeleteGuard implements CanActivate {
  readonly #secret: string;

  constructor(@Inject(MODULE_OPTIONS_TOKEN) options: PingSpanModuleOptions) {
    this.#secret = required(
      options.beforeDeleteSecret,
      "beforeDeleteSecret",
      "@VerifyPingSpanBeforeDelete()",
    );
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SignedRequest>();
    request[BEFORE_DELETE_EVENT] = await hookEvent(this.#secret, request, toBeforeDeleteEvent);
    return true;
  }
}

/**
 * Receives PingSpan's event webhooks on this route: a request whose signature, timestamp or
 * body does not hold up gets 401 and never reaches the handler, which answers 200. A signed
 * body of a known type whose data is missing or cannot be read gets 400, so it is retried. Read the
 * event with `@PingSpanWebhookEvent()`. Deliveries are retried until a 2xx, so drop an event
 * whose `id` you already handled.
 */
export const VerifyPingSpanWebhook = (): MethodDecorator =>
  applyDecorators(UseGuards(PingSpanWebhookGuard), HttpCode(HttpStatus.OK));

/**
 * Answers PingSpan's pre-send hook on this route: the handler gets the draft with
 * `@PingSpanBeforeSendEvent()` and returns a `BeforeSendDecision`, sent as JSON with 200.
 */
export const VerifyPingSpanBeforeSend = (): MethodDecorator =>
  applyDecorators(UseGuards(PingSpanBeforeSendGuard), HttpCode(HttpStatus.OK));

/**
 * Answers PingSpan's pre-delete hook on this route (ADR-0087): the handler gets what is about
 * to be deleted with `@PingSpanBeforeDeleteEvent()` and returns a `BeforeDeleteDecision`,
 * sent as JSON with 200.
 */
export const VerifyPingSpanBeforeDelete = (): MethodDecorator =>
  applyDecorators(UseGuards(PingSpanBeforeDeleteGuard), HttpCode(HttpStatus.OK));

/**
 * The verified event, typed, in a `@VerifyPingSpanWebhook()` handler: a `WebhookEvent`, or null
 * for an event type this SDK version does not know, which the handler answers 200 too.
 */
export const PingSpanWebhookEvent = createParamDecorator(
  (_: unknown, context: ExecutionContext): WebhookEvent | null =>
    stored(
      signedRequest(context)[WEBHOOK_EVENT],
      "@PingSpanWebhookEvent()",
      "@VerifyPingSpanWebhook()",
    ),
);

/** The verified draft, typed, in a `@VerifyPingSpanBeforeSend()` handler. */
export const PingSpanBeforeSendEvent = createParamDecorator(
  (_: unknown, context: ExecutionContext): BeforeSendEvent =>
    stored(
      signedRequest(context)[BEFORE_SEND_EVENT],
      "@PingSpanBeforeSendEvent()",
      "@VerifyPingSpanBeforeSend()",
    ),
);

/** The verified delete, typed, in a `@VerifyPingSpanBeforeDelete()` handler. */
export const PingSpanBeforeDeleteEvent = createParamDecorator(
  (_: unknown, context: ExecutionContext): BeforeDeleteEvent =>
    stored(
      signedRequest(context)[BEFORE_DELETE_EVENT],
      "@PingSpanBeforeDeleteEvent()",
      "@VerifyPingSpanBeforeDelete()",
    ),
);

/**
 * For Nest's own `@nestjs/webhooks` (Nest 12), whose `@VerifyWebhook()` verifies the request
 * and skips redeliveries: types the verified payload as a `WebhookEvent`, or null for an event
 * type this SDK version does not know, and answers 400 for a known type whose data is missing or cannot be read.
 * `@WebhookPayload(PingSpanWebhookEventPipe)`.
 */
@Injectable()
export class PingSpanWebhookEventPipe implements PipeTransform<unknown, WebhookEvent | null> {
  transform(payload: unknown): WebhookEvent | null {
    return typed(toWebhookEvent, payload);
  }
}

/**
 * For Nest's own `@nestjs/webhooks`: types a verified pre-send hook payload, and answers 400
 * for one that is not a pre-send request. `@WebhookPayload(PingSpanBeforeSendEventPipe)`.
 */
@Injectable()
export class PingSpanBeforeSendEventPipe implements PipeTransform<unknown, BeforeSendEvent> {
  transform(payload: unknown): BeforeSendEvent {
    return hookPayload(toBeforeSendEvent, payload);
  }
}

/**
 * For Nest's own `@nestjs/webhooks`: types a verified pre-delete hook payload, and answers 400
 * for one that is not a pre-delete request. `@WebhookPayload(PingSpanBeforeDeleteEventPipe)`.
 */
@Injectable()
export class PingSpanBeforeDeleteEventPipe implements PipeTransform<unknown, BeforeDeleteEvent> {
  transform(payload: unknown): BeforeDeleteEvent {
    return hookPayload(toBeforeDeleteEvent, payload);
  }
}
