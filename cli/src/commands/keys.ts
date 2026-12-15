import type { ApiKey, ApiKeyScope, ChatServer } from "@pingspan/sdk/server";
import { CliError, usageError } from "../errors.js";
import { ago, day } from "../format.js";
import type { Place } from "../output.js";
import type { Session } from "../session.js";

const SCOPES: ApiKeyScope[] = ["full", "send_only", "read_only", "mcp_test"];

const keyJson = (k: ApiKey, place: Place) => ({
  id: k.id,
  name: k.name,
  scope: k.scope,
  last4: k.last4,
  status: k.status,
  created_at: k.createdAt,
  revoked_at: k.revokedAt,
  last_used_at: k.lastUsedAt,
  mode: place.mode,
});

const shown = (k: ApiKey, place: Place) => `sk_${place.mode}_…${k.last4}`;

export async function listKeys(s: Session): Promise<void> {
  const { chat, place } = await s.connect();
  const out = s.out;
  const keys = await chat.apiKeys.list();
  out.data({ data: keys.map((k) => keyJson(k, place)) });
  out.table(
    ["NAME", "SCOPE", "KEY", "CREATED", "LAST USED"],
    keys.map((k) => {
      const row = [
        k.name ?? out.dim("unnamed"),
        k.scope,
        shown(k, place),
        day(k.createdAt),
        k.status === "revoked"
          ? out.dim("revoked")
          : k.lastUsedAt
            ? ago(k.lastUsedAt)
            : out.dim("never"),
      ];
      return k.status === "revoked" ? row.map(out.dim) : row;
    }),
  );
}

/** A key by its id or, ignoring case, its name. */
async function findKey(chat: ChatServer, ref: string): Promise<ApiKey> {
  const keys = (await chat.apiKeys.list()).filter((k) => k.status !== "revoked");
  const byId = keys.find((k) => k.id === ref);
  if (byId) return byId;
  const byName = keys.filter((k) => k.name?.toLowerCase() === ref.toLowerCase());
  if (byName.length === 1 && byName[0]) return byName[0];
  if (byName.length > 1)
    throw usageError(
      `${byName.length} active keys are named "${ref}". Name one by its id: ${byName.map((k) => k.id).join(", ")}.`,
      "ambiguous_key",
    );
  throw new CliError(`No active key has the id or name "${ref}".`, {
    code: "not_found",
    fix: "pingspan keys",
  });
}

const printSecret = (s: Session, secret: string) => {
  const out = s.out;
  out.line();
  out.line(`  ${out.bold(secret)}`);
  out.line();
  out.warn("Shown only now. PingSpan keeps a hash, so save it in your secret store.");
};

export async function createKey(s: Session, o: { name?: string; scope: string }): Promise<void> {
  const scope = SCOPES.find((x) => x === o.scope);
  if (!scope) throw usageError(`--scope is one of ${SCOPES.join(", ")}.`, "invalid_flag");
  const { chat, place } = await s.connect();
  const k = await chat.apiKeys.create({ scope, name: o.name });
  const out = s.out;
  out.data({ ...keyJson(k, place), secret: k.secret });
  out.ok(`Created ${out.bold(k.name ?? "a key")} ${out.dim(`${k.scope} · ${k.id}`)}`);
  printSecret(s, k.secret);
  out.note(out.dim("  Then set PINGSPAN_API_KEY to it where it runs."));
}

export async function rotateKey(s: Session, ref: string): Promise<void> {
  const { chat, place } = await s.connect();
  const out = s.out;
  const old = await findKey(chat, ref);
  out.line(
    `Rotating ${out.bold(old.name ?? old.id)} ${out.dim(`(${old.scope}, ${shown(old, place)})`)}.`,
  );
  out.line("The old key keeps working until you revoke it, so deploy the new one first.");
  await s.confirmLive(
    place,
    "Type the key's last 4 characters to rotate this live key:",
    old.last4,
  );
  const k = await chat.apiKeys.rotate(old.id);
  out.data({ ...keyJson(k, place), secret: k.secret, replaces: old.id });
  out.line();
  out.ok(`Created ${out.bold(k.name ?? "a key")} ${out.dim(`${k.scope} · ${k.id}`)}`);
  printSecret(s, k.secret);
  out.next([
    [
      `pingspan keys revoke ${old.id}${place.mode === "live" ? " --live" : ""}${
        s.flags.app === undefined
          ? ""
          : ` --app ${/^[\w.-]+$/.test(s.flags.app) ? s.flags.app : JSON.stringify(s.flags.app)}`
      }`,
      "once your servers use the new key",
    ],
  ]);
}

export async function revokeKey(s: Session, ref: string): Promise<void> {
  const { chat, place } = await s.connect();
  const out = s.out;
  const k = await findKey(chat, ref);
  out.line(
    `Revoking ${out.bold(k.name ?? k.id)} ${out.dim(`(${k.scope}, ${shown(k, place)})`)}. It stops working within seconds.`,
  );
  await s.confirmLive(place, "Type the key's last 4 characters to revoke this live key:", k.last4);
  const revoked = await chat.apiKeys.revoke(k.id);
  out.data(keyJson(revoked, place));
  out.ok(`Revoked ${out.bold(revoked.name ?? revoked.id)}`);
}
