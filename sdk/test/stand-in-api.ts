// An HTTP server standing in for the API, for tests of the server client's requests.
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach } from "node:test";

/**
 * Serves `handler` on a free local port for the file's tests, and answers the API base URL
 * (`http://127.0.0.1:<port>/v1`) once the server listens.
 */
export function useStandInApi(handler: RequestListener): { readonly baseUrl: string } {
  const server = createServer(handler);
  const api = { baseUrl: "" };
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    api.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  after(() => server.close());
  return api;
}

/** A request the recording stand-in received. */
export interface SeenRequest {
  method: string;
  url: string;
  body: string;
  /** The request's Idempotency-Key, only when it sent one. */
  idempotencyKey?: string;
}

/** Reads a request's method, URL, body and Idempotency-Key once its body has arrived. */
export async function readRequest(req: IncomingMessage): Promise<SeenRequest> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  const key = req.headers["idempotency-key"];
  return {
    method: req.method ?? "",
    url: req.url ?? "",
    body,
    ...(typeof key === "string" ? { idempotencyKey: key } : {}),
  };
}

/**
 * A stand-in that records every request, emptied before each test, and answers each with
 * the status and JSON body `answer` gives for it.
 */
export function useRecordingApi(answer: (request: SeenRequest) => [number, unknown]): {
  readonly api: { readonly baseUrl: string };
  readonly seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  beforeEach(() => {
    seen.length = 0;
  });
  const api = useStandInApi(async (req, res) => {
    const request = await readRequest(req);
    seen.push(request);
    const [status, json] = answer(request);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  });
  return { api, seen };
}

/** Message `seq` of c_1 from u_2 as the server sends it, with `over` changed. */
export const wireMessage = (seq: number, over: Record<string, unknown> = {}) => ({
  id: `m_${seq}`,
  conversation_id: "c_1",
  seq,
  version: 1,
  client_message_id: `cm_${seq}`,
  sender_id: "u_2",
  type: "text",
  text: "hi",
  attachments: [],
  parent_message_id: null,
  metadata: {},
  mentioned_user_ids: [],
  mention_all: false,
  silent: false,
  moderation: "approved",
  moderation_skipped: false,
  created_at: "2026-12-14T10:00:00Z",
  edited_at: null,
  deleted_at: null,
  reactions: [],
  link_preview: null,
  ...over,
});
