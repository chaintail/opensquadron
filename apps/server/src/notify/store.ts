import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AddressSchema, DeviceRegistrationSchema, NotificationSchema, PushPayloadSchema } from "@opensquadron/contracts";
import type { Address, DeviceRegistration, Notification, ProposalStatus, PushPayload, PushType } from "@opensquadron/contracts";

export interface Binding { scope: string; registeredAt: number }
export interface Device extends DeviceRegistration { id: string; owner: Address; binding?: Binding }
export interface Delivery { device: Device; notification: Notification; payload: PushPayload; attempts: number; queuedAt?: number }
export interface Outcome { delivered: boolean; action?: "retry" | "drop" | "retire"; retryAfterMs?: number; invalidatedAt?: number }
export interface Observation { status: ProposalStatus; statusAt: number; slot: number }

/** Uses core's private database, without changing core's schema version or owning its connection. */
export class NotificationStore {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS notify_devices (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, multisig TEXT NOT NULL,
        channel TEXT NOT NULL, target TEXT NOT NULL, events TEXT NOT NULL,
        UNIQUE(multisig, channel, target)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS notify_events (
        key TEXT PRIMARY KEY, notification TEXT NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS notify_deliveries (
        device_id TEXT NOT NULL REFERENCES notify_devices(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL REFERENCES notify_events(key),
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
        claim TEXT, claimed_until INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(device_id, event_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS notify_pending ON notify_deliveries(delivered, next_at);
      CREATE TABLE IF NOT EXISTS notify_consent (
        device_id TEXT PRIMARY KEY REFERENCES notify_devices(id) ON DELETE CASCADE,
        scope TEXT NOT NULL, registered_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS notify_event_time (
        event_key TEXT PRIMARY KEY REFERENCES notify_events(key) ON DELETE CASCADE, queued_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS watcher_proposals (
        multisig TEXT NOT NULL, proposal_index TEXT NOT NULL, status TEXT NOT NULL,
        status_at INTEGER NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY(multisig, proposal_index)
      ) STRICT;
    `);
  }

  register(owner: Address, input: DeviceRegistration, binding?: Binding): { id: string } {
    AddressSchema.parse(owner);
    const d = DeviceRegistrationSchema.parse(input);
    // A target cannot be taken over by another member, or get duplicate deliveries through two owners.
    const existing = this.db.prepare("SELECT id, owner FROM notify_devices WHERE multisig=? AND channel=? AND target=?")
      .get(d.multisig, d.channel, d.target);
    if (existing && existing.owner !== owner) throw new Error("TARGET_OWNED");
    const id = existing?.id as string | undefined ?? randomUUID();
    if (binding && (!/^[0-9a-f]{64}$/.test(binding.scope) || !Number.isSafeInteger(binding.registeredAt)
      || binding.registeredAt < 0)) throw new Error("INVALID_SCOPE");
    if (!existing && Number(this.db.prepare("SELECT count(*) AS n FROM notify_devices WHERE owner=? AND multisig=?")
      .get(owner, d.multisig)?.n) >= 32) throw new Error("DEVICE_LIMIT");
    this.db.prepare(`INSERT INTO notify_devices VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET events=excluded.events`)
      .run(id, owner, d.multisig, d.channel, d.target, JSON.stringify([...new Set(d.events)]));
    if (binding) {
      const prior = this.db.prepare("SELECT scope FROM notify_consent WHERE device_id=?").get(id);
      if (prior?.scope !== binding.scope) {
        this.db.prepare("DELETE FROM notify_deliveries WHERE device_id=? AND delivered=0").run(id);
      }
      this.db.prepare("INSERT OR REPLACE INTO notify_consent(device_id, scope, registered_at) VALUES (?,?,?)")
        .run(id, binding.scope, binding.registeredAt);
    }
    // An unsubscribe also cancels retries already queued for those event types.
    this.db.prepare(`DELETE FROM notify_deliveries WHERE device_id=? AND delivered=0 AND event_key IN
      (SELECT key FROM notify_events WHERE json_extract(payload, '$.type') NOT IN (SELECT value FROM json_each(?)))`)
      .run(id, JSON.stringify(d.events));
    return { id };
  }

  device(id: string): Device | undefined {
    const row = this.db.prepare(`SELECT d.*,c.scope,c.registered_at FROM notify_devices d
      LEFT JOIN notify_consent c ON c.device_id=d.id WHERE d.id=?`).get(id);
    return row ? { id, owner: row.owner as string, ...DeviceRegistrationSchema.parse({
      multisig: row.multisig, channel: row.channel, target: row.target, events: JSON.parse(row.events as string),
    }), ...(typeof row.scope === "string" ? { binding: { scope: row.scope, registeredAt: Number(row.registered_at) } } : {}) } : undefined;
  }
  telegram(owner: Address, multisig: Address, scope?: string) {
    const rows = this.db.prepare(`SELECT d.events,c.scope FROM notify_devices d LEFT JOIN notify_consent c ON c.device_id=d.id
      WHERE d.owner=? AND d.multisig=? AND d.channel='telegram'`).all(owner, multisig);
    const row = scope && rows.find(r => r.scope === scope);
    const events: PushType[] = row ? JSON.parse(row.events as string) : [];
    return { wallet: owner, multisig, linked: events.length > 0, registered: rows.length > 0, events };
  }
  removeTelegram(owner: Address, multisig: Address) {
    this.db.prepare("DELETE FROM notify_devices WHERE owner=? AND multisig=? AND channel='telegram'").run(owner, multisig);
  }
  stopTelegram(target: string, scope: string, at: number) {
    this.db.prepare(`DELETE FROM notify_devices WHERE channel='telegram' AND target=? AND id IN
      (SELECT device_id FROM notify_consent WHERE scope=? AND registered_at<=?)`).run(target, scope, at);
  }
  remove(id: string, owner: Address): boolean {
    return this.db.prepare("DELETE FROM notify_devices WHERE id=? AND owner=?").run(id, owner).changes > 0;
  }
  removeByDigest(owner: Address, multisig: Address, channel: "apns" | "fcm", digest: string): void {
    const expected = Buffer.from(digest, "hex");
    // Registration limits bound this set. No additional persistent token index is necessary.
    const candidates = this.db.prepare("SELECT id, target FROM notify_devices WHERE owner=? AND multisig=? AND channel=?")
      .all(owner, multisig, channel);
    for (const row of candidates) {
      const actual = createHash("sha256").update(String(row.target), "utf8").digest();
      if (timingSafeEqual(actual, expected)) this.remove(String(row.id), owner);
    }
  }
  squadrons(): Address[] {
    return this.db.prepare("SELECT DISTINCT multisig FROM notify_devices WHERE json_array_length(events)>0 ORDER BY multisig")
      .all().map(r => r.multisig as string);
  }
  observation(multisig: Address, index: string): Observation | undefined {
    const row = this.db.prepare("SELECT status, status_at, slot FROM watcher_proposals WHERE multisig=? AND proposal_index=?").get(multisig, index);
    return row ? { status: row.status as ProposalStatus, statusAt: row.status_at as number, slot: row.slot as number } : undefined;
  }
  observe(multisig: Address, index: string, value: Observation): void {
    this.db.prepare(`INSERT INTO watcher_proposals VALUES (?, ?, ?, ?, ?) ON CONFLICT(multisig, proposal_index)
      DO UPDATE SET status=excluded.status, status_at=excluded.status_at, slot=excluded.slot`)
      .run(multisig, index, value.status, value.statusAt, value.slot);
  }
  transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = run(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /** Call inside the observation transaction so a crash cannot lose the transition's deliveries. */
  enqueue(notification: Notification, payload: PushPayload, now: number): boolean {
    NotificationSchema.parse(notification); PushPayloadSchema.parse(payload);
    if (notification.type !== payload.type || notification.title !== payload.title || notification.body !== payload.body) {
      throw new Error("Notification and payload differ");
    }
    const inserted = this.db.prepare("INSERT OR IGNORE INTO notify_events VALUES (?, ?, ?)")
      .run(notification.dedupeKey, JSON.stringify(notification), JSON.stringify(payload));
    if (!inserted.changes) return false;
    this.db.prepare("INSERT INTO notify_event_time VALUES (?,?)").run(notification.dedupeKey, now);
    this.db.prepare(`INSERT INTO notify_deliveries(device_id, event_key, next_at)
      SELECT id, ?, ? FROM notify_devices WHERE multisig=? AND EXISTS (SELECT 1 FROM json_each(events) WHERE value=?)`)
      .run(notification.dedupeKey, now, payload.multisig, payload.type);
    return true;
  }

  pending(now: number, limit: number): Delivery[] {
    const rows = this.db.prepare(`SELECT d.device_id, d.attempts, e.notification, e.payload, t.queued_at FROM notify_deliveries d
      JOIN notify_devices v ON v.id=d.device_id JOIN notify_events e ON e.key=d.event_key
      LEFT JOIN notify_event_time t ON t.event_key=e.key
      WHERE d.delivered=0 AND d.next_at<=? AND d.claimed_until<=?
      ORDER BY CASE v.channel WHEN 'telegram' THEN 0 WHEN 'fcm' THEN 1 WHEN 'apns' THEN 2 ELSE 3 END,
        d.next_at, d.event_key, d.device_id LIMIT ?`).all(now, now, limit);
    return rows.map(row => ({ device: this.device(row.device_id as string)!, attempts: row.attempts as number,
      queuedAt: typeof row.queued_at === "number" ? row.queued_at : undefined,
      notification: NotificationSchema.parse(JSON.parse(row.notification as string)),
      payload: PushPayloadSchema.parse(JSON.parse(row.payload as string)) }));
  }
  claim(delivery: Delivery, now: number): string | undefined {
    const claim = randomUUID();
    const result = this.db.prepare(`UPDATE notify_deliveries SET claim=?, claimed_until=?, attempts=attempts+1
      WHERE device_id=? AND event_key=? AND delivered=0 AND next_at<=? AND claimed_until<=?`)
      .run(claim, now + 60_000, delivery.device.id, delivery.notification.dedupeKey, now, now);
    return result.changes ? claim : undefined;
  }
  current(delivery: Delivery, claim: string, now: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM notify_deliveries
      WHERE device_id=? AND event_key=? AND claim=? AND claimed_until>? AND delivered=0`)
      .get(delivery.device.id, delivery.notification.dedupeKey, claim, now));
  }
  finish(delivery: Delivery, claim: string, outcome: Outcome, now: number): void {
    const { device, notification, queuedAt, attempts } = delivery;
    if (!this.current(delivery, claim, now)) return;
    const { delivered, action, invalidatedAt } = outcome;
    const floor = outcome.retryAfterMs ?? 0;
    const delay = Math.max(floor, Math.min(3_600_000, 1000 * 2 ** Math.min(attempts, 12)));
    if (!delivered && (action === "drop" || action === "retire" || (device.binding &&
      (attempts >= 7 || queuedAt === undefined || now + delay >= queuedAt + 3_600_000)))) {
      if (action === "retire" && device.binding && invalidatedAt !== undefined && invalidatedAt <= now) {
        this.db.prepare(`DELETE FROM notify_devices WHERE channel=? AND target=? AND id IN
          (SELECT device_id FROM notify_consent WHERE scope=? AND registered_at<=?)`)
          .run(device.channel, device.target, device.binding.scope, invalidatedAt);
      }
      this.db.prepare("DELETE FROM notify_deliveries WHERE device_id=? AND event_key=? AND claim=?")
        .run(device.id, notification.dedupeKey, claim);
      return;
    }
    this.db.prepare(`UPDATE notify_deliveries SET delivered=?, claim=NULL, claimed_until=0, next_at=?
      WHERE device_id=? AND event_key=? AND claim=?`)
      .run(delivered ? 1 : 0, now + delay, delivery.device.id, delivery.notification.dedupeKey, claim);
    if (delivered) {
      // Prune delivered rows older than 24h while keeping notify_events intact for deduplication.
      this.db.prepare(`DELETE FROM notify_deliveries WHERE delivered=1 AND event_key IN
        (SELECT event_key FROM notify_event_time WHERE queued_at<=?)`)
        .run(now - 86_400_000);
    }
  }
}
