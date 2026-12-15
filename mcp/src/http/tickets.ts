// The short-lived HS256 JWTs the hosted server and the Edge API pass under MCP_SECRET
// (ADR-0042), each with an audience of its own so none passes for another. The Edge API
// reads and writes the same three (api/internal/app/agent_connections.go).
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";

const INTERACTION_AUDIENCE = "pingspan-mcp-interaction";
const CONSENT_AUDIENCE = "pingspan-mcp-consent";
const CONNECTION_AUDIENCE = "pingspan-edge-mcp";

/** How long a consent ticket lasts (the Edge API's consentTTL). */
const CONSENT_TTL_SECONDS = 120;
/** How long a connection token lasts (the Edge API's domain.ConnectionTokenTTL). */
const CONNECTION_TOKEN_TTL_SECONDS = 300;
/** The prefix the Edge API tells a connection token by. */
const CONNECTION_TOKEN_PREFIX = "ac_";

/** A consent ticket's own claims, as the Edge API signs them (TS-10). */
const ConsentClaims = z.object({
  sub: z.string().min(1),
  interaction: z.string(),
  access: z.enum(["full", "read_only"]),
});

/** What the person let the agent do, as the Edge API's AgentAccess. */
type Access = z.infer<typeof ConsentClaims>["access"];

/** The connection a consent ticket names, and what the person let its agent do. */
export interface Consent {
  connection: string;
  access: Access;
}

/** The agent asking to connect, as the dashboard's consent page shows it. */
export interface AgentClient {
  id: string;
  name: string;
  redirectUri: string;
}

/** Each access the agent asked for, by the scopes it requested. */
export type AskedAccess = readonly Access[];

const now = () => Math.floor(Date.now() / 1000);

export class Tickets {
  readonly #secret: Uint8Array;

  constructor(secret: Uint8Array) {
    this.#secret = secret;
  }

  /**
   * The interaction ticket the browser takes to the dashboard's consent page: the sign-in
   * in progress (`sub`), the agent asking and the accesses it asked for, so the page offers
   * and the Edge API stores only one this server can grant, until the sign-in itself ends
   * at `expiresAt`.
   */
  interaction(
    uid: string,
    client: AgentClient,
    access: AskedAccess,
    expiresAt: number,
  ): Promise<string> {
    return new SignJWT({
      client_id: client.id,
      client_name: client.name,
      redirect_uri: client.redirectUri,
      access,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(uid)
      .setAudience(INTERACTION_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(this.#secret);
  }

  /**
   * The connection a consent ticket names, with its access, if it is genuine, current
   * and finishes the sign-in `uid`; otherwise undefined.
   */
  async consent(ticket: string, uid: string): Promise<Consent | undefined> {
    try {
      const { payload } = await jwtVerify(ticket, this.#secret, {
        algorithms: ["HS256"],
        audience: CONSENT_AUDIENCE,
        requiredClaims: ["sub", "iat", "exp"],
        maxTokenAge: CONSENT_TTL_SECONDS,
      });
      const claims = ConsentClaims.safeParse(payload);
      return claims.success && claims.data.interaction === uid
        ? { connection: claims.data.sub, access: claims.data.access }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** A connection token acting as the connection's mcp_test key for 5 minutes. */
  async connectionToken(connection: string): Promise<string> {
    const issuedAt = now();
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(connection)
      .setAudience(CONNECTION_AUDIENCE)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + CONNECTION_TOKEN_TTL_SECONDS)
      .sign(this.#secret);
    return CONNECTION_TOKEN_PREFIX + jwt;
  }
}
