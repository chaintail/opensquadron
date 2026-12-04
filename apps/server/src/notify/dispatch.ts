import type { NotificationSink, PushPayload } from "@opensquadron/contracts";
import { NotificationStore } from "./store.ts";
import type { Device } from "./store.ts";

export type SinkFactory = (device: Device, payload: PushPayload) => NotificationSink | undefined;

export class Notifier {
  private store: NotificationStore;
  private sinkFor: SinkFactory;
  private now: () => number;
  private running: Promise<{ delivered: number; failed: number }> | undefined;
  constructor(store: NotificationStore, sinkFor: SinkFactory, now: () => number = Date.now) {
    this.store = store; this.sinkFor = sinkFor; this.now = now;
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
      let ok = false;
      try {
        const sink = this.sinkFor(delivery.device, delivery.payload);
        ok = sink?.channel === delivery.device.channel && (await sink.send(delivery.notification)).delivered;
      } catch { /* Credentials and target URLs must not enter diagnostics. Retry only this delivery. */ }
      this.store.finish(delivery, claim, ok, this.now());
      if (ok) delivered++; else failed++;
    }
    return { delivered, failed };
  }
}
