// Every failure is a ChatError with a stable code, so callers (and agents) can
// branch on `code` instead of parsing messages.

/** What a ChatError knows besides its message, code and status; each field is optional. */
export interface ChatErrorDetails {
  /** The id the API gave the request, to find it in the request log. */
  requestId?: string | null;
  /** The page that explains the error's code. */
  docUrl?: string | null;
  /** See `ChatError.mayHaveApplied`. */
  mayHaveApplied?: boolean;
  /** See `ChatError.retryAfterMs`. */
  retryAfterMs?: number | null;
  /** See `ChatError.idempotencyKey`. */
  idempotencyKey?: string | null;
  /** See `ChatError.clientMessageId`. */
  clientMessageId?: string | null;
  /** See `ChatError.keyGenerated`. */
  keyGenerated?: boolean;
}

export class ChatError extends Error {
  readonly requestId: string | null;
  readonly docUrl: string | null;
  /**
   * Whether the request may have been applied despite this error: true when any attempt
   * lost its answer, got a 5xx or got an unreadable success, even if a later retry was
   * refused, and when its Idempotency-Key belongs to a request that is still running.
   * False when the API refused the request, so nothing changed, and for errors that are
   * not about a REST request.
   */
  readonly mayHaveApplied: boolean;
  /**
   * How long to wait before retrying, in milliseconds, when the API said so: a 429's
   * Retry-After, or the socket's `retry_after_ms` (such as `send_limit_exceeded`).
   */
  readonly retryAfterMs: number | null;
  /**
   * The Idempotency-Key the SDK sent, on an error of a write that may have been applied.
   * Pass it back as `idempotencyKey` within 24 hours to get the write's answer without
   * repeating it.
   */
  readonly idempotencyKey: string | null;
  /**
   * The client_message_id the SDK sent, on an error of a server send that may have been
   * applied. Pass it back as `clientMessageId` to get the stored message instead of a
   * second one.
   */
  readonly clientMessageId: string | null;
  /**
   * True when the SDK made up the request's key (`idempotencyKey` or `clientMessageId`)
   * because the call passed none. Calling the method again sends a new key and may apply
   * the write twice, so `retryable` is false: retry by passing the key back.
   */
  readonly keyGenerated: boolean;

  constructor(message: string, code: string, status: number, details?: ChatErrorDetails);
  /** @deprecated Pass the details as an object: `{ requestId, docUrl, mayHaveApplied, ... }`. */
  constructor(
    message: string,
    code: string,
    status: number,
    requestId: string | null | undefined,
    docUrl?: string | null,
    mayHaveApplied?: boolean,
    retryAfterMs?: number | null,
    idempotencyKey?: string | null,
    keyGenerated?: boolean,
  );
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    // Positional callers may pass requestId as undefined and still mean the arguments after it.
    details?: ChatErrorDetails | string | null,
    docUrl: string | null = null,
    mayHaveApplied = false,
    retryAfterMs: number | null = null,
    idempotencyKey: string | null = null,
    keyGenerated = false,
  ) {
    super(message);
    this.name = "ChatError";
    const d: ChatErrorDetails =
      typeof details === "object" && details !== null
        ? details
        : {
            requestId: details ?? null,
            docUrl,
            mayHaveApplied,
            retryAfterMs,
            idempotencyKey,
            keyGenerated,
          };
    this.requestId = d.requestId ?? null;
    this.docUrl = d.docUrl ?? null;
    this.mayHaveApplied = d.mayHaveApplied ?? false;
    this.retryAfterMs = d.retryAfterMs ?? null;
    this.idempotencyKey = d.idempotencyKey ?? null;
    this.clientMessageId = d.clientMessageId ?? null;
    this.keyGenerated = d.keyGenerated ?? false;
  }

  /** The error's details, to build another error from it. */
  get details(): Required<ChatErrorDetails> {
    return {
      requestId: this.requestId,
      docUrl: this.docUrl,
      mayHaveApplied: this.mayHaveApplied,
      retryAfterMs: this.retryAfterMs,
      idempotencyKey: this.idempotencyKey,
      clientMessageId: this.clientMessageId,
      keyGenerated: this.keyGenerated,
    };
  }

  /**
   * Whether retrying the same request (same client_message_id or Idempotency-Key) is safe
   * and useful. When `retryAfterMs` is set, retry only after that wait: a send over a
   * daily limit is refused until UTC midnight, and a key whose first request still runs
   * (`idempotency_key_in_use`) is free once it ends. False for a write whose key the SDK
   * made up (`keyGenerated`), since a plain retry would send a new key, and for a send
   * refused while its organization is at its monthly limit (`usage_limit_reached`), which
   * lasts until an owner raises the limit or the month ends, for a test send refused at the
   * test message limit (`test_limit_reached`), which lasts until the month ends, and for an upload past the
   * environment's storage (`storage_limit_reached`), which lasts until files are removed.
   */
  get retryable(): boolean {
    return (
      !this.keyGenerated &&
      (this.status >= 500 ||
        (this.status === 429 &&
          this.code !== "usage_limit_reached" &&
          this.code !== "test_limit_reached" &&
          this.code !== "storage_limit_reached") ||
        this.code === "network_error" ||
        this.code === "offline" ||
        this.code === "idempotency_key_in_use")
    );
  }
}

/** The sentence the message of a keyed write that may have been applied ends with. */
export const idempotencyRetryHint = (key: string): string =>
  ` Retry with idempotencyKey ${key} within 24 hours to get its answer.`;

/** The sentence the message of a server send that may have been stored ends with. */
export const clientMessageIdRetryHint = (id: string): string =>
  ` Send it again with clientMessageId ${id} to get the stored message instead of a second one.`;

/**
 * The prefixes of credentials only a server may hold: a secret API key (`sk_`), the hosted
 * MCP server's agent connection token (`ac_`), and the command line's session (`cs_`) and
 * environment (`ct_`) tokens.
 */
const SERVER_CREDENTIAL_PREFIXES = ["sk_", "ac_", "cs_", "ct_"];

/** Whether `token` is a credential only a server may hold, never a device. */
export const isServerCredential = (token: string): boolean =>
  SERVER_CREDENTIAL_PREFIXES.some((prefix) => token.startsWith(prefix));

/** A ChatClient was given a server credential, by string or from its token function. */
export class SecretKeyInClientError extends ChatError {
  constructor() {
    super(
      "ChatClient must not be given a secret API key (sk_...) or another server credential (ac_, cs_ or ct_). Mint a user token on your server.",
      "secret_key_in_client",
      0,
    );
    this.name = "SecretKeyInClientError";
  }
}
