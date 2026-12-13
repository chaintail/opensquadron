import type { Notification, NotificationSink, PushPayload } from "@opensquadron/contracts";
import { NotificationStore } from "./store.ts";
import type { Device, Outcome } from "./store.ts";

interface DeliverySink extends NotificationSink {
  send(notification: Notification, current?: () => boolean): Promise<Outcome>;
}
export type SinkFactory = (device: Device, payload: PushPayload, queuedAt?: number) => DeliverySink | undefined;
type Authorize = (device: Device) => Promise<boolean>;

export class Notifier {
  private store: NotificationStore;
  private sinkFor: SinkFactory;
  private now: () => number;
  private authorize?: Authorize;
  private running: Promise<{ delivered: number; failed: number }> | undefined;
  constructor(store: NotificationStore, sinkFor: SinkFactory, now: () => number = Date.now, authorize?: Authorize) {
    this.store = store; this.sinkFor = sinkFor; this.now = now; this.authorize = authorize;
  }
  /** A database claim also prevents two notifier instances from sending the same row together. */
  flush(limit = 100): Promise<{ delivered: number; failed: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid delivery batch size");
    if (this.running) return this.running;
    this.running = this.deliver(limit).finally(() => { this.running = undefined; });
    return this.running;
  }
  async drain(): Promise<void> { await this.running; }
  private async deliver(limit: number) {
    let delivered = 0; let failed = 0;
    for (const delivery of this.store.pending(this.now(), limit)) {
      const claim = this.store.claim(delivery, this.now());
      if (!claim) continue;
      let outcome: Outcome = { delivered: false };
      try {
        const { device, queuedAt } = delivery;
        const sink = this.sinkFor(device, delivery.payload, queuedAt);
        if (sink?.channel !== device.channel || (device.binding &&
            (queuedAt === undefined || queuedAt > this.now() || this.now() - queuedAt >= 3_600_000))) {
          outcome = { delivered: false, action: "drop" };
        } else {
          if (device.binding && !this.authorize) throw new Error("Membership checks are unavailable.");
          const allowed = !device.binding || await this.authorize!(device);
          if (!this.store.current(delivery, claim, this.now())) continue;
          if (!allowed) {
            this.store.remove(device.id, device.owner);
            continue;
          }
          outcome = await sink.send(delivery.notification, () => this.store.current(delivery, claim, this.now()));
        }
      } catch { /* Credentials and target URLs must not enter diagnostics. Retry only this delivery. */ }
      this.store.transaction(() => this.store.finish(delivery, claim, outcome, this.now()));
      if (outcome.delivered) delivered++; else failed++;
    }
    return { delivered, failed };
  }
}
