/** Sets the RFC 9562 version and variant bits and writes the 16 bytes as a UUID string. */
function format(b: Uint8Array, version: number): string {
  b[6] = (b[6] & 0x0f) | (version << 4);
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Random bytes from Web Crypto where the runtime has it. React Native has none, so there
 * they come from Math.random, as stream-chat's ids do (#502), so there an Idempotency-Key
 * falls short of SEC-12's 122 random bits: its bits are not from a secure source. That is
 * tolerated only because a client_message_id dedupes one sender's sends in one
 * conversation, and Chat Core scopes a client's Idempotency-Key to its user (ADR-0033).
 * ChatServer's keys, which the Edge API scopes to the whole tenant, are made on servers,
 * which have Web Crypto. Remove the fallback once every React Native version the SDK
 * supports has crypto.getRandomValues.
 */
function randomBytes(): Uint8Array {
  const b = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function")
    return crypto.getRandomValues(b);
  for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  return b;
}

/** RFC 9562 UUIDv4: 122 random bits. For every Idempotency-Key (SEC-12). */
export function uuidv4(): string {
  return format(randomBytes(), 4);
}

/**
 * RFC 9562 UUIDv7: 48-bit Unix ms timestamp, then random bits. For ids that are stored and
 * ordered by when they were made: client_message_id and the write queue's ids (SEC-12).
 */
export function uuidv7(): string {
  const b = randomBytes();
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  return format(b, 7);
}

/** The time a UUIDv7 was made, from its 48-bit timestamp, as an ISO 8601 string. */
export function uuidv7Time(id: string): string {
  return new Date(Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toISOString();
}
