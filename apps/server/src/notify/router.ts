import { Router } from "express";
import { PublicKey } from "@solana/web3.js";
import { DeviceRegistrationSchema } from "@opensquadron/contracts";
import type { NotificationChannel } from "@opensquadron/contracts";
import { HttpError, sessionFrom } from "../core/index.ts";
import type { CoreServices } from "../core/index.ts";
import { NotificationStore } from "./store.ts";
import { webhookUrl } from "./sinks.ts";
import { validDeviceToken } from "../notify-apns/index.ts";
import { managementError, telegramRouter } from "./telegramRouter.ts";
import type { TelegramBinding } from "./telegram.ts";

export interface DeviceRouterOptions {
  channels: readonly NotificationChannel[];
  webhookOrigins?: readonly string[];
  telegram?: TelegramBinding;
  apnsScope?: string;
  now?: () => number;
}

/** A route module can re-export createRouter(core) after its sender options have been configured. */
export function createDeviceRouter(core: CoreServices, store: NotificationStore, options: DeviceRouterOptions): Router {
  const router = Router();
  const now = options.now ?? Date.now;
  router.use("/notify/telegram", telegramRouter(core, store,
    options.channels.includes("telegram") ? options.telegram : undefined, now));
  router.post("/devices", core.auth.requireMember(req => req.body?.multisig), (req, res) => {
    const parsed = DeviceRegistrationSchema.strict().safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_DEVICE", "Choose a notification channel and destination.");
    const device = parsed.data;
    if (device.events.length > 8 || new Set(device.events).size !== device.events.length) {
      throw new HttpError(400, "INVALID_DEVICE", "Choose each notification type once.");
    }
    try { new PublicKey(device.multisig); } catch { throw new HttpError(400, "INVALID_MULTISIG", "A squadron address is required."); }
    if (!options.channels.includes(device.channel)) throw new HttpError(400, "CHANNEL_UNAVAILABLE", "This notification channel is unavailable.");
    if (device.target.length > 4096 || device.target.trim() !== device.target || /[\x00-\x1f\x7f]/.test(device.target)) throw new HttpError(400, "INVALID_TARGET", "The notification destination is invalid.");
    if (device.channel === "telegram") {
      throw new HttpError(400, "PAIRING_REQUIRED", "Link your private chat from Notifications.");
    }
    if (device.channel === "apns" && (!options.apnsScope || !validDeviceToken(device.target))) {
      throw new HttpError(400, "INVALID_TARGET", "The Apple device token is invalid.");
    }
    if (device.channel === "webhook") {
      try { webhookUrl(device.target, options.webhookOrigins ?? []); }
      catch { throw new HttpError(400, "INVALID_TARGET", "Choose an approved HTTPS webhook destination."); }
    }
    let result;
    const binding = device.channel === "apns" ? { scope: options.apnsScope!, registeredAt: now() } : undefined;
    try { result = store.transaction(() => store.register(sessionFrom(res).address, device, binding)); }
    catch (error) { managementError(error); }
    res.status(201).json(result);
  });
  router.delete("/devices/:id", core.auth.requireSession, (req, res, next) => {
    const id = String(req.params.id);
    const device = store.device(id);
    if (!device || device.owner !== sessionFrom(res).address) throw new HttpError(404, "NOT_FOUND", "This registration is unavailable.");
    if (device.channel === "apns" || device.channel === "telegram") { next(); return; }
    // Authorize against the stored resource, never a caller-supplied squadron address.
    core.auth.requireMember(() => device.multisig)(req, res, next);
  }, (req, res) => {
    store.remove(String(req.params.id), sessionFrom(res).address);
    res.status(204).end();
  });
  return router;
}
