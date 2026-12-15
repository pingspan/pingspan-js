// A stand-in for the PingSpan API with the few operations the CLI calls, holding its state
// in memory, so the commands run end to end without the compose stack.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const now = () => new Date().toISOString();
const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;

interface Delivery {
  endpoint_id: string;
  state: "pending" | "delivered" | "failed";
  attempts: number;
  next_attempt_at: string | null;
  last_status: number | null;
  last_error: string | null;
  delivered_at: string | null;
}
interface Event {
  id: string;
  type: string;
  created_at: string;
  data: Record<string, unknown>;
  deliveries: Delivery[];
}

export class FakeApi {
  mode: "test" | "live" = "test";
  readonly environmentId = "0193b6a0-7c2e-7c4a-9a51-2f3c4d5e6f70";
  /** Listener tickets issued, which number them. */
  listenerTickets = 0;
  users = new Map<string, { id: string; name: string | null }>();
  conversations = new Map<string, { id: string; members: string[]; key: string | null }>();
  keys = [
    {
      id: "key_backend",
      scope: "full",
      name: "Backend",
      last4: "4f2a",
      status: "active",
      created_at: "2026-12-02T10:00:00Z",
      revoked_at: null as string | null,
      last_used_at: null as string | null,
    },
  ];
  endpoints = [
    {
      id: "whe_main",
      url: "https://api.example.com/hooks",
      events: [] as string[],
      enabled: true,
      disabled_reason: null,
      failing_since: null as string | null,
      created_at: "2026-12-02T10:00:00Z",
      updated_at: "2026-12-02T10:00:00Z",
    },
  ];
  events: Event[] = [];
  /** What the endpoint answers to a test send. */
  testAnswer = { ok: true, status: 200 as number | null, error: null as string | null };
  /** Every request, as METHOD path. */
  calls: string[] = [];
  /** The command line's sign-in: how the person answers, after how many polls. */
  signIn = { answer: "allow" as "allow" | "deny" | "never", afterPolls: 1, live: false, polls: 0 };
  /** Whether the organization lets the command line reach live. */
  cliLive = true;
  /** Session tokens signed out, which the API refuses from then on. */
  signedOut = new Set<string>();
  readonly liveEnvironmentId = "0193b6a0-7c2e-7c4a-9a51-2f3c4d5e6f71";
  readonly pagerEnvironmentId = "0193b6a0-7c2e-7c4a-9a51-2f3c4d5e6f72";
  url = "";
  readonly #server = createServer((req, res) => {
    void this.#handle(req, res);
  });

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  /** Records an event for every endpoint, delivered, as the outbox would. */
  emit(type: string, data: Record<string, unknown>): void {
    this.events.unshift({
      id: `evt_${randomUUID()}`,
      type,
      created_at: now(),
      data,
      deliveries: this.endpoints.map((e) => ({
        endpoint_id: e.id,
        state: "delivered",
        attempts: 1,
        next_attempt_at: null,
        last_status: 200,
        last_error: null,
        delivered_at: now(),
      })),
    });
  }

  #message(conversationId: string, senderId: string, text: string) {
    return {
      id: id("msg"),
      conversation_id: conversationId,
      seq: 1,
      version: 1,
      client_message_id: randomUUID(),
      sender_id: senderId,
      type: "regular",
      text,
      attachments: [],
      parent_message_id: null,
      metadata: {},
      moderation: null,
      moderation_skipped: false,
      created_at: now(),
      edited_at: null,
      deleted_at: null,
      reactions: [],
      link_preview: null,
    };
  }

  #user(u: { id: string; name: string | null }) {
    const at = now();
    return {
      ...u,
      image_url: null,
      metadata: {},
      flags: { shadow_banned: false, deactivated: false },
      created_at: at,
      updated_at: at,
      last_active_at: null,
    };
  }

  #conversation(c: { id: string; members: string[]; key: string | null }) {
    return {
      id: c.id,
      type: "direct",
      state: "active",
      frozen_reason: null,
      expires_at: null,
      key: c.key,
      members: [],
      request_message_limit: null,
      last_seq: 0,
      version: 1,
      last_message: null,
      metadata: {},
      created_at: now(),
      updated_at: now(),
    };
  }

  /** The command line's sign-in operations (ADR-0052); true when it answered. */
  #commandLine(
    req: IncomingMessage,
    path: string,
    body: Record<string, unknown>,
    send: (status: number, value: unknown) => void,
    fail: (status: number, code: string, message: string) => void,
  ): boolean {
    const route = `${req.method} ${path}`;
    if (route === "POST /cli/sign_ins") {
      this.signIn.polls = 0;
      send(201, {
        device_code: "device_fake",
        user_code: "WDJB-MJHT",
        verification_uri: "https://app.pingspan.test/cli",
        verification_uri_complete: "https://app.pingspan.test/cli?code=WDJB-MJHT",
        expires_in: 600,
        interval: 0,
      });
      return true;
    }
    if (route === "POST /cli/sessions") {
      if (body.device_code !== "device_fake") fail(400, "expired_token", "No sign-in.");
      else if (++this.signIn.polls <= this.signIn.afterPolls || this.signIn.answer === "never")
        fail(400, "authorization_pending", "Waiting.");
      else if (this.signIn.answer === "deny") fail(400, "access_denied", "Refused.");
      else
        send(200, {
          token: `cs_fake${this.signIn.polls}`,
          expires_at: "2027-01-07T21:12:00Z",
          live_allowed: this.signIn.live,
        });
      return true;
    }
    if (!path.startsWith("/cli/")) return false;
    const token = /^Bearer (cs_\w+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (token === undefined || this.signedOut.has(token)) {
      fail(401, "unauthenticated", "No session.");
      return true;
    }
    const environment = (id: string, mode: string) => ({ id, mode, state: "active" });
    if (route === "GET /cli/account")
      send(200, {
        person: { id: randomUUID(), email: "otavio@matchbox.app", created_at: now() },
        organizations: [
          {
            id: randomUUID(),
            name: "Matchbox Labs",
            role: "owner",
            created_at: now(),
            state: "active",
            cli_live: this.cliLive,
            apps: [
              {
                id: "app_matchbox",
                name: "Matchbox",
                environments: [
                  environment(this.environmentId, "test"),
                  environment(this.liveEnvironmentId, "live"),
                ],
              },
            ],
          },
          {
            id: randomUUID(),
            name: "Side project",
            role: "developer",
            created_at: now(),
            state: "active",
            cli_live: true,
            apps: [
              {
                id: "app_pager",
                name: "Pager",
                environments: [environment(this.pagerEnvironmentId, "test")],
              },
            ],
          },
        ],
        session: {
          id: randomUUID(),
          computer_name: "otavio-mbp",
          platform: "macos",
          live_allowed: this.signIn.live,
          created_at: now(),
          expires_at: "2027-01-07T21:12:00Z",
        },
      });
    else if (route === "POST /cli/environment_tokens") {
      if (body.environment_id === this.liveEnvironmentId && !(this.signIn.live && this.cliLive))
        fail(403, "cli_live_not_allowed", "Live is not allowed.");
      else
        send(201, {
          token: `ct_${String(body.environment_id)}`,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        });
    } else if (route === "DELETE /cli/session") {
      this.signedOut.add(token);
      send(204, null);
    } else fail(404, "not_found", `No route ${route}.`);
    return true;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = (req.url ?? "").replace(/^\/v1/, "").split("?")[0] ?? "";
    this.calls.push(`${req.method} ${path}`);
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const fail = (status: number, code: string, message: string) =>
      send(status, { error: { code, message, request_id: "req_fake" } });
    const handled = this.#commandLine(req, path, body, send, fail);
    if (handled) return;
    // An environment token stands for its environment, as a key does.
    const environmentToken = /^Bearer ct_(.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (environmentToken === undefined && !req.headers.authorization?.startsWith("Bearer sk_"))
      return fail(401, "unauthenticated", "No key.");
    if (environmentToken !== undefined) {
      const route = `${req.method} ${path}`;
      if (route === "GET /environment")
        return send(200, {
          id: environmentToken,
          mode: environmentToken === this.liveEnvironmentId ? "live" : "test",
        });
      if (route === "GET /webhook_endpoints") return send(200, { data: this.endpoints });
      if (route === "GET /api_keys") return send(200, { data: this.keys });
      return fail(404, "not_found", `No route ${route} for an environment token.`);
    }
    if (!req.headers.authorization?.startsWith("Bearer sk_"))
      return fail(401, "unauthenticated", "No key.");
    if (req.headers.authorization.includes("_revoked"))
      return fail(401, "unauthenticated", "The key is revoked.");
    const route = `${req.method} ${path}`;
    // A send_only key, as the API's bearer scopes have it: no reading users or endpoints.
    if (
      req.headers.authorization.includes("_sendonly") &&
      (route.startsWith("GET /users/") ||
        route.startsWith("GET /webhook_") ||
        route === "GET /api_keys")
    )
      return fail(403, "forbidden", "This key's scope can't call this.");
    let m: RegExpExecArray | null;
    if (route === "GET /environment") return send(200, { id: this.environmentId, mode: this.mode });
    if (route === "GET /api_keys") return send(200, { data: this.keys });
    if (route === "POST /api_keys") {
      const k = {
        ...this.keys[0],
        id: id("key"),
        name: body.name ?? null,
        scope: body.scope,
        last4: "Q8ws",
      };
      this.keys.push(k);
      return send(201, { ...k, secret: `sk_${this.mode}_newsecretQ8ws` });
    }
    m = /^POST \/api_keys\/([^/]+)\/rotate$/.exec(route);
    if (m) {
      const old = this.keys.find((k) => k.id === m?.[1]);
      if (!old) return fail(404, "not_found", "No key.");
      const k = { ...old, id: id("key"), last4: "9xYz" };
      this.keys.push(k);
      return send(201, { ...k, secret: `sk_${this.mode}_rotated9xYz` });
    }
    m = /^POST \/api_keys\/([^/]+)\/revoke$/.exec(route);
    if (m) {
      const k = this.keys.find((x) => x.id === m?.[1]);
      if (!k) return fail(404, "not_found", "No key.");
      k.status = "revoked";
      k.revoked_at = now();
      return send(200, k);
    }
    if (route === "GET /webhook_endpoints") return send(200, { data: this.endpoints });
    if (route === "POST /webhook_listeners")
      return send(201, {
        url: "ws://core.fake/v1/listen",
        ticket: `ticket${++this.listenerTickets}`,
        secret: "whsec_AAAAexampleAAAAlistenerAAAAsecretAAA",
        expires_in: 60,
      });
    m = /^POST \/webhook_endpoints\/([^/]+)\/test$/.exec(route);
    if (m)
      return send(200, { ...this.testAnswer, event_id: `evt_${randomUUID()}`, latency_ms: 38 });
    if (route === "GET /webhook_events")
      return send(200, { data: this.events.slice(0, 100), has_more: false });
    m = /^POST \/webhook_events\/([^/]+)\/replay$/.exec(route);
    if (m) {
      const e = this.events.find((x) => x.id === m?.[1]);
      return e ? send(200, e) : fail(404, "not_found", "No event.");
    }
    m = /^GET \/users\/([^/]+)$/.exec(route);
    if (m) {
      const u = this.users.get(decodeURIComponent(m[1] ?? ""));
      return u ? send(200, this.#user(u)) : fail(404, "not_found", "No user.");
    }
    m = /^PUT \/users\/([^/]+)$/.exec(route);
    if (m) {
      const u = { id: decodeURIComponent(m[1] ?? ""), name: body.name };
      this.users.set(u.id, u);
      return send(200, this.#user(u));
    }
    if (route === "POST /conversations") {
      const key = body.key ?? null;
      let c = [...this.conversations.values()].find(
        (x) => x.key === key && x.members.join() === body.members.join(),
      );
      if (!c) {
        c = { id: randomUUID(), members: body.members, key };
        this.conversations.set(c.id, c);
        this.emit("conversation.created", { conversation: { id: c.id } });
      }
      return send(200, this.#conversation(c));
    }
    m = /^PATCH \/conversations\/([^/]+)$/.exec(route);
    if (m) {
      const c = this.conversations.get(m[1] ?? "");
      if (!c) return fail(404, "not_found", "No conversation.");
      this.emit("conversation.updated", { conversation: { id: c.id } });
      return send(200, this.#conversation(c));
    }
    m = /^POST \/conversations\/([^/]+)\/messages$/.exec(route);
    if (m) {
      const msg = this.#message(m[1] ?? "", body.sender_id, body.text);
      this.emit("message.created", { message: { id: msg.id } });
      return send(201, msg);
    }
    m = /^(PATCH|DELETE) \/conversations\/([^/]+)\/messages\/([^/]+)$/.exec(route);
    if (m) {
      const msg = {
        ...this.#message(m[2] ?? "", "pingspan-cli-alice", body.text ?? ""),
        id: m[3] ?? "",
      };
      this.emit(m[1] === "PATCH" ? "message.updated" : "message.deleted", {
        message: { id: msg.id },
      });
      return send(200, msg);
    }
    m = /^POST \/conversations\/([^/]+)\/decline$/.exec(route);
    if (m) {
      const c = this.conversations.get(m[1] ?? "");
      if (!c) return fail(404, "not_found", "No conversation.");
      this.emit("conversation.request_declined", {
        conversation: { id: c.id },
        user_id: body.user_id,
      });
      return send(200, this.#conversation(c));
    }
    m = /^DELETE \/conversations\/([^/]+)$/.exec(route);
    if (m) {
      this.emit("conversation.deleted", { conversation: { id: m[1] } });
      res.writeHead(204).end();
      return;
    }
    m = /^POST \/conversations\/([^/]+)\/reports$/.exec(route);
    if (m) {
      const report = {
        id: id("rep"),
        conversation_id: m[1],
        reporter_id: body.reporter_id,
        reported_user_id: body.reported_user_id,
        message_id: body.message_id ?? null,
        reason: body.reason,
        note: null,
        message: null,
        message_versions: [],
        context: [],
        reporter_deleted: false,
        reported_user_deleted: false,
        created_at: now(),
      };
      this.emit("report.created", { report: { id: report.id } });
      return send(201, report);
    }
    m = /^DELETE \/users\/([^/]+)$/.exec(route);
    if (m) {
      const userId = decodeURIComponent(m[1] ?? "");
      this.users.delete(userId);
      this.emit("user.deleted", { user_id: userId });
      res.writeHead(204).end();
      return;
    }
    fail(404, "not_found", `No route ${route}.`);
  }
}
