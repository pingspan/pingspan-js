// The authorization server's storage (ADR-0042): oidc-provider's adapter interface over
// one table, mcp_oauth.records, reached as pingspan_mcp. Each record is the library's
// JSON payload, keyed by its model and id, with the fields the library looks records up
// by copied into indexed columns, and the time it expires.
//
// The library keys a token by its value: an opaque access or refresh token, an
// authorization code, a session cookie or an interaction id IS the record's id, and its
// payload repeats it as `jti`. So no value is stored plain (SEC-2), a record's id is the
// HMAC of its model and id (RecordKeys.storedId) and its `jti` is sealed
// (RecordKeys.sealJti), as are an interaction's resume URL and session cookie id, which
// repeat its own id and its session's: a copy of the table opens nothing. Only clients and
// grants keep their ids, which carry no access: a client id is public and a grant id is
// reached only through a token, and other records name them in the client_id and grant_id
// columns.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { type Adapter, type AdapterPayload, errors } from "oidc-provider";
import type { Pool } from "pg";

/** The models whose ids are stored as they are: none of them grants access. */
const PLAIN_ID_MODELS: ReadonlySet<string> = new Set(["Client", "Grant"]);

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/**
 * The keys that hide record ids at rest: an HMAC-SHA256 key for the stored id and an
 * AES-256-GCM key for the payload's `jti`, both 32 bytes derived from MCP_SECRET.
 */
export class RecordKeys {
  readonly #idKey: Uint8Array;
  readonly #jtiKey: Uint8Array;

  constructor(idKey: Uint8Array, jtiKey: Uint8Array) {
    if (idKey.byteLength !== 32 || jtiKey.byteLength !== 32) {
      throw new TypeError("record keys must be 32 bytes");
    }
    this.#idKey = idKey;
    this.#jtiKey = jtiKey;
  }

  /** Whether a model's records are keyed by a hash of their id. */
  static hides(model: string): boolean {
    return !PLAIN_ID_MODELS.has(model);
  }

  /** The id a record is stored under: its own for a client or grant, else its HMAC. */
  storedId(model: string, id: string): string {
    if (!RecordKeys.hides(model)) return id;
    return createHmac("sha256", this.#idKey).update(`${model}\0${id}`).digest("base64url");
  }

  /** The jti sealed for its record, with the model and stored id as associated data. */
  sealJti(model: string, storedId: string, jti: string): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#jtiKey, nonce);
    cipher.setAAD(Buffer.from(`${model}\0${storedId}`));
    const sealed = Buffer.concat([cipher.update(jti, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64url");
  }

  /** The jti sealJti sealed; throws when the value was not sealed for this record. */
  openJti(model: string, storedId: string, sealed: string): string {
    const raw = Buffer.from(sealed, "base64url");
    if (raw.byteLength < NONCE_BYTES + TAG_BYTES) throw new TypeError("sealed jti is too short");
    const decipher = createDecipheriv("aes-256-gcm", this.#jtiKey, raw.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(`${model}\0${storedId}`));
    decipher.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
    return Buffer.concat([
      decipher.update(raw.subarray(NONCE_BYTES, raw.byteLength - TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  }
}

export class PostgresAdapter implements Adapter {
  readonly #model: string;
  readonly #pool: Pool;
  readonly #keys: RecordKeys;

  constructor(model: string, pool: Pool, keys: RecordKeys) {
    this.#model = model;
    this.#pool = pool;
    this.#keys = keys;
  }

  async upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
    const storedId = this.#keys.storedId(this.#model, id);
    await this.#pool.query(
      `INSERT INTO mcp_oauth.records (model, id, payload, grant_id, uid, client_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))
       ON CONFLICT (model, id) DO UPDATE
         SET payload = EXCLUDED.payload, grant_id = EXCLUDED.grant_id, uid = EXCLUDED.uid,
             client_id = EXCLUDED.client_id, expires_at = EXCLUDED.expires_at`,
      [
        this.#model,
        storedId,
        this.#hidden(storedId, payload),
        payload.grantId ?? null,
        payload.uid ?? null,
        clientOf(payload),
        expiresIn ?? null,
      ],
    );
  }

  find(id: string): Promise<AdapterPayload | undefined> {
    return this.#one("id = $2", this.#keys.storedId(this.#model, id));
  }

  findByUid(uid: string): Promise<AdapterPayload | undefined> {
    return this.#one("uid = $2", uid);
  }

  // The device flow is off, so no record has a user code.
  async findByUserCode(): Promise<undefined> {
    return undefined;
  }

  /**
   * Marks a code or refresh token used. Only one caller can: a second, racing the first
   * past the library's own check, is refused as a used grant.
   */
  async consume(id: string): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `UPDATE mcp_oauth.records SET consumed_at = now()
        WHERE model = $1 AND id = $2 AND consumed_at IS NULL`,
      [this.#model, this.#keys.storedId(this.#model, id)],
    );
    if (rowCount !== 1) throw new errors.InvalidGrant("grant request is invalid");
  }

  async destroy(id: string): Promise<void> {
    await this.#pool.query("DELETE FROM mcp_oauth.records WHERE model = $1 AND id = $2", [
      this.#model,
      this.#keys.storedId(this.#model, id),
    ]);
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await this.#pool.query("DELETE FROM mcp_oauth.records WHERE model = $1 AND grant_id = $2", [
      this.#model,
      grantId,
    ]);
  }

  async #one(where: string, value: string): Promise<AdapterPayload | undefined> {
    const { rows } = await this.#pool.query<{
      id: string;
      payload: AdapterPayload;
      consumed: string | null;
    }>(
      // A bigint arrives as a string.
      `SELECT id, payload, extract(epoch FROM consumed_at)::bigint AS consumed
         FROM mcp_oauth.records
        WHERE model = $1 AND ${where} AND (expires_at IS NULL OR expires_at > now())
        ORDER BY created_at DESC LIMIT 1`,
      [this.#model, value],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const payload = this.#shown(row.id, row.payload);
    if (payload === undefined) return undefined;
    return row.consumed === null ? payload : { ...payload, consumed: Number(row.consumed) };
  }

  /** The payload as stored: a hidden model's ids sealed in place of their values. */
  #hidden(storedId: string, payload: AdapterPayload): AdapterPayload {
    if (!RecordKeys.hides(this.#model)) return payload;
    return withIds(payload, (value) => this.#keys.sealJti(this.#model, storedId, value));
  }

  /**
   * The payload as the library stored it: #hidden undone. Undefined, as a record that is
   * not there, when a sealed id does not open: a record moved to another row, or one stored
   * before ids were hidden, which the library would otherwise fail on.
   */
  #shown(storedId: string, payload: AdapterPayload): AdapterPayload | undefined {
    if (!RecordKeys.hides(this.#model)) return payload;
    try {
      return withIds(payload, (value) => this.#keys.openJti(this.#model, storedId, value));
    } catch {
      return undefined;
    }
  }
}

/**
 * The payload with `change` applied to each field that repeats a hidden id: its `jti`, and
 * for an interaction its resume URL (`returnTo`, which ends in the interaction's own id) and
 * its browser session's cookie id (`session.cookie`).
 */
function withIds(payload: AdapterPayload, change: (value: string) => string): AdapterPayload {
  const out: AdapterPayload = { ...payload };
  if (typeof payload.jti === "string") out.jti = change(payload.jti);
  if (typeof payload.returnTo === "string") out.returnTo = change(payload.returnTo);
  if (typeof payload.session?.cookie === "string") {
    out.session = { ...payload.session, cookie: change(payload.session.cookie) };
  }
  return out;
}

/**
 * The client a record names: a token's or grant's clientId, or the client an interaction
 * (a sign-in in progress) was started by, which it holds only in its request parameters.
 */
function clientOf(payload: AdapterPayload): string | null {
  if (payload.clientId !== undefined) return payload.clientId;
  const fromParams = payload.params?.client_id;
  return typeof fromParams === "string" ? fromParams : null;
}

/**
 * Removes up to `limit` records that are done with: expired ones, and registered clients
 * a day old that no grant and no sign-in in progress names. Says how many it removed.
 */
export async function deleteExpiredRecords(pool: Pool, limit: number): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM mcp_oauth.records
      WHERE ctid = ANY (ARRAY(
              SELECT ctid FROM mcp_oauth.records WHERE expires_at <= now()
              UNION ALL
              SELECT c.ctid FROM mcp_oauth.records c
               WHERE c.model = 'Client' AND c.created_at <= now() - interval '1 day'
                 AND NOT EXISTS (SELECT 1 FROM mcp_oauth.records g
                                  WHERE g.client_id = c.id AND g.model IN ('Grant', 'Interaction'))
              LIMIT $1))`,
    [limit],
  );
  return rowCount ?? 0;
}
