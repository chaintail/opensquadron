import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionResponse } from "@opensquadron/contracts";

export type SessionPrincipal = Pick<SessionResponse, "address" | "expiresAt">;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try { closeSync(openSync(path, "wx", 0o600)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const stat = lstatSync(path);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Database must be a private regular file (0600).");
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;");
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 1) throw new Error("Unsupported database schema version.");
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, address TEXT NOT NULL, expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
        CREATE TABLE IF NOT EXISTS siws_nonces (
          address TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
          PRIMARY KEY(address, nonce)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS nonces_expiry ON siws_nonces(expires_at);
        CREATE TABLE IF NOT EXISTS rate_limits (
          key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS rate_limits_expiry ON rate_limits(expires_at);
        PRAGMA user_version=1;
        COMMIT;
      `);
    } catch (error) { this.db.close(); throw error; }
  }

  issueSession(address: string, nonce: string, proofExpiresAt: number, expiresAt: number): SessionResponse | null {
    const token = randomBytes(32).toString("base64url");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.prepare("INSERT OR IGNORE INTO siws_nonces VALUES (?, ?, ?)").run(address, nonce, proofExpiresAt);
      if (insert.changes === 0) { this.db.exec("ROLLBACK"); return null; }
      this.db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(hashToken(token), address, expiresAt);
      this.db.exec("COMMIT");
      return { token, address, expiresAt };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  session(token: string, now: number): SessionPrincipal | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = this.db.prepare("SELECT address, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?").get(hashToken(token), now);
    return row ? { address: row.address as string, expiresAt: row.expires_at as number } : null;
  }

  hasNonce(address: string, nonce: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM siws_nonces WHERE address = ? AND nonce = ?").get(address, nonce);
    return row !== undefined;
  }

  rateLimitStatus(key: string, max: number, now: number): { allowed: boolean; resetAt: number } {
    const row = this.db.prepare("SELECT count, expires_at FROM rate_limits WHERE key = ?").get(key);
    if (!row || (row.expires_at as number) <= now) {
      return { allowed: true, resetAt: now };
    }
    return { allowed: (row.count as number) < max, resetAt: row.expires_at as number };
  }

  rateLimit(key: string, max: number, windowMs: number, now: number): { allowed: boolean; resetAt: number } {
    const row = this.db.prepare(`
      INSERT INTO rate_limits VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
        expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
      RETURNING count, expires_at
    `).get(key, now + windowMs, now, now)!;
    return { allowed: (row.count as number) <= max, resetAt: row.expires_at as number };
  }

  /**
   * Charges every bucket by its cost in one transaction, or charges none of them when any bucket
   * would go over its max. A denial leaves every counter as it was and names the earliest time the
   * denying bucket resets.
   */
  reserveRateLimits(
    buckets: readonly { key: string; max: number; cost: number }[],
    windowMs: number,
    now: number,
  ): { allowed: true } | { allowed: false; resetAt: number } {
    const merged = new Map<string, { max: number; cost: number }>();
    for (const { key, max, cost } of buckets) {
      if (!Number.isSafeInteger(cost) || cost < 0) throw new RangeError("rate limit cost");
      const seen = merged.get(key);
      merged.set(key, { max: seen ? Math.min(seen.max, max) : max, cost: (seen?.cost ?? 0) + cost });
    }
    const read = this.db.prepare("SELECT count, expires_at FROM rate_limits WHERE key = ?");
    const write = this.db.prepare(`
      INSERT INTO rate_limits VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN expires_at <= ? THEN excluded.count ELSE count + excluded.count END,
        expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [key, { max, cost }] of merged) {
        if (cost === 0) continue;
        const row = read.get(key);
        const live = row !== undefined && (row.expires_at as number) > now;
        const used = live ? (row.count as number) : 0;
        if (used + cost > max) {
          this.db.exec("ROLLBACK");
          return { allowed: false, resetAt: live ? (row.expires_at as number) : now + windowMs };
        }
      }
      for (const [key, { cost }] of merged) {
        if (cost > 0) write.run(key, cost, now + windowMs, now, now);
      }
      this.db.exec("COMMIT");
      return { allowed: true };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  prune(now: number): void {
    for (const table of ["sessions", "siws_nonces", "rate_limits"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).run(now);
    }
  }

  close(): void { this.db.close(); }
}
