// Uploads a file to PingSpan's storage: createFile declares it, its bytes go
// straight to the object store with a PUT to the presigned URL, and completeFile checks
// them. ChatClient and ChatServer share it.
import { ChatError } from "./errors.js";
import type { components } from "./gen/openapi.js";
import {
  aborted,
  apiPath,
  type HttpOptions,
  type ObjectBody,
  putObject,
  type RequestPolicy,
  readUri,
  request,
  type UploadProgress,
} from "./http.js";
import { uuidv4 } from "./uuid.js";

type S = components["schemas"];

/** A file uploaded to PingSpan's storage, to attach to a message by its id. */
export interface ManagedFile {
  id: string;
  /** `pending` until its bytes are checked, then `ready`, then `attached` once sent. */
  state: S["FileState"];
  name: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
  /** When the file and its bytes are removed if no message attaches it: an hour after its creation. */
  expiresAt: string;
}

/** A file created, waiting for its bytes at `upload`. */
export interface NewFile extends ManagedFile {
  upload: {
    method: "PUT";
    /** A presigned URL of the store, valid until `expiresAt`. Treat it as a secret. */
    url: string;
    /** Headers the PUT must send as they are, such as Content-Type. */
    headers: Record<string, string>;
    expiresAt: string;
  };
}

/** What `upload()` takes. */
export interface UploadInput {
  /**
   * The file: a Blob or File (a browser's file input), bytes (a Node Buffer), or the URI of
   * a file on the device, such as the file:// or content:// URI an image picker answers in
   * React Native, or a browser's blob: URL.
   */
  file: ObjectBody | { uri: string };
  /**
   * The file's name, without a path, at most 255 characters: a download saves under it.
   * Defaults to a File's name or the URI's last segment; bytes and a data: URL need one.
   */
  name?: string;
  /**
   * The file's media type, such as `image/jpeg`. Defaults to the Blob's type, or what the
   * platform reads from the URI; bytes need one.
   */
  contentType?: string;
  /** Called as the bytes go out, where the platform has XMLHttpRequest (browsers, React Native). */
  onProgress?: (p: UploadProgress) => void;
  /** Aborts the upload; it fails with `upload_aborted`, and the unsent file expires in an hour. */
  signal?: AbortSignal;
}

const toManagedFile = (f: S["File"]): ManagedFile => ({
  id: f.id,
  state: f.state,
  name: f.name,
  contentType: f.content_type,
  sizeBytes: f.size_bytes,
  createdAt: f.created_at,
  expiresAt: f.expires_at,
});

const toNewFile = (f: S["NewFile"]): NewFile => ({
  ...toManagedFile(f),
  upload: {
    method: f.upload.method,
    url: f.upload.url,
    headers: f.upload.headers,
    expiresAt: f.upload.expires_at,
  },
});

/** createFile: declares a file and answers where to put its bytes. */
export async function createFile(
  http: HttpOptions,
  f: { name: string; contentType: string; sizeBytes: number },
  policy: RequestPolicy,
): Promise<NewFile> {
  const body: S["CreateFileRequest"] = {
    name: f.name,
    content_type: f.contentType,
    size_bytes: f.sizeBytes,
  };
  const { data } = await request<S["NewFile"]>(http, "POST", "/files", body, policy);
  return toNewFile(data);
}

/** completeFile: checks the bytes put and makes the file ready, with its preview. */
export async function completeFile(
  http: HttpOptions,
  fileId: string,
  policy: RequestPolicy,
): Promise<ManagedFile> {
  const { data } = await request<S["File"]>(
    http,
    "POST",
    apiPath`/files/${fileId}/complete`,
    undefined,
    // The Edge API waits up to 30 s for an image's preview.
    { ...policy, minTimeoutMs: 35_000 },
  );
  return toManagedFile(data);
}

/** Uploads a file in one call: createFile, the PUT, completeFile. Answers it ready. */
export async function uploadFile(http: HttpOptions, input: UploadInput): Promise<ManagedFile> {
  const source = input.file;
  const uri = isUri(source) ? source.uri : null;
  const read = isUri(source) ? await readUri(source.uri) : source;
  const name = input.name ?? fileName(read) ?? (uri === null ? null : uriName(uri));
  const contentType = input.contentType ?? (read instanceof Blob && read.type ? read.type : null);
  if (name === null || name === "")
    throw new ChatError("upload() needs the file's name for these bytes.", "invalid_request", 0);
  if (contentType === null)
    throw new ChatError(
      "upload() needs the file's contentType for these bytes.",
      "invalid_request",
      0,
    );
  // The PUT signs the type, and React Native sends a Blob's own type whatever the header
  // says, so the Blob takes the declared one.
  const body =
    read instanceof Blob && read.type !== contentType
      ? read.slice(0, read.size, contentType)
      : read;
  const sizeBytes = body instanceof Blob ? body.size : body.byteLength;
  const signal = input.signal;
  // Aborted before the file is declared, nothing is created.
  if (signal?.aborted) throw aborted();
  try {
    const created = await createFile(http, { name, contentType, sizeBytes }, generatedKey(signal));
    await putObject(created.upload.url, created.upload.headers, body, {
      onProgress: input.onProgress,
      signal,
    });
    if (signal?.aborted) throw aborted();
    return await completeFile(http, created.id, generatedKey(signal));
  } catch (e) {
    // A request the abort cancelled fails as the upload's abort; the file left unready
    // expires.
    throw signal?.aborted && e instanceof ChatError && e.code === "aborted" ? aborted() : e;
  }
}

const generatedKey = (signal?: AbortSignal): RequestPolicy => ({
  headers: { "Idempotency-Key": uuidv4() },
  keyGenerated: true,
  signal,
});

const isUri = (f: UploadInput["file"]): f is { uri: string } =>
  typeof f === "object" && f !== null && "uri" in f && typeof f.uri === "string";

/** A File's name; a plain Blob or bytes have none. */
const fileName = (f: ObjectBody): string | null =>
  "name" in f && typeof f.name === "string" && f.name !== "" ? f.name : null;

/**
 * The last segment of a URI's path, decoded: `photo.jpg` of `file:///tmp/photo.jpg?x=1`.
 * A data: URL has no path, only its bytes, so it names nothing.
 */
export function uriName(uri: string): string | null {
  if (/^data:/i.test(uri)) return null;
  const path = uri.split(/[?#]/, 1)[0] ?? "";
  const last = path.slice(path.lastIndexOf("/") + 1);
  if (last === "") return null;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
