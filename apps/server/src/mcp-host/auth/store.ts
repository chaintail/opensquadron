import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Adapter, AdapterPayload, JWKS } from "oidc-provider";

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const secret = () => randomBytes(32).toString("base64url");

/** Uses core's private database; closing the host never closes core's connection. */
export class AuthStore {
  readonly db: DatabaseSync;
  readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db; this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth (
        model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
        expires_at INTEGER, uid TEXT, user_code TEXT, grant_id TEXT,
        PRIMARY KEY(model, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS mcp_oauth_uid ON mcp_oauth(model, uid);
      CREATE INDEX IF NOT EXISTS mcp_oauth_user_code ON mcp_oauth(model, user_code);
      CREATE INDEX IF NOT EXISTS mcp_oauth_grant ON mcp_oauth(grant_id);
      CREATE TABLE IF NOT EXISTS mcp_grants (
        id TEXT PRIMARY KEY, multisig TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_activity (
        grant_id TEXT PRIMARY KEY, paired_at INTEGER NOT NULL, last_call INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_login (
        uid TEXT PRIMARY KEY, csrf_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
        address TEXT, message TEXT, multisig TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_confirm (
        id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, principal TEXT NOT NULL,
        mode TEXT NOT NULL, multisig TEXT NOT NULL, request TEXT NOT NULL,
        request_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
        submit_with TEXT NOT NULL DEFAULT 'wallet' CHECK (submit_with IN ('wallet', 'agent'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS mcp_confirm_expiry ON mcp_confirm(expires_at);
      CREATE TABLE IF NOT EXISTS mcp_auth_settings (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `);
    // Old, unexpired cards have no recorded submission mode. Always send them
    // to the wallet for a fresh review and preserve their original expiry.
    if (!db.prepare("PRAGMA table_info(mcp_confirm)").all().some(c => c.name === "submit_with")) {
      db.exec("ALTER TABLE mcp_confirm ADD COLUMN submit_with TEXT NOT NULL DEFAULT 'wallet' CHECK (submit_with IN ('wallet', 'agent'))");
    }
  }

  adapter = (model: string): Adapter => {
    const find = (column: "id" | "uid" | "user_code", value: string): AdapterPayload | undefined => {
      const row = this.db.prepare(`SELECT payload FROM mcp_oauth WHERE model = ? AND ${column} = ?
        AND (expires_at IS NULL OR expires_at > ?)`).get(model, value, this.now());
      return row ? JSON.parse(row.payload as string) as AdapterPayload : undefined;
    };
    return {
      upsert: async (id, payload, expiresIn) => {
        this.db.prepare(`INSERT INTO mcp_oauth VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(model,id) DO UPDATE SET payload=excluded.payload, expires_at=excluded.expires_at,
          uid=excluded.uid, user_code=excluded.user_code, grant_id=excluded.grant_id`).run(
          model, id, JSON.stringify(payload), expiresIn === undefined ? null : this.now() + expiresIn * 1000,
          payload.uid ?? null, payload.userCode ?? null, payload.grantId ?? null,
        );
      },
      find: async id => find("id", id),
      findByUid: async uid => find("uid", uid),
      findByUserCode: async code => find("user_code", code),
      consume: async id => {
        // Atomic update preserves the provider's consumed marker across restarts.
        const row = this.db.prepare(`UPDATE mcp_oauth SET payload = json_set(payload, '$.consumed', ?)
          WHERE model = ? AND id = ? AND json_extract(payload, '$.consumed') IS NULL RETURNING id`)
          .get(Math.floor(this.now() / 1000), model, id);
        if (!row) throw new Error("OAuth credential already consumed.");
      },
      destroy: async id => { this.db.prepare("DELETE FROM mcp_oauth WHERE model = ? AND id = ?").run(model, id); },
      revokeByGrantId: async id => { this.revokeGrant(id); },
    };
  };

  revokeGrant(id: string): void {
    this.db.prepare("DELETE FROM mcp_oauth WHERE grant_id = ? OR (model = 'Grant' AND id = ?)").run(id, id);
    this.db.prepare("DELETE FROM mcp_grants WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM mcp_activity WHERE grant_id = ?").run(id);
  }

  jwks(): JWKS {
    const row = this.db.prepare("SELECT value FROM mcp_auth_settings WHERE id = 'jwks'").get();
    if (row) return JSON.parse(row.value as string) as JWKS;
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwks = { keys: [{ ...privateKey.export({ format: "jwk" }), use: "sig", alg: "ES256", kid: secret() }] } as JWKS;
    this.db.prepare("INSERT INTO mcp_auth_settings VALUES ('jwks', ?)").run(JSON.stringify(jwks));
    return jwks;
  }

  prune(): void {
    const now = this.now();
    this.db.prepare("DELETE FROM mcp_oauth WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM mcp_login WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM mcp_confirm WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM mcp_grants WHERE id NOT IN (SELECT id FROM mcp_oauth WHERE model = 'Grant')").run();
    this.db.prepare("DELETE FROM mcp_activity WHERE grant_id NOT IN (SELECT id FROM mcp_grants)").run();
    // Bound ungranted dynamic client registrations so POST /oauth/register cannot grow SQLite indefinitely.
    const clientCutoffSec = Math.floor((now - 7 * 24 * 3600 * 1000) / 1000);
    this.db.prepare(`DELETE FROM mcp_oauth WHERE model = 'Client'
      AND id NOT IN (SELECT json_extract(payload, '$.clientId') FROM mcp_oauth WHERE model = 'Grant')
      AND (
        CAST(json_extract(payload, '$.client_id_issued_at') AS INTEGER) <= ?
        OR id NOT IN (
          SELECT id FROM mcp_oauth WHERE model = 'Client'
            AND id NOT IN (SELECT json_extract(payload, '$.clientId') FROM mcp_oauth WHERE model = 'Grant')
          ORDER BY CAST(json_extract(payload, '$.client_id_issued_at') AS INTEGER) DESC
          LIMIT 500
        )
      )`).run(clientCutoffSec);
  }
}
