import { Router } from "express";
import { PublicKey } from "@solana/web3.js";
import { DeviceRegistrationSchema } from "@opensquadron/contracts";
import type { NotificationChannel } from "@opensquadron/contracts";
import { HttpError, sessionFrom } from "../core/index.ts";
import type { CoreServices } from "../core/index.ts";
import { NotificationStore } from "./store.ts";
import { webhookUrl } from "./sinks.ts";

export interface DeviceRouterOptions { channels: readonly NotificationChannel[]; webhookOrigins?: readonly string[] }

/** A route module can re-export createRouter(core) after its sender options have been configured. */
export function createDeviceRouter(core: CoreServices, store: NotificationStore, options: DeviceRouterOptions): Router {
  const router = Router();
  router.post("/devices", core.auth.requireMember(req => req.body?.multisig), (req, res) => {
    const parsed = DeviceRegistrationSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_DEVICE", "Choose a notification channel and destination.");
    const device = parsed.data;
    try { new PublicKey(device.multisig); } catch { throw new HttpError(400, "INVALID_MULTISIG", "A squadron address is required."); }
    if (!options.channels.includes(device.channel)) throw new HttpError(400, "CHANNEL_UNAVAILABLE", "This notification channel is unavailable.");
    if (device.target.length > 4096 || device.target.trim() !== device.target || /[\x00-\x1f\x7f]/.test(device.target)) throw new HttpError(400, "INVALID_TARGET", "The notification destination is invalid.");
    if (device.channel === "telegram" && !/^(?:-?[1-9][0-9]*|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(device.target)) {
      throw new HttpError(400, "INVALID_TARGET", "Enter a Telegram chat id.");
    }
    if (device.channel === "webhook") {
      try { webhookUrl(device.target, options.webhookOrigins ?? []); }
      catch { throw new HttpError(400, "INVALID_TARGET", "Choose an approved HTTPS webhook destination."); }
    }
    let result;
    try { result = store.register(sessionFrom(res).address, device); }
    catch (error) {
      if (error instanceof Error && error.message === "TARGET_OWNED") throw new HttpError(409, "TARGET_OWNED", "This destination is already registered by another wallet.");
      throw error;
    }
    res.status(201).json(result);
  });
  router.delete("/devices/:id", core.auth.requireSession, (req, res, next) => {
    const id = String(req.params.id);
    const device = store.device(id);
    if (!device || device.owner !== sessionFrom(res).address) throw new HttpError(404, "NOT_FOUND", "This registration is unavailable.");
    // Authorize against the stored resource, never a caller-supplied squadron address.
    core.auth.requireMember(() => device.multisig)(req, res, next);
  }, (req, res) => {
    store.remove(String(req.params.id), sessionFrom(res).address);
    res.status(204).end();
  });
  return router;
}
