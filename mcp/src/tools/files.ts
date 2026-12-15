// files_create, files_complete and, on the local server only, files_upload: driving
// adapters over chat.files (ADR-0004, ADR-0050). An agent's bytes never pass through the
// tool call: files_create answers a signed URL its shell PUTs them to, and the local server
// reads a path on the agent's own machine.
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ChatError, type ChatServer, type ManagedFile } from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber, specParameterNumber, specParameterPattern, specPattern } from "../openapi.js";
import { failLocal, fromChatError, ok } from "../result.js";
import { idempotencyKey, UNTRUSTED, WRITE } from "./schemas.js";

const CREATE = "CreateFileRequest";
const MIN_SIZE = specNumber(CREATE, "size_bytes", "minimum");
const MAX_SIZE = specNumber(CREATE, "size_bytes", "maximum");

const name = z
  .string()
  .min(specNumber(CREATE, "name", "minLength"))
  .max(specNumber(CREATE, "name", "maxLength"))
  .regex(specPattern(CREATE, "name"))
  .describe("The file's name without a path, such as beach.jpg: a download saves under it.");
const contentType = z
  .string()
  .max(specNumber(CREATE, "content_type", "maxLength"))
  .regex(specPattern(CREATE, "content_type"))
  .describe("The file's media type, such as image/jpeg.");
const fileId = z
  .string()
  .max(specParameterNumber("FileId", "maxLength"))
  .regex(specParameterPattern("FileId"))
  .describe("The file's id, from files_create.");

const fileOut = z.object({
  id: z.string(),
  state: z.string().describe("pending until completed, then ready, then attached once sent."),
  content_type: z.string(),
  size_bytes: z.number().int(),
  expires_at: z.string().describe("When the file is removed if no message attaches it."),
  untrusted_content: z.object({ name: z.string() }),
});
const fileData = (f: ManagedFile): z.infer<typeof fileOut> => ({
  id: f.id,
  state: f.state,
  content_type: f.contentType,
  size_bytes: f.sizeBytes,
  expires_at: f.expiresAt,
  untrusted_content: { name: f.name },
});

/** A shell-quoted string, for the curl line. */
const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

const SEND_NEXT = "Then messages_send with attachments: [{file_id}] within the hour.";

/**
 * The directories files_upload may read under: the client's MCP roots, its workspace, or
 * this server's working directory when the client declares none. A message an agent reads
 * can ask it to upload a file, so a path outside the workspace, such as a credentials
 * file, is refused, as the reference filesystem server does. A working directory that is
 * the file system's root or the home directory, where some clients start their servers,
 * is no workspace: it would hold every credentials file, so it gives no root. Null when
 * the client declares roots but does not answer for them.
 */
async function uploadRoots(server: McpServer): Promise<string[] | null> {
  let declared: string[] = [];
  if (server.server.getClientCapabilities()?.roots) {
    try {
      declared = (await server.server.listRoots()).roots.flatMap((r) => {
        if (!r.uri.startsWith("file://")) return [];
        try {
          return [fileURLToPath(r.uri)];
        } catch {
          // A file URI this platform cannot read, such as another host's share.
          return [];
        }
      });
    } catch {
      return null;
    }
  }
  const cwd = process.cwd();
  const dirs =
    declared.length > 0 ? declared : cwd === parse(cwd).root || cwd === homedir() ? [] : [cwd];
  // Resolved as the path is, so a symbolic link cannot lead out of a root; the unresolved
  // directory is kept too, for a path that does not exist and so cannot be resolved.
  const real = await Promise.all(dirs.map((d) => realpath(d).catch(() => resolve(d))));
  return [...new Set([...real, ...dirs.map((d) => resolve(d))])];
}

const inside = (root: string, path: string) => {
  const r = relative(root, path);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};

const PATH_NOT_ALLOWED = () =>
  failLocal(
    "path_not_allowed",
    "The path is outside the workspace this server may read.",
    "Upload a file under the workspace the client shares (its MCP roots), or copy it there first.",
  );

/**
 * `localFiles`: the server runs on the agent's machine (stdio), so files_upload may read a
 * path there. The hosted server never offers it: a path would name its own files.
 */
export function registerFileTools(
  server: McpServer,
  chat: ChatServer,
  { localFiles }: { localFiles: boolean },
): void {
  server.registerTool(
    "files_create",
    {
      title: "Start uploading a file",
      description: `Starts a file upload to PingSpan's storage, to attach to a test message. Answers a signed upload URL: PUT exactly size_bytes bytes there with upload.headers within 15 minutes (the curl field is a ready command; replace <path>), then files_complete. ${SEND_NEXT} Example: {name: 'beach.jpg', content_type: 'image/jpeg', size_bytes: 48213}. ${UNTRUSTED}`,
      inputSchema: {
        name,
        content_type: contentType,
        size_bytes: z
          .number()
          .int()
          .min(MIN_SIZE)
          .max(MAX_SIZE)
          .describe(`The file's exact size in bytes, at most ${MAX_SIZE}.`),
        idempotency_key: idempotencyKey,
      },
      outputSchema: {
        file: fileOut,
        upload: z.object({
          method: z.literal("PUT"),
          url: z.string().describe("A signed URL of the store. Treat it as a secret."),
          headers: z.record(z.string(), z.string()),
          expires_at: z.string(),
        }),
        curl: z.string().describe("The PUT as a curl command, with <path> for the file."),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (a) => {
      try {
        const f = await chat.files.create(
          { name: a.name, contentType: a.content_type, sizeBytes: a.size_bytes },
          { idempotencyKey: a.idempotency_key },
        );
        const headers = Object.entries(f.upload.headers)
          .map(([k, v]) => `-H ${quote(`${k}: ${v}`)} `)
          .join("");
        return ok(`File ${f.id} waits for its bytes until ${f.upload.expiresAt}.`, {
          file: fileData(f),
          upload: {
            method: f.upload.method,
            url: f.upload.url,
            headers: f.upload.headers,
            expires_at: f.upload.expiresAt,
          },
          curl: `curl --fail -X PUT ${headers}--data-binary @<path> ${quote(f.upload.url)}`,
        });
      } catch (err) {
        return fromChatError(err, { namesKey: true });
      }
    },
  );

  server.registerTool(
    "files_complete",
    {
      title: "Finish uploading a file",
      description: `Checks the bytes PUT to a file's upload URL and makes the file ready; an image also gets its preview. Call it after the PUT from files_create succeeded. Fails with file_not_uploaded before the PUT. Completing a ready file answers it again. ${SEND_NEXT} Example: {file_id: 'file_...'}. ${UNTRUSTED}`,
      inputSchema: { file_id: fileId, idempotency_key: idempotencyKey },
      outputSchema: { file: fileOut },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      try {
        const f = await chat.files.complete(a.file_id, { idempotencyKey: a.idempotency_key });
        return ok(`File ${f.id} is ${f.state}.`, { file: fileData(f) });
      } catch (err) {
        return fromChatError(err, { namesKey: true });
      }
    },
  );

  if (!localFiles) return;
  server.registerTool(
    "files_upload",
    {
      title: "Upload a file from this machine",
      description: `Uploads a file from a path on this machine in one call (files_create, the PUT and files_complete), and answers it ready. Use it instead of the two steps when the file is on disk here. ${SEND_NEXT} Example: {path: '<workspace>/assets/beach.jpg', content_type: 'image/jpeg'}. ${UNTRUSTED}`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            "The file's path, under one of the client's roots (its workspace), or under the server's directory when it declares none (unless that is / or the home directory); a relative path is from the server's directory.",
          ),
        content_type: contentType,
        name: name
          .optional()
          .describe("The name a download saves under; the path's file name by default."),
      },
      outputSchema: { file: fileOut },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (a) => {
      let bytes: Buffer<ArrayBuffer>;
      let path: string;
      const roots = await uploadRoots(server);
      if (roots === null)
        return failLocal(
          "roots_unavailable",
          "The client declares MCP roots but did not list them, so no path may be read.",
          "Retry; if it fails again, create the file with files_create and PUT its bytes.",
        );
      const requested = resolve(a.path);
      try {
        path = await realpath(requested);
      } catch {
        // Outside the workspace, a missing file answers as a refused one, so a message
        // cannot learn which files exist elsewhere on this machine.
        if (!roots.some((root) => inside(root, requested))) return PATH_NOT_ALLOWED();
        return failLocal(
          "file_unreadable",
          "The file at the path could not be read.",
          "Check the path, and that this server's user may read it.",
        );
      }
      if (!roots.some((root) => inside(root, path))) return PATH_NOT_ALLOWED();
      try {
        const info = await stat(path);
        if (!info.isFile())
          return failLocal(
            "invalid_request",
            "The path is not a file.",
            "Pass the path of a file.",
          );
        if (info.size < MIN_SIZE)
          return failLocal(
            "invalid_request",
            "The file is empty.",
            "Upload a file of at least one byte.",
          );
        if (info.size > MAX_SIZE)
          return failLocal(
            "file_too_large",
            `The file is over ${MAX_SIZE} bytes, the most a file may have.`,
            "Upload a smaller file.",
          );
        bytes = await readFile(path);
      } catch {
        return failLocal(
          "file_unreadable",
          "The file at the path could not be read.",
          "Check the path, and that this server's user may read it.",
        );
      }
      try {
        const f = await chat.files.upload({
          file: bytes,
          name: a.name ?? basename(a.path),
          contentType: a.content_type,
        });
        return ok(`File ${f.id} is ${f.state}.`, { file: fileData(f) });
      } catch (err) {
        // The PUT goes to the store's signed URL, not the API, so a lost connection may be
        // the store's.
        return fromChatError(
          err,
          err instanceof ChatError && err.code === "network_error"
            ? {
                fix: "Check that this machine reaches both PINGSPAN_API_URL and the file store at the upload URL's host, then retry.",
              }
            : undefined,
        );
      }
    },
  );
}
