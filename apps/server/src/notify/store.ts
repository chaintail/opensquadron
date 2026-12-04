import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AddressSchema, DeviceRegistrationSchema, NotificationSchema, PushPayloadSchema } from "@opensquadron/contracts";
import type { Address, DeviceRegistration, Notification, ProposalStatus, PushPayload } from "@opensquadron/contracts";

export interface Device extends DeviceRegistration { id: string; owner: Address }
export interface Delivery { device: Device; notification: Notification; payload: PushPayload; attempts: number }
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
      CREATE TABLE IF NOT EXISTS watcher_proposals (
        multisig TEXT NOT NULL, proposal_index TEXT NOT NULL, status TEXT NOT NULL,
        status_at INTEGER NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY(multisig, proposal_index)
      ) STRICT;
    `);
  }

  register(owner: Address, input: DeviceRegistration): { id: string } {
    AddressSchema.parse(owner);
    const d = DeviceRegistrationSchema.parse(input);
    // A target cannot be taken over by another member, or get duplicate deliveries through two owners.
    const existing = this.db.prepare("SELECT id, owner FROM notify_devices WHERE multisig=? AND channel=? AND target=?")
      .get(d.multisig, d.channel, d.target);
    if (existing && existing.owner !== owner) throw new Error("TARGET_OWNED");
    const id = existing?.id as string | undefined ?? randomUUID();
    this.db.prepare(`INSERT INTO notify_devices VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET events=excluded.events`)
      .run(id, owner, d.multisig, d.channel, d.target, JSON.stringify([...new Set(d.events)]));
    // An unsubscribe also cancels retries already queued for those event types.
    this.db.prepare(`DELETE FROM notify_deliveries WHERE device_id=? AND delivered=0 AND event_key IN
      (SELECT key FROM notify_events WHERE json_extract(payload, '$.type') NOT IN (SELECT value FROM json_each(?)))`)
      .run(id, JSON.stringify(d.events));
    return { id };
  }

  device(id: string): Device | undefined {
    const row = this.db.prepare("SELECT * FROM notify_devices WHERE id=?").get(id);
    return row ? { id, owner: row.owner as string, ...DeviceRegistrationSchema.parse({
      multisig: row.multisig, channel: row.channel, target: row.target, events: JSON.parse(row.events as string),
    }) } : undefined;
  }
  remove(id: string, owner: Address): boolean {
    return this.db.prepare("DELETE FROM notify_devices WHERE id=? AND owner=?").run(id, owner).changes > 0;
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
    this.db.prepare(`INSERT INTO notify_deliveries(device_id, event_key, next_at)
      SELECT id, ?, ? FROM notify_devices WHERE multisig=? AND EXISTS (SELECT 1 FROM json_each(events) WHERE value=?)`)
      .run(notification.dedupeKey, now, payload.multisig, payload.type);
    return true;
  }

  pending(now: number, limit: number): Delivery[] {
    const rows = this.db.prepare(`SELECT d.device_id, d.attempts, e.notification, e.payload FROM notify_deliveries d
      JOIN notify_devices v ON v.id=d.device_id JOIN notify_events e ON e.key=d.event_key
      WHERE d.delivered=0 AND d.next_at<=? AND d.claimed_until<=?
      ORDER BY CASE v.channel WHEN 'telegram' THEN 0 WHEN 'fcm' THEN 1 WHEN 'apns' THEN 2 ELSE 3 END,
        d.next_at, d.event_key, d.device_id LIMIT ?`).all(now, now, limit);
    return rows.map(row => ({ device: this.device(row.device_id as string)!, attempts: row.attempts as number,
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
  finish(delivery: Delivery, claim: string, delivered: boolean, now: number): void {
    const delay = Math.min(3_600_000, 1000 * 2 ** Math.min(delivery.attempts, 12));
    this.db.prepare(`UPDATE notify_deliveries SET delivered=?, claim=NULL, claimed_until=0, next_at=?
      WHERE device_id=? AND event_key=? AND claim=?`)
      .run(delivered ? 1 : 0, now + delay, delivery.device.id, delivery.notification.dedupeKey, claim);
  }
}
