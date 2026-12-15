import { createHash, createHmac } from "node:crypto";
import type { ApnsProvider } from "../notify-apns/index.ts";
import { telegramBinding, type TelegramConfig } from "./telegram.ts";
import type { SinkFactory } from "./dispatch.ts";
import type { Device } from "./store.ts";

export interface SenderOptions {
  fetcher?: typeof fetch;
  telegram?: TelegramConfig;
  apns?: ApnsProvider;
  webOrigin?: string;
  now?: () => number;
  fcm?: { projectId: string; accessToken: () => Promise<string> };
  /** Operator-approved origins prevent member-supplied webhook URLs reaching internal services. */
  webhook?: { origins: readonly string[]; secretFor: (device: Device) => string; now?: () => number };
}

export function webhookUrl(target: string, origins: readonly string[]): URL {
  const url = new URL(target);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !origins.includes(url.origin)) {
    throw new Error("Webhook origin is not approved");
  }
  return url;
}

export function fcmScope(projectId: string) {
  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId)) throw new Error("Invalid FCM project id");
  return createHash("sha256").update("fcm/" + projectId).digest("hex");
}

/** Credentials are supplied by the server environment; no signing key or transaction enters a sink. */
export function createSinkFactory(options: SenderOptions): SinkFactory {
  const fetcher = options.fetcher ?? fetch;
  const paired = telegramBinding(options.telegram);
  const firebase = options.fcm && fcmScope(options.fcm.projectId);
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetcher(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  return (device, payload, queuedAt) => {
    switch (device.channel) {
      case "telegram": {
        const config = options.telegram;
        const origin = options.webOrigin;
        if (!config || !paired || !origin || new URL(origin).origin !== origin || !origin.startsWith("https://")
          || device.binding?.scope !== paired.scope || !/^[1-9][0-9]{0,15}$/.test(device.target)
          || payload.multisig !== device.multisig || !device.events.includes(payload.type)) return undefined;
        const link = origin + "/s/" + payload.multisig + (payload.index === undefined ? "" : "/proposals/" + payload.index);
        return { channel: "telegram", async send(notification) {
          if (notification.link !== link || notification.type !== payload.type) return { delivered: false, action: "drop" };
          const started = (options.now ?? Date.now)();
          const response = await post(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
            chat_id: device.target, text: "OpenSquadron\nOpen the app to review an update.",
            protect_content: true, link_preview_options: { is_disabled: true },
            reply_markup: { inline_keyboard: [[{ text: "Review update", url: link }]] },
          });
          if (response.status === 403) return { delivered: false, action: "retire", invalidatedAt: started };
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            return { delivered: false, action: "drop" };
          }
          const result = await response.json().catch(() => null) as { ok?: unknown; parameters?: { retry_after?: number } } | null;
          if (response.status === 429) {
            const delay = result?.parameters?.retry_after;
            return { delivered: false, action: "retry", retryAfterMs: delay && Number.isSafeInteger(delay)
              && delay > 0 ? Math.min(delay, 3600) * 1000 : 60_000 };
          }
          return { delivered: response.ok && result?.ok === true };
        } };
      }
      case "fcm": {
        const config = options.fcm;
        if (!config || !firebase || device.binding?.scope !== firebase || device.multisig !== payload.multisig) return undefined;
        return { channel: "fcm", async send(_, current) {
          const token = await config.accessToken();
          if (!token || /[\r\n]/.test(token)) throw new Error("FCM access token is unavailable");
          // OAuth refresh can be slow. Check for a revoked or replaced registration once more.
          const started = (options.now ?? Date.now)();
          const remaining = Math.floor(((queuedAt ?? started) + 3_600_000 - started) / 1000);
          if ((current && !current()) || remaining < 1 || remaining > 3600) return { delivered: false, action: "drop" };
          const { type, multisig, index } = payload;
          const response = await post(`https://fcm.googleapis.com/v1/projects/${config.projectId}/messages:send`, {
            message: { token: device.target, data: { type, multisig, ...(index === undefined ? {} : { index }) },
              android: { ttl: remaining + "s" } },
          }, { Authorization: `Bearer ${token}` });
          if (response.status === 404) {
            const body = await response.json().catch(() => null) as { error?: { details?: { errorCode?: unknown }[] } } | null;
            const details = body?.error?.details;
            if (Array.isArray(details) && details.some(item => item?.errorCode === "UNREGISTERED")) {
              return { delivered: false, action: "retire", invalidatedAt: started };
            }
          }
          if (response.status === 429 || response.status === 503) {
            const delay = Number(response.headers.get("Retry-After"));
            return { delivered: false, action: "retry", retryAfterMs:
              Number.isSafeInteger(delay) ? Math.min(Math.max(delay, 60), 3600) * 1000 : 60_000 };
          }
          if (!response.ok) return { delivered: false };
          const result = await response.json() as { name?: unknown };
          return { delivered: typeof result.name === "string" && result.name.length > 0 };
        } };
      }
      case "webhook": {
        const config = options.webhook;
        if (!config) return undefined;
        const url = webhookUrl(device.target, config.origins);
        return { channel: "webhook", async send(notification) {
          const secret = config.secretFor(device);
          if (Buffer.byteLength(secret) < 32) throw new Error("Webhook signing secret must have at least 32 bytes");
          const timestamp = String(Math.floor((config.now ?? Date.now)() / 1000));
          const id = notification.dedupeKey;
          const signature = createHmac("sha256", secret).update(`${timestamp}.${id}.${JSON.stringify(payload)}`).digest("hex");
          const response = await post(url.href, payload, {
            "X-OpenSquadron-Timestamp": timestamp, "X-OpenSquadron-Id": id,
            "X-OpenSquadron-Signature": `sha256=${signature}`,
          });
          return { delivered: response.ok };
        } };
      }
      case "apns": {
        const provider = options.apns;
        const binding = device.binding;
        if (!provider || !binding || provider.scope !== binding.scope || queuedAt === undefined
          || payload.multisig !== device.multisig || !device.events.includes(payload.type)) return undefined;
        return { channel: "apns", send(notification) {
          return provider.send({ target: device.target, payload, dedupeKey: notification.dedupeKey, queuedAt, ...binding });
        } };
      }
    }
  };
}
