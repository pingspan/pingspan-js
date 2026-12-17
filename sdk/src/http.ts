import { ChatError, clientMessageIdRetryHint, idempotencyRetryHint } from "./errors.js";

export interface HttpOptions {
  baseUrl: string;
  /** The bearer credential, read before each attempt; none for an operation that takes none. */
  credential: (() => Promise<string>) | undefined;
  maxRetries?: number;
  timeoutMs?: number;
}

/**
 * When a request may be sent again. `replay` (the default) retries every retryable
 * failure, for reads, idempotent writes and writes sent with an Idempotency-Key (the
 * server answers a repeat with the first answer). `answered` retries only an answer that shows
 * nothing took effect (such as a 429). `never` never retries. Unless it is `replay`, a
 * request that may have been applied (its answer was lost or was a 5xx) fails with
 * `outcome_unknown`.
 */
export interface RequestPolicy {
  retry?: "replay" | "answered" | "never";
  /** What to do when the request may have taken effect. */
  ifLost?: string;
  /** A 404 to a retry after an attempt that may have been applied means it removed the resource. */
  goneOnRetry?: boolean;
  /** The least time to wait for the answer, for a request the server answers slowly on purpose. */
  minTimeoutMs?: number;
  /** Fewer retries than the client's `maxRetries`, for a request whose attempts are long. */
  maxRetries?: number;
  /** Extra request headers, such as Idempotency-Key and If-Match. */
  headers?: Record<string, string>;
  /** Whether the SDK made up the Idempotency-Key, so a new call would send another. */
  keyGenerated?: boolean;
  /** Ends the request and its retries; it then rejects with an `aborted` error. */
  signal?: AbortSignal;
}

/** The API of a local development stack. */
export const LOCAL_API_URL = "http://localhost:8080/v1";

/** The API a server calls when none is given: PINGSPAN_API_URL, or a local API. */
export function defaultApiUrl(): string {
  // Runtimes without Node's globals, such as Workers without nodejs_compat, have no process.
  const env = typeof process === "undefined" ? undefined : process.env;
  return env?.PINGSPAN_API_URL ?? LOCAL_API_URL;
}

/**
 * A request path whose every interpolated value is one path segment, percent-encoded, so an
 * id from outside, such as `cnv_x/../../users/u?`, can never name another resource. A
 * value that is empty, `.` or `..`, which URLs read as no segment or a step up, is refused
 * with `invalid_request` before anything is sent.
 */
export function apiPath(strings: TemplateStringsArray, ...segments: (string | number)[]): string {
  let path = strings[0] ?? "";
  segments.forEach((value, i) => {
    path += pathSegment(String(value)) + (strings[i + 1] ?? "");
  });
  return path;
}

function pathSegment(value: string): string {
  if (value === "" || value === "." || value === "..")
    throw new ChatError(
      `${JSON.stringify(value)} is not an id: an id in a request path can't be empty, "." or "..".`,
      "invalid_request",
      0,
    );
  return encodeURIComponent(value);
}

/** JSON request with typed errors, retried as `policy` allows. */
export async function request<T>(
  opts: HttpOptions,
  method: string,
  path: string,
  body?: unknown,
  policy: RequestPolicy = {},
): Promise<{ status: number; data: T }> {
  const retry = policy.retry ?? "replay";
  const clientRetries = opts.maxRetries ?? 3;
  const maxRetries =
    retry === "never" ? 0 : Math.min(policy.maxRetries ?? clientRetries, clientRetries);
  const attemptTimeoutMs = Math.max(opts.timeoutMs ?? 10_000, policy.minTimeoutMs ?? 0);
  // A base URL given with a trailing slash would make every path start with two.
  const url = opts.baseUrl.replace(/\/+$/, "") + path;
  // A key's first request may still run after its attempt lost the answer, such as when
  // the attempt timed out. Retries that find it running wait for it, without spending
  // maxRetries, for up to one attempt's time from the first answer that it is in use; a
  // request sent while waiting gets only the time left, so the wait ends by then.
  let inUseDeadline: number | null = null;
  let waitingForKey = false;
  const key = policy.headers?.["Idempotency-Key"] ?? null;
  // Whether an earlier attempt may have been applied: its answer was lost or was a 5xx.
  let uncertain = false;
  const outcomeUnknown = (cause: string) =>
    new ChatError(
      `The answer to ${method} ${path} was ${cause}, so whether it took effect is unknown. ${policy.ifLost ?? ""}`.trimEnd(),
      "outcome_unknown",
      0,
      { mayHaveApplied: true },
    );
  // A keyed write that may have been applied names its key, so the caller can retry it
  // with the same key and get its answer instead of repeating it.
  const withKey = (err: ChatError): ChatError =>
    key === null || !err.mayHaveApplied
      ? err
      : new ChatError(`${err.message}${idempotencyRetryHint(key)}`, err.code, err.status, {
          ...err.details,
          idempotencyKey: key,
          keyGenerated: policy.keyGenerated ?? false,
        });
  const cancelled = () =>
    new ChatError(`${method} ${path} was cancelled`, "aborted", 0, { mayHaveApplied: uncertain });
  // Waits out a backoff, ending early when the request is cancelled.
  const pause = async (ms: number) => {
    await sleep(ms, policy.signal);
    if (policy.signal?.aborted) throw cancelled();
  };
  let attempt = 0;
  for (;;) {
    if (policy.signal?.aborted) throw cancelled();
    let res: Response;
    let text: string;
    const timeoutMs =
      waitingForKey && inUseDeadline !== null
        ? Math.min(attemptTimeoutMs, Math.max(inUseDeadline - Date.now(), 1000))
        : attemptTimeoutMs;
    waitingForKey = false;
    // Read before the request is sent. An API error minting it (an ended sign-in) fails the
    // call as it is; anything else, such as a token endpoint briefly down, is retried as a
    // network error, since nothing was sent.
    let authorization: string | undefined;
    try {
      authorization = opts.credential ? `Bearer ${await opts.credential()}` : undefined;
    } catch (cause) {
      if (cause instanceof ChatError) {
        // Whether the minting call may have been applied says nothing of this request;
        // whether an earlier attempt of this one did, whose answer was lost, does. The
        // minting call's own key is not this request's, so it is not passed on.
        const foreignKey =
          cause.idempotencyKey !== null || cause.clientMessageId !== null || cause.keyGenerated;
        // Nor is the advice to retry with that key, which would name another request's.
        let message = cause.message;
        if (cause.clientMessageId !== null)
          message = withoutSuffix(message, clientMessageIdRetryHint(cause.clientMessageId));
        if (cause.idempotencyKey !== null)
          message = withoutSuffix(message, idempotencyRetryHint(cause.idempotencyKey));
        throw withKey(
          cause.mayHaveApplied === uncertain && !foreignKey
            ? cause
            : new ChatError(
                uncertain && !cause.mayHaveApplied
                  ? `${message} An earlier attempt of ${method} ${path} lost its answer, so it may have taken effect.`
                  : message,
                cause.code,
                cause.status,
                {
                  ...cause.details,
                  mayHaveApplied: uncertain,
                  idempotencyKey: null,
                  clientMessageId: null,
                  keyGenerated: false,
                },
              ),
        );
      }
      if (attempt < maxRetries) {
        await pause(backoffMs(attempt++));
        continue;
      }
      // Only an earlier attempt, whose answer was lost, may have been applied.
      throw withKey(
        new ChatError(
          `Couldn't get a credential for ${method} ${path}: ${String(cause)}`,
          "network_error",
          0,
          { mayHaveApplied: uncertain },
        ),
      );
    }
    const signal = attemptSignal(timeoutMs, policy.signal);
    try {
      res = await fetch(url, {
        method,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...policy.headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: signal.signal,
      });
      // A connection that breaks while the body streams is a network error too.
      text = await res.text();
    } catch (cause) {
      uncertain = true;
      if (policy.signal?.aborted) throw cancelled();
      if (retry !== "replay") throw outcomeUnknown(`lost (${String(cause)})`);
      if (attempt < maxRetries) {
        await pause(backoffMs(attempt++));
        continue;
      }
      throw withKey(
        new ChatError(
          `Network error calling ${method} ${path}: ${String(cause)}`,
          "network_error",
          0,
          { mayHaveApplied: true },
        ),
      );
    } finally {
      signal.done();
    }
    const json = parseJson(text);
    // A 204 is a success without a body, as is a 202 that only queued the work.
    if (res.status === 204 || (res.status === 202 && text === ""))
      return { status: res.status, data: null as T };
    if (res.ok) {
      // Every success has a JSON object body; anything else cannot be read as the result,
      // although a write may have been applied.
      if (typeof json !== "object" || json === null || Array.isArray(json))
        throw withKey(
          new ChatError(
            `No JSON object in the ${res.status} response to ${method} ${path}`,
            "invalid_response",
            res.status,
            { requestId: res.headers.get("x-request-id"), mayHaveApplied: true },
          ),
        );
      return { status: res.status, data: json as T };
    }
    if (res.status === 404 && uncertain && policy.goneOnRetry)
      return { status: 204, data: null as T };
    const e = errorFields(json);
    const wait = retryAfterMs(res);
    const err: ChatError = new ChatError(
      e.message ?? `HTTP ${res.status}`,
      e.code ?? "unknown",
      res.status,
      {
        requestId: e.request_id ?? res.headers.get("x-request-id"),
        docUrl: e.doc_url ?? null,
        // A key in use belongs to a request that is still running and may yet apply.
        mayHaveApplied: uncertain || res.status >= 500 || e.code === "idempotency_key_in_use",
        retryAfterMs: wait,
      },
    );
    uncertain = err.mayHaveApplied;
    if (uncertain && retry !== "replay") throw outcomeUnknown(`HTTP ${res.status}`);
    if (err.code === "idempotency_key_in_use" && maxRetries > 0) {
      inUseDeadline ??= Date.now() + attemptTimeoutMs;
      if (Date.now() + (wait ?? 1000) < inUseDeadline) {
        await pause(jittered(wait ?? 1000));
        waitingForKey = true;
        continue;
      }
    }
    // A server that asks for a longer wait than the SDK would sleep answers the same way
    // to an earlier retry, so the error goes to the caller at once.
    if (err.retryable && attempt < maxRetries && (wait === null || wait <= MAX_RETRY_WAIT_MS)) {
      await pause(wait === null ? backoffMs(attempt) : jittered(wait));
      attempt++;
      continue;
    }
    throw withKey(err);
  }
}

/** `text` without `suffix` at its end, or as it is when it does not end with it. */
const withoutSuffix = (text: string, suffix: string): string =>
  text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;

/**
 * The parsed body: null when empty, undefined when it is not JSON (such as a proxy's HTML
 * error page), so an error response keeps its status and its retryability.
 */
function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface ErrorFields {
  message: string | undefined;
  code: string | undefined;
  request_id: string | undefined;
  doc_url: string | undefined;
}

/** The documented error fields of a response body, each undefined when absent. */
function errorFields(json: unknown): ErrorFields {
  const error =
    typeof json === "object" && json !== null && "error" in json ? json.error : undefined;
  const fields: Record<string, unknown> =
    typeof error === "object" && error !== null ? { ...error } : {};
  const text = (key: keyof ErrorFields) =>
    typeof fields[key] === "string" ? fields[key] : undefined;
  return {
    message: text("message"),
    code: text("code"),
    request_id: text("request_id"),
    doc_url: text("doc_url"),
  };
}

/** The longest Retry-After the SDK waits out before retrying. */
const MAX_RETRY_WAIT_MS = 30_000;

/** The wait res asks for in whole seconds of Retry-After, which a 429 has; else null. */
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  return header !== null && /^\d+$/.test(header) ? Number(header) * 1000 : null;
}

/**
 * ms plus up to a second of jitter, so clients refused together under one limit do not all
 * retry in the same instant.
 */
function jittered(ms: number): number {
  return ms + Math.random() * 1000;
}

/** Waits ms, or until signal aborts, leaving no timer behind. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The signal one attempt is sent with: it ends after timeoutMs or when signal aborts.
 * Built by hand, since AbortSignal.any is missing on some React Native engines; the
 * listener goes once the attempt is answered (`done`), so a long-lived signal keeps none.
 */
function attemptSignal(
  timeoutMs: number,
  signal: AbortSignal | undefined,
): { signal: AbortSignal; done: () => void } {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return { signal: timeout, done: () => undefined };
  const controller = new AbortController();
  // Keeps the reason, so a timed-out attempt still says it timed out.
  const cancel = () => controller.abort(signal.reason);
  const expire = () => controller.abort(timeout.reason);
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel, { once: true });
  timeout.addEventListener("abort", expire, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      signal.removeEventListener("abort", cancel);
      timeout.removeEventListener("abort", expire);
    },
  };
}

/** The longest wait between reconnect attempts, the server's advice included. */
export const MAX_BACKOFF_MS = 30_000;

/**
 * Runs a read the client starts itself, retrying a retryable failure with backoff while
 * the client stays connected on the same connection and `wanted()` holds. The wait ends
 * with that connection, so no timer outlives a drop or disconnect(). A failure it gives up
 * on stays in the read's own state; it never rejects.
 */
export async function retryWhileConnected(
  client: {
    readonly connection: number;
    waitOnConnection(ms: number, connection: number): Promise<boolean>;
  },
  read: () => Promise<void>,
  wanted: () => boolean = () => true,
): Promise<void> {
  const connection = client.connection;
  for (let attempt = 0; ; attempt++) {
    try {
      await read();
      return;
    } catch (e) {
      if (!(e instanceof ChatError && e.retryable)) return;
    }
    if (!(await client.waitOnConnection(backoffMs(attempt), connection)) || !wanted()) return;
  }
}

/** The wait before attempt `attempt`: exponential, capped, with full jitter. */
export function backoffMs(attempt: number): number {
  return Math.random() * Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt);
}

/** How far an upload's PUT has gone, in bytes. */
export interface UploadProgress {
  sentBytes: number;
  totalBytes: number;
}

/** The bytes of a PUT to the object store: a Blob (or File), or bytes. */
export type ObjectBody = Blob | ArrayBuffer | Uint8Array<ArrayBuffer>;

/**
 * Reads the file at `uri` as a Blob, through the platform's fetch: a React Native file://
 * or content:// URI, or a browser's blob: or data: URL.
 */
export async function readUri(uri: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(uri);
  } catch (cause) {
    throw new ChatError(`Couldn't read the file at ${uri}: ${String(cause)}`, "file_unreadable", 0);
  }
  // A local file read answers 200, or 0 on some platforms; a remote URL is not the input.
  if (res.status !== 200 && res.status !== 0)
    throw new ChatError(
      `Couldn't read the file at ${uri}: HTTP ${res.status}`,
      "file_unreadable",
      0,
    );
  return res.blob();
}

/** The longest an upload's PUT may take, for a body of `size` bytes: a minute, plus 50 kB/s. */
const putTimeoutMs = (size: number): number => 60_000 + Math.ceil(size / 50);

/**
 * PUTs `body` to a presigned object store URL with `headers` as they are, retrying a lost
 * answer, a 5xx or a 429, since a PUT of the same bytes is idempotent. A refused PUT (the
 * URL expired, or the body is not the size it signs) fails with `upload_refused`.
 * `onProgress`, where the platform has XMLHttpRequest (browsers, React Native), reports
 * the bytes sent; `signal` aborts it with `upload_aborted`.
 */
export async function putObject(
  url: string,
  headers: Record<string, string>,
  body: ObjectBody,
  opts: { onProgress?: (p: UploadProgress) => void; signal?: AbortSignal; maxRetries?: number },
): Promise<void> {
  const size = body instanceof Blob ? body.size : body.byteLength;
  const maxRetries = opts.maxRetries ?? 3;
  // The backoff between attempts ends with an abort, too.
  const pause = async (attempt: number) => {
    await sleep(backoffMs(attempt), opts.signal);
    if (opts.signal?.aborted) throw aborted();
  };
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw aborted();
    let status: number;
    try {
      status =
        opts.onProgress && typeof XMLHttpRequest === "function"
          ? await putWithXhr(url, headers, body, size, opts.onProgress, opts.signal)
          : await putWithFetch(url, headers, body, size, opts.signal);
    } catch (cause) {
      if (cause instanceof ChatError) throw cause;
      if (opts.signal?.aborted) throw aborted();
      if (attempt < maxRetries) {
        await pause(attempt);
        continue;
      }
      throw new ChatError(`Network error uploading the file: ${String(cause)}`, "network_error", 0);
    }
    if (status >= 200 && status < 300) {
      opts.onProgress?.({ sentBytes: size, totalBytes: size });
      return;
    }
    if ((status >= 500 || status === 429) && attempt < maxRetries) {
      await pause(attempt);
      continue;
    }
    if (status >= 500 || status === 429)
      throw new ChatError(`The file store answered HTTP ${status}.`, "upload_failed", status);
    throw new ChatError(
      `The file store refused the upload (HTTP ${status}): its URL expired, or the body is not the size declared. Upload the file again.`,
      "upload_refused",
      status,
    );
  }
}

/** The error of an upload its caller aborted. */
export const aborted = () => new ChatError("The upload was aborted.", "upload_aborted", 0);

async function putWithFetch(
  url: string,
  headers: Record<string, string>,
  body: ObjectBody,
  size: number,
  signal: AbortSignal | undefined,
): Promise<number> {
  // One controller for the caller's signal and the timeout: AbortSignal.any is missing
  // from some React Native versions.
  const stop = new AbortController();
  const abort = () => stop.abort();
  const timer = setTimeout(abort, putTimeoutMs(size));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const res = await fetch(url, { method: "PUT", headers, body, signal: stop.signal });
    // Read the body, so a connection broken while it streams counts as lost.
    await res.arrayBuffer();
    return res.status;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function putWithXhr(
  url: string,
  headers: Record<string, string>,
  body: ObjectBody,
  size: number,
  onProgress: (p: UploadProgress) => void,
  signal: AbortSignal | undefined,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.timeout = putTimeoutMs(size);
    xhr.upload.onprogress = (e) => onProgress({ sentBytes: e.loaded, totalBytes: size });
    const stop = () => xhr.abort();
    signal?.addEventListener("abort", stop, { once: true });
    const done = () => signal?.removeEventListener("abort", stop);
    xhr.onload = () => {
      done();
      resolve(xhr.status);
    };
    const failed = () => {
      done();
      reject(new Error("The PUT did not complete."));
    };
    xhr.onerror = failed;
    xhr.ontimeout = failed;
    xhr.onabort = failed;
    xhr.send(body);
  });
}
