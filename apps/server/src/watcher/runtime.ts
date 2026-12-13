import type { Address, Rpc } from "@opensquadron/contracts";
import type { AuditNotifier, WatcherTriggerEvent } from "@opensquadron/agent";
import { createStoreNotificationPublisher } from "@opensquadron/agent/server";
import type { CoreServices } from "../core/index.ts";
import { Notifier, NotificationStore, createDeviceRouter, createSinkFactory, fcmScope, notificationMessage, telegramBinding } from "../notify/index.ts";
import type { MemberReader } from "../core/membership.ts";
import type { SenderOptions } from "../notify/index.ts";
import { squadsProposalSource } from "./source.ts";
import { ProposalWatcher } from "./watcher.ts";
import type { PollResult } from "./watcher.ts";

/** Composition point for the core/router owner. Construction starts no timers or network calls. */
export function createNotificationRuntime(core: CoreServices, options: {
  rpc: Rpc;
  webOrigin: string;
  senders: SenderOptions;
  readMember?: MemberReader;
  now?: () => number;
  onEvent?: (event: WatcherTriggerEvent) => void;
}) {
  const now = options.now ?? Date.now;
  const store = new NotificationStore(core.store.db);
  const notifier = new Notifier(store, createSinkFactory({ ...options.senders, webOrigin: options.webOrigin, now }), now,
    async device => {
      if (!options.readMember) throw new Error("Membership checks are unavailable.");
      return (await options.readMember(device.multisig, device.owner))?.key === device.owner;
    });
  const auditPublisher: AuditNotifier = createStoreNotificationPublisher(store, now);

  const listeners = new Set<(event: WatcherTriggerEvent) => void>();
  if (options.onEvent) listeners.add(options.onEvent);

  const emit = (event: WatcherTriggerEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        /* Listener errors must never interrupt the watcher loop. */
      }
    }
  };

  const watcher = new ProposalWatcher({
    store, notifier, source: squadsProposalSource(options.rpc), webOrigin: options.webOrigin, now, onEvent: emit,
  });

  const telegram = telegramBinding(options.senders.telegram);
  const channels = [
    ...(telegram ? ["telegram" as const] : []),
    ...(options.senders.apns ? ["apns" as const] : []),
    ...(options.senders.fcm ? ["fcm" as const] : []),
    ...(options.senders.webhook ? ["webhook" as const] : []),
  ];
  const router = createDeviceRouter(core, store, { channels, webhookOrigins: options.senders.webhook?.origins,
    fcmScope: options.senders.fcm && fcmScope(options.senders.fcm.projectId),
    telegram, apnsScope: options.senders.apns?.scope, now });
  let schedule: ReturnType<ProposalWatcher["start"]> | undefined;
  return {
    store,
    notifier,
    watcher,
    router,
    auditPublisher,
    /** Subscribes to watcher lifecycle and breach events without blocking the poll loop. */
    onEvent(listener: (event: WatcherTriggerEvent) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Emits a watcher trigger event (e.g. balance, position, or proposal change) to subscribed listeners. */
    emit,
    /** Agent, risk and intelligence producers supply their own stable event identity. */
    publish(input: Omit<Parameters<typeof notificationMessage>[0], "webOrigin">): boolean {
      const message = notificationMessage({ ...input, webOrigin: options.webOrigin });
      const enqueued = store.transaction(() => store.enqueue(message.notification, message.payload, now()));
      if (enqueued && input.type === "position.health") {
        emit({ kind: "watcher.position", multisig: input.multisig, detail: input.market ?? input.eventId });
      }
      return enqueued;
    },
    /** Returns whether any registered device for `multisig` subscribes to `audit.verdict`. */
    hasAuditSubscriber(multisig: Address): boolean {
      const row = store.db.prepare(
        "SELECT 1 FROM notify_devices WHERE multisig = ? AND EXISTS (SELECT 1 FROM json_each(events) WHERE value = 'audit.verdict') LIMIT 1",
      ).get(multisig);
      return row !== undefined;
    },
    /** Squadrons that have at least one device subscribed to `audit.verdict`. */
    auditSquadrons(): Address[] {
      return store.db.prepare(
        "SELECT DISTINCT multisig FROM notify_devices WHERE EXISTS (SELECT 1 FROM json_each(events) WHERE value = 'audit.verdict') ORDER BY multisig",
      ).all().map((row) => row.multisig as Address);
    },
    start(intervalMs?: number, onResult?: (result: PollResult | null) => void) {
      if (schedule) throw new Error("Notification runtime has already started");
      schedule = watcher.start(intervalMs, onResult);
    },
    async close() {
      await schedule?.close();
      // Also drain a manually requested poll/flush before the shared database is closed.
      await watcher.drain(); await notifier.drain();
      options.senders.apns?.close();
    },
  };
}
