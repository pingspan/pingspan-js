// The hosted MCP server's HTTP routes (ADR-0042), on the Express app the MCP SDK serves
// on: the MCP endpoint, its protected resource metadata (RFC 9728), the sign-in hand-off
// to and from the dashboard, and the authorization server's own endpoints.

import {
  InvalidTokenError,
  OAuthError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ChatError, ChatServer } from "@pingspan/sdk/server";
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from "express";
import type Provider from "oidc-provider";
import { errors } from "oidc-provider";
import { z } from "zod";
import { Docs } from "../docs.js";
import { createServer } from "../server.js";
import type { HttpConfig } from "./config.js";
import type { Log } from "./log.js";
import { askedAccess, READ_ONLY_SCOPE, SCOPE, SCOPES } from "./provider.js";
import type { Tickets } from "./tickets.js";

/** How long the middleware may treat a test key as valid; the API checks it on every call. */
const KEY_CHECK_SECONDS = 60;

/** The consent page's form post (TS-10), bounded as the Edge API bounds its tickets (SEC-5). */
const ConsentForm = z.object({ consent: z.string().max(4096) });

/**
 * Who a request acts as: a test key the client sent, or an agent connection, and whether
 * it may only read (a read-only connection).
 */
type Caller = ({ apiKey: string } | { connection: string }) & { readOnly: boolean };

export function createApp(
  config: HttpConfig,
  provider: Provider,
  tickets: Tickets,
  log: Log,
): Express {
  const docs = new Docs({ baseUrl: config.docsUrl, searchKey: config.docsSearchKey });
  const resource = config.mcpUrl;
  const app = express();
  app.disable("x-powered-by");
  // Answers only for the MCP URL's host, so a page that rebinds another name to this
  // server reaches nothing (DNS rebinding), and for loopback names, which no page can
  // rebind, for the container's health check.
  app.use(hostHeaderValidation([resource.hostname, "localhost", "127.0.0.1"]));

  app.use(
    new URL(getOAuthProtectedResourceMetadataUrl(resource)).pathname,
    metadataHandler({
      resource: resource.href,
      authorization_servers: [config.issuer],
      scopes_supported: [...SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "PingSpan",
    }),
  );

  // Whether the Edge API still takes the connection: it answers connection_ended once the
  // connection ended (a password reset, the person leaving the organization, its 30 days).
  const connectionLive = async (connection: string) => {
    const chat = new ChatServer({
      apiKey: await tickets.connectionToken(connection),
      baseUrl: config.apiUrl,
      // Every MCP request waits on this check: one short attempt, so a slow or unreachable
      // Edge API fails open quickly instead of holding the request through retries.
      maxRetries: 0,
      timeoutMs: 3_000,
    });
    try {
      await chat.environment.get();
      return true;
    } catch (err) {
      if (err instanceof ChatError && err.code === "connection_ended") return false;
      // Anything else (the environment refused, the API unreachable, a token the Edge API
      // does not take, as under a different MCP_SECRET) is the tool call's to report, as it
      // would be without this check, and ends no grant.
      return true;
    }
  };
  // No required scope: a token carries mcp_test or mcp_test_read_only, which the verifier
  // checks, and a 401 then names no scope, so clients ask for every scope the metadata
  // lists and get the one the person chooses.
  const verify = verifier(provider, resource, connectionLive);
  const auth = requireBearerAuth({
    // The middleware answers a failure that is not an OAuth refusal (the database
    // unreachable), or a ServerError, with a 500 of its own and never reaches the error
    // handler: log it as that would.
    verifier: {
      async verifyAccessToken(token) {
        try {
          return await verify.verifyAccessToken(token);
        } catch (err) {
          if (!(err instanceof OAuthError) || err instanceof ServerError)
            log.error({ err }, "request failed");
          throw err;
        }
      },
    },
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    expectedResource: resource,
  });
  app.post(resource.pathname, auth, express.json(), async (req, res) => {
    const caller = req.auth?.extra?.caller as Caller;
    const apiKey =
      "apiKey" in caller ? caller.apiKey : await tickets.connectionToken(caller.connection);
    const server = createServer(new ChatServer({ apiKey, baseUrl: config.apiUrl }), docs, {
      readOnly: caller.readOnly,
    });
    // Stateless: each request gets a server and a transport of its own.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  // A stateless server has no stream to resume and no session to end.
  app.all(resource.pathname, (_req, res) => {
    res
      .set("Allow", "POST")
      .status(405)
      .json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      });
  });

  // The sign-in hand-off: the authorization server sends the browser here, and from here
  // to the dashboard's consent page with an interaction ticket.
  app.get("/interaction/:uid", async (req, res) => {
    const interaction = await current(provider, req, res);
    const client = await provider.Client.find(String(interaction.params.client_id));
    if (client === undefined) throw new errors.InvalidClient("client not found");
    const access = askedAccess(String(interaction.params.scope ?? ""));
    // An agent that asked for neither scope could get no token, so it hears why at once
    // instead of after the person consents.
    if (access.length === 0) {
      await provider.interactionFinished(
        req,
        res,
        {
          error: "invalid_scope",
          error_description: "The agent asked for no scope of this server.",
        },
        { mergeWithLastSubmission: false },
      );
      return;
    }
    const ticket = await tickets.interaction(
      interaction.uid,
      {
        id: client.clientId,
        name: client.clientName ?? client.clientId,
        redirectUri: String(interaction.params.redirect_uri),
      },
      access,
      interaction.exp,
    );
    const consent = new URL("connect-agent", withSlash(config.dashboardUrl));
    // In the fragment, as the sign-in emails carry their tokens, so no server or proxy log
    // and no Referer header holds it (SEC-2).
    consent.hash = new URLSearchParams({ interaction: ticket }).toString();
    res.redirect(303, consent.href);
  });

  // The consent page posts the Edge API's consent ticket here: the grant names the
  // connection it stored, and the sign-in finishes with a code for the agent.
  app.post(
    "/interaction/:uid/confirm",
    express.urlencoded({ extended: false }),
    async (req, res) => {
      const interaction = await current(provider, req, res);
      const form = ConsentForm.safeParse(req.body);
      const consent = form.success
        ? await tickets.consent(form.data.consent, interaction.uid)
        : undefined;
      if (consent === undefined)
        throw new errors.InvalidRequest("consent ticket is invalid or expired");
      // The scope of the access the person chose is granted and the other refused, so
      // the authorization server asks no further consent for it.
      const granted = consent.access === "read_only" ? READ_ONLY_SCOPE : SCOPE;
      const requested = new Set(String(interaction.params.scope ?? "").split(" "));
      // A token carries only scopes the agent asked for. The Edge API already refuses an
      // access the ticket does not name; this holds if a consent ticket says otherwise.
      if (!requested.has(granted)) {
        await provider.interactionFinished(
          req,
          res,
          {
            error: "invalid_scope",
            error_description: "The agent did not ask for the access the person chose.",
          },
          { mergeWithLastSubmission: false },
        );
        return;
      }
      const grant = new provider.Grant({
        accountId: consent.connection,
        clientId: String(interaction.params.client_id),
      });
      const refused = SCOPES.filter((scope) => scope !== granted);
      grant.addResourceScope(resource.href, granted);
      grant.rejectResourceScope(resource.href, refused.join(" "));
      const oidc = ["openid", "offline_access", granted].filter((scope) => requested.has(scope));
      if (oidc.length > 0) grant.addOIDCScope(oidc.join(" "));
      const rejected = refused.filter((scope) => requested.has(scope));
      if (rejected.length > 0) grant.rejectOIDCScope(rejected.join(" "));
      const grantId = await grant.save();
      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: consent.connection }, consent: { grantId } },
        { mergeWithLastSubmission: false },
      );
    },
  );

  // The person declined on the consent page.
  app.post("/interaction/:uid/abort", async (req, res) => {
    await current(provider, req, res);
    await provider.interactionFinished(
      req,
      res,
      { error: "access_denied", error_description: "The person declined to connect the agent." },
      { mergeWithLastSubmission: false },
    );
  });

  // Everything else is the authorization server's: its metadata (RFC 8414), authorize,
  // token, registration, revocation and keys.
  app.use(provider.callback());
  app.use(errorHandler(log));
  return app;
}

/** The sign-in in progress that this browser's cookie names, which must be the path's. */
async function current(provider: Provider, req: Request, res: Response) {
  const interaction = await provider.interactionDetails(req, res);
  if (interaction.uid !== req.params.uid) throw new errors.SessionNotFound("interaction mismatch");
  return interaction;
}

/**
 * Accepts an sk_test_ key, or one of this server's own access tokens for `resource` whose
 * connection the Edge API still takes. A token whose connection ended ends its grant, so
 * the agent's refresh token stops too, and answers 401, which sends the agent to sign in
 * again instead of failing every tool call.
 */
function verifier(
  provider: Provider,
  resource: URL,
  connectionLive: (connection: string) => Promise<boolean>,
): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token) {
      if (token.startsWith("sk_test_")) {
        const caller: Caller = { apiKey: token, readOnly: false };
        return {
          token,
          clientId: "api-key",
          scopes: [SCOPE],
          expiresAt: Math.floor(Date.now() / 1000) + KEY_CHECK_SECONDS,
          resource,
          extra: { caller },
        };
      }
      const accessToken = await provider.AccessToken.find(token);
      if (accessToken === undefined || accessToken.isExpired || accessToken.aud !== resource.href)
        throw new InvalidTokenError("The access token is invalid or expired.");
      const scopes = [...accessToken.scopes];
      if (!SCOPES.some((scope) => scopes.includes(scope)))
        throw new InvalidTokenError("The access token carries no scope of this server.");
      if (!(await connectionLive(accessToken.accountId))) {
        await endGrant(provider, accessToken.grantId);
        throw new InvalidTokenError("The agent connection ended; sign in again.");
      }
      const caller: Caller = {
        connection: accessToken.accountId,
        readOnly: !scopes.includes(SCOPE),
      };
      return {
        token,
        clientId: accessToken.clientId ?? "",
        scopes,
        expiresAt: accessToken.exp,
        resource,
        extra: { caller },
      };
    },
  };
}

/** Removes a grant and every code and token issued under it. */
async function endGrant(provider: Provider, grantId: string | undefined): Promise<void> {
  if (grantId === undefined) return;
  await Promise.all([
    provider.AccessToken.revokeByGrantId(grantId),
    provider.RefreshToken.revokeByGrantId(grantId),
    provider.AuthorizationCode.revokeByGrantId(grantId),
    provider.Grant.find(grantId).then((grant) => grant?.destroy()),
  ]);
}

/** The dashboard URL as a base that keeps its path, for a relative page path. */
function withSlash(url: URL): URL {
  return url.pathname.endsWith("/") ? url : new URL(`${url.href}/`);
}

/** A refusal of the client's request: an error with a 4xx status, as body-parser's (a
 * malformed or too large body, an unsupported charset) and the router's (a path
 * parameter that is not valid percent-encoding) carry. */
const ClientError = z.object({
  status: z.number().int().min(400).max(499),
});

// The authorization server's errors answer as OAuth errors; anything else is a 500 that
// says nothing of its cause, which is logged as an error (ADR-0078).
const errorHandler =
  (log: Log): ErrorRequestHandler =>
  (err, _req, res, _next) => {
    if (err instanceof errors.OIDCProviderError) {
      res
        .status(err.statusCode)
        .json({ error: err.error, error_description: err.error_description });
      return;
    }
    // The body parsers' and the router's own refusals are the client's: they answer with
    // their 4xx status and are not logged, so no one sending malformed requests sets off
    // the error alerts.
    const parsed = ClientError.safeParse(err);
    if (parsed.success) {
      if (!res.headersSent) res.status(parsed.data.status).json({ error: "invalid_request" });
      return;
    }
    log.error({ err }, "request failed");
    if (!res.headersSent) res.status(500).json({ error: "server_error" });
  };
