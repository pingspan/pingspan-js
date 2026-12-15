// Every failure is a ChatError with a stable code, so callers (and agents) can
// branch on `code` instead of parsing messages.
export class ChatError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly requestId: string | null = null,
    readonly docUrl: string | null = null,
    /**
     * Whether the request may have been applied despite this error: true when any attempt
     * lost its answer, got a 5xx or got an unreadable success, even if a later retry was
     * refused, and when its Idempotency-Key belongs to a request that is still running.
     * False when the API refused the request, so nothing changed, and for errors that are
     * not about a REST request.
     */
    readonly mayHaveApplied: boolean = false,
    /**
     * How long to wait before retrying, in milliseconds, when the API said so: a 429's
     * Retry-After, or the socket's `retry_after_ms` (such as `send_limit_exceeded`).
     */
    readonly retryAfterMs: number | null = null,
    /**
     * The Idempotency-Key the SDK sent, on an error of a write that may have been applied.
     * Pass it back as `idempotencyKey` within 24 hours to get the write's answer without
     * repeating it.
     */
    readonly idempotencyKey: string | null = null,
    /**
     * True when the SDK made `idempotencyKey` up because the call passed none. Calling the
     * method again sends a new key and may apply the write twice, so `retryable` is false:
     * retry by passing `idempotencyKey` back.
     */
    readonly keyGenerated: boolean = false,
  ) {
    super(message);
    this.name = "ChatError";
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

export class SecretKeyInClientError extends ChatError {
  constructor() {
    super(
      "ChatClient must not be given a secret API key (sk_...). Mint a user token on your server.",
      "secret_key_in_client",
      0,
    );
    this.name = "SecretKeyInClientError";
  }
}
