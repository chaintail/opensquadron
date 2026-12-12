import { createPrivateKey, sign } from "node:crypto";
import type { ProviderStatus, Rpc } from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { createNotificationRuntime } from "../watcher/index.ts";
import { createApnsProvider } from "../notify-apns/index.ts";
import type { Transport } from "../notify-apns/transport.ts";
import { createDeviceRouter, NotificationStore } from "../notify/index.ts";
import type { SenderOptions } from "../notify/index.ts";
import type { MemberReader } from "./membership.ts";
import type { CoreServices } from "./app.ts";
import type { ServerConfig } from "./config.ts";

/** Offline tests replace the read adapter and provider transport, retaining the real outbox. */
export interface NotificationOptions { rpc?: Rpc; senders?: SenderOptions; apnsDriver?: Transport }

const tokenEndpoint = "https://oauth2.googleapis.com/token";
export function fcmAccessToken(account: NonNullable<ServerConfig["notifications"]["fcmServiceAccount"]>,
  fetcher: typeof fetch = fetch, now: () => number = Date.now): () => Promise<string> {
  const key = createPrivateKey(account.private_key);
  let cached: { value: string; refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;
  async function refresh() {
    const issuedAt = Math.floor(now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      iss: account.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: tokenEndpoint, iat: issuedAt, exp: issuedAt + 3600,
    })}`;
    const assertion = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
    try {
      const response = await fetcher(tokenEndpoint, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
        signal: AbortSignal.timeout(10_000), redirect: "error",
      });
      if (!response.ok) throw new Error("Token request failed");
      const token = await response.json() as { access_token?: unknown; expires_in?: unknown; token_type?: unknown };
      if (typeof token.access_token !== "string" || !token.access_token || /\s/.test(token.access_token)
        || token.token_type !== "Bearer" || typeof token.expires_in !== "number"
        || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 || token.expires_in > 3600) {
        throw new Error("Invalid token response");
      }
      // Start expiry at request issuance, so slow responses never extend the token's lifetime.
      cached = { value: token.access_token, refreshAt: issuedAt * 1000 + token.expires_in * 1000 - 60_000 };
      return cached.value;
    } catch { throw new Error("FCM access token is unavailable"); }
  }
  return () => {
    if (cached && now() < cached.refreshAt) return Promise.resolve(cached.value);
    return pending ??= refresh().finally(() => { pending = undefined; });
  };
}

export function configureNotifications(core: CoreServices, options: NotificationOptions = {},
  fetcher: typeof fetch = fetch, now: () => number = Date.now, readMember?: MemberReader) {
  const config = core.config.notifications;
  const senders: SenderOptions = options.senders ?? {
    fetcher,
    telegram: config.telegram,
    apns: config.apns ? createApnsProvider(config.apns, { driver: options.apnsDriver, now }) : undefined,
    fcm: config.fcmServiceAccount ? {
      projectId: config.fcmServiceAccount.project_id,
      accessToken: fcmAccessToken(config.fcmServiceAccount, fetcher, now),
    } : undefined,
  };
  const enabled = Boolean(senders.telegram?.pairing || senders.apns || senders.fcm || senders.webhook);
  let status: ProviderStatus = { id: "proposal-watcher", kind: "rpc", ok: true, reason: enabled ? "ready" : "disabled" };
  const runtime = enabled ? createNotificationRuntime(core, {
    rpc: options.rpc ?? new SolanaRpc(config.rpcUrls, { fetch: fetcher, timeoutMs: core.config.rpcTimeoutMs }),
    webOrigin: core.config.siwsOrigin, senders, now, readMember,
  }) : undefined;
  // Keep revocation available after disabling the last sender, without initializing a fresh outbox.
  const router = runtime?.router ?? (core.store.db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='notify_devices'",
  ).get() ? createDeviceRouter(core, new NotificationStore(core.store.db), { channels: [], now }) : undefined);
  let started = false;
  let closing: Promise<void> | undefined;
  return {
    runtime, router,
    health(): ProviderStatus { return { ...status }; },
    start() {
      if (!runtime || started || closing) return;
      started = true;
      status = { ...status, ok: true, reason: "running" };
      runtime.start(config.intervalMs, result => {
        if (closing) return;
        const ok = result !== null && result.errors.length === 0 && result.failed === 0;
        status = { ...status, ok, reason: ok ? "running" : result === null || result.errors.length ? "poll_failed" : "delivery_failed",
          ...(ok ? { lastLiveAt: now() } : {}) };
      });
    },
    close(): Promise<void> {
      return closing ??= (async () => {
        if (!runtime) return;
        status = { ...status, ok: false, reason: "stopping" };
        try { await runtime.close(); }
        finally { status = { ...status, ok: false, reason: "stopped" }; }
      })();
    },
  };
}
