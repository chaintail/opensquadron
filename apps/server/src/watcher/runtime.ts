import type { Rpc } from "@opensquadron/contracts";
import type { CoreServices } from "../core/index.ts";
import { Notifier, NotificationStore, createDeviceRouter, createSinkFactory, notificationMessage } from "../notify/index.ts";
import type { SenderOptions } from "../notify/index.ts";
import { squadsProposalSource } from "./source.ts";
import { ProposalWatcher } from "./watcher.ts";
import type { PollResult } from "./watcher.ts";

/** Composition point for the core/router owner. Construction starts no timers or network calls. */
export function createNotificationRuntime(core: CoreServices, options: {
  rpc: Rpc; webOrigin: string; senders: SenderOptions; now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const store = new NotificationStore(core.store.db);
  const notifier = new Notifier(store, createSinkFactory(options.senders), now);
  const watcher = new ProposalWatcher({ store, notifier, source: squadsProposalSource(options.rpc), webOrigin: options.webOrigin, now });
  const channels = [
    ...(options.senders.telegram ? ["telegram" as const] : []),
    ...(options.senders.fcm ? ["fcm" as const] : []),
    ...(options.senders.webhook ? ["webhook" as const] : []),
  ];
  const router = createDeviceRouter(core, store, { channels, webhookOrigins: options.senders.webhook?.origins });
  let schedule: ReturnType<ProposalWatcher["start"]> | undefined;
  return { store, notifier, watcher, router,
    /** Agent, risk and intelligence producers supply their own stable event identity. */
    publish(input: Omit<Parameters<typeof notificationMessage>[0], "webOrigin">): boolean {
      const message = notificationMessage({ ...input, webOrigin: options.webOrigin });
      return store.transaction(() => store.enqueue(message.notification, message.payload, now()));
    },
    start(intervalMs?: number, onResult?: (result: PollResult | null) => void) {
      if (schedule) throw new Error("Notification runtime has already started");
      schedule = watcher.start(intervalMs, onResult);
    },
    async close() {
      await schedule?.close();
      // Also drain a manually requested poll/flush before the shared database is closed.
      await watcher.drain(); await notifier.drain();
    },
  };
}
