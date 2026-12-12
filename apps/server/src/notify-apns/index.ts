import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { PushPayloadSchema, type PushPayload } from "@opensquadron/contracts";
import { decodeBase58 } from "../core/base58.ts";
import { transport, type Environment, type Transport } from "./transport.ts";

export interface ApnsConfig {
  environment: Environment;
  topic: string;
  teamId: string;
  keyId: string;
  signingKey: KeyObject;
}
export interface ApnsDelivery {
  target: string;
  payload: PushPayload;
  dedupeKey: string;
  queuedAt: number;
  registeredAt: number;
  scope: string;
}
export type Result =
  | { delivered: true }
  | { delivered: false; action: "drop" }
  | { delivered: false; action: "retire"; invalidatedAt: number }
  | { delivered: false; action: "retry"; retryAfterMs: number };
export interface ApnsProvider {
  readonly scope: string;
  send(input: ApnsDelivery): Promise<Result>;
  close(): void;
}

const minute = 60_000;
export const lifetimeMs = 60 * minute;
const drop = { delivered: false, action: "drop" } as const;
const invalid = () => new Error("Invalid server configuration for Apple notifications");
const validId = (value: string) => /^[A-Z0-9]{10}$/.test(value);
function validate(c: ApnsConfig) {
  if (!["production", "sandbox"].includes(c.environment) || !validId(c.teamId) || !validId(c.keyId)
    || c.topic.length > 255 || !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(c.topic)
    || c.signingKey.type !== "private" || c.signingKey.asymmetricKeyType !== "ec"
    || c.signingKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw invalid();
}

/** All or none. Retain a native KeyObject, never the encoded key material. */
export function apnsConfig(env: NodeJS.ProcessEnv): ApnsConfig | undefined {
  const { APNS_ENVIRONMENT: environment, APNS_TEAM_ID: teamId, APNS_KEY_ID: keyId,
    APNS_TOPIC: topic, APNS_PRIVATE_KEY_BASE64: encoded } = env;
  if (![environment, teamId, keyId, topic, encoded].some(Boolean)) return undefined;
  try {
    if (!teamId || !keyId || !topic || !encoded || encoded.length > 8192
      || (environment !== "production" && environment !== "sandbox")) throw invalid();
    const decoded = Buffer.from(encoded, "base64");
    try {
      if (decoded.toString("base64") !== encoded) throw invalid();
      const signingKey = createPrivateKey({ key: decoded, format: "pem" });
      const result: ApnsConfig = { environment, topic, teamId, keyId, signingKey };
      validate(result);
      return Object.freeze(result);
    } finally { decoded.fill(0); }
  } catch { throw invalid(); }
}

export function validDeviceToken(value: string): boolean {
  // APNs tokens are opaque, variable-length bytes. This is a transport bound, not a fixed token size.
  return typeof value === "string" && value.length <= 1024 && /^(?:[a-f0-9]{2})+$/.test(value);
}

export function alertBody(input: PushPayload): string | undefined {
  const parsed = PushPayloadSchema.safeParse(input);
  if (!parsed.success || decodeBase58(parsed.data.multisig).length !== 32) return undefined;
  const { type, multisig, index } = parsed.data;
  return JSON.stringify({
    aps: { alert: { title: "OpenSquadron", body: "Open the app to review an update." } },
    osq: { type, multisig, ...(index === undefined ? {} : { index }) },
  });
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(config: ApnsConfig, issued: number) {
  const content = encode({ alg: "ES256", kid: config.keyId }) + "."
    + encode({ iss: config.teamId, iat: Math.floor(issued / 1000) });
  const signature = sign("sha256", Buffer.from(content), { key: config.signingKey, dsaEncoding: "ieee-p1363" });
  return content + "." + signature.toString("base64url");
}

export function createApnsProvider(config: ApnsConfig, options: { driver?: Transport; now?: () => number } = {}): ApnsProvider {
  validate(config);
  const settings = Object.freeze({ ...config });
  const now = options.now ?? Date.now;
  const scope = createHash("sha256").update(JSON.stringify(["apns", settings.environment, settings.topic, settings.teamId])).digest("hex");
  const driver = options.driver ?? transport(settings.environment);
  let cached: { issued: number; bearer: string } | undefined;
  let blockedUntil = 0;
  let closed = false;
  return {
    scope,
    close() { closed = true; cached = undefined; driver.close(); },
    async send(input: ApnsDelivery): Promise<Result> {
      const at = now();
      const expires = input.queuedAt + lifetimeMs;
      if (closed || input.scope !== scope || !validDeviceToken(input.target)
        || !/^[a-f0-9]{64}$/.test(input.dedupeKey) || !Number.isSafeInteger(at) || !Number.isSafeInteger(expires)
        || !Number.isSafeInteger(input.registeredAt) || input.registeredAt < 0 || input.registeredAt > at
        || input.queuedAt < 0 || input.queuedAt > at || expires <= at) return drop;
      const body = alertBody(input.payload);
      if (!body || Buffer.byteLength(body) > 4096) return drop;
      const retry = (delay: number): Result => now() + delay < expires
        ? { delivered: false, action: "retry", retryAfterMs: delay } : drop;
      try {
        if (at < blockedUntil) return retry(blockedUntil - at);
        if (cached && at < cached.issued) return retry(minute);
        if (!cached || at - cached.issued >= 45 * minute) cached = { issued: at, bearer: token(settings, at) };
        const used = cached;
        const response = await driver.send({
          bearer: used.bearer, body, target: input.target, topic: settings.topic,
          collapse: input.dedupeKey, expiration: Math.floor(expires / 1000),
        });
        const { status, reason, timestamp } = response;
        if (status === 200) return { delivered: true };
        if (status === 410) {
          // A late 410 must never retire a newer registration for the same token.
          if (timestamp === undefined || !Number.isSafeInteger(timestamp) || timestamp < input.registeredAt
            || timestamp > now()) return drop;
          return { delivered: false, action: "retire", invalidatedAt: timestamp };
        }
        if (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic")) {
          return { delivered: false, action: "retire", invalidatedAt: at };
        }
        if (status === 403 && reason === "ExpiredProviderToken") {
          if (cached === used) {
            cached = undefined;
            blockedUntil = Math.max(blockedUntil, used.issued + 20 * minute);
          }
          return retry(Math.max(minute, blockedUntil - now()));
        }
        const backoff = response.retryAfterMs ?? 0;
        if (status === 429 && reason === "TooManyProviderTokenUpdates") {
          blockedUntil = Math.max(blockedUntil, now() + Math.max(backoff, 20 * minute));
          return retry(blockedUntil - now());
        }
        if (status === 429) return retry(Math.max(backoff, minute));
        if (status >= 500 && status <= 599) return retry(Math.max(backoff, 15 * minute));
        return drop;
      } catch { return retry(30_000); }
    },
  };
}
