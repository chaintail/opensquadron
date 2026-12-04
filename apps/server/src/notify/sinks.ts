import { createHmac } from "node:crypto";
import type { NotificationSink } from "@opensquadron/contracts";
import type { SinkFactory } from "./dispatch.ts";
import type { Device } from "./store.ts";

export interface SenderOptions {
  fetcher?: typeof fetch;
  telegram?: { botToken: string };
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

/** Credentials are supplied by the server environment; no signing key or transaction enters a sink. */
export function createSinkFactory(options: SenderOptions): SinkFactory {
  const fetcher = options.fetcher ?? fetch;
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetcher(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  return (device, payload): NotificationSink | undefined => {
    switch (device.channel) {
      case "telegram": {
        const config = options.telegram;
        if (!config) return undefined;
        return { channel: "telegram", async send(notification) {
          const response = await post(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
            chat_id: device.target, text: `${payload.title}\n${payload.body}\n${notification.link}`,
            link_preview_options: { is_disabled: true },
          });
          if (!response.ok) return { delivered: false };
          const result = await response.json() as { ok?: unknown };
          return { delivered: result.ok === true };
        } };
      }
      case "fcm": {
        const config = options.fcm;
        if (!config) return undefined;
        if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(config.projectId)) throw new Error("Invalid FCM project id");
        return { channel: "fcm", async send() {
          const token = await config.accessToken();
          if (!token || /[\r\n]/.test(token)) throw new Error("FCM access token is unavailable");
          const response = await post(`https://fcm.googleapis.com/v1/projects/${config.projectId}/messages:send`, {
            message: { token: device.target, data: payload,
              notification: { title: payload.title, body: payload.body } },
          }, { Authorization: `Bearer ${token}` });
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
      case "apns": return undefined; // SRV-10 supplies an APNs sink through the same factory contract.
    }
  };
}
