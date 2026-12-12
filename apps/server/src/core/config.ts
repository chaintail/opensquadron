import { createPrivateKey } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema } from "@opensquadron/contracts";
import type { Address } from "@opensquadron/contracts";
import { checkEndpointPair } from "@opensquadron/solana";
import { z } from "zod";
import { apnsConfig } from "../notify-apns/index.ts";
import { telegramBinding } from "../notify/telegram.ts";
import "./test-offline-guard.ts";

const emptyAsUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema);
const integer = (fallback: number, max: number) =>
  emptyAsUndefined(z.coerce.number().int().min(1).max(max).default(fallback));
const httpUrl = z.url().refine((value) => {
  try { return ["https:", "http:"].includes(new URL(value).protocol); }
  catch { return false; }
});
const originUrl = httpUrl.refine((value) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === "/"
      && (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch { return false; }
}, "Must be an HTTPS origin (HTTP is allowed on loopback)");
const optionalSetting = (schema: z.ZodType<string>) => emptyAsUndefined(schema.optional());

/** Normalises an IP literal (stripping `::ffff:` on IPv4-mapped IPv6); rejects wildcards, CIDRs and hostnames. */
export function normalizeIpLiteral(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const unwrapped = trimmed.toLowerCase().startsWith("::ffff:") && isIP(trimmed.slice(7)) === 4
    ? trimmed.slice(7)
    : trimmed;
  return isIP(unwrapped) !== 0 ? unwrapped : null;
}

const trustedProxyPeerSchema = z.string().transform((value, context) => {
  const normalized = normalizeIpLiteral(value);
  if (!normalized) {
    context.addIssue({ code: "custom", message: "TRUSTED_PROXY_PEER must be a single IP address literal" });
    return z.NEVER;
  }
  return normalized;
});
const serviceAccount = z.string().transform((value, context) => {
  try {
    const account = z.object({
      project_id: z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/),
      client_email: z.email(), private_key: z.string().min(1),
    }).parse(JSON.parse(value));
    const key = createPrivateKey(account.private_key);
    if (key.asymmetricKeyType !== "rsa") throw new Error("RSA required");
    return account;
  } catch {
    context.addIssue({ code: "custom", message: "Invalid service account" });
    return z.NEVER;
  }
});
type ServiceAccount = z.output<typeof serviceAccount>;

const cookieKeysSchema = z.string().transform((value, context) => {
  const keys = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (!keys.length || keys.some((key) => Buffer.byteLength(key) < 32)) {
    context.addIssue({ code: "custom", message: "Each MCP cookie key must be at least 32 bytes" });
    return z.NEVER;
  }
  return keys;
});

/** Validates a canonical 32-byte base58 Solana public key. */
export function isCanonicalPublicKey(value: string): value is Address {
  if (!AddressSchema.safeParse(value).success) return false;
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

/**
 * Validates an explicit list of operator-configured agent squadron addresses (base58 public keys, no duplicates).
 * Throws `Error("Invalid server configuration: AGENT_SQUADRONS")` without echoing values on any invalid entry.
 */
export function validateAgentSquadrons(addresses: readonly string[]): readonly Address[] {
  const seen = new Set<Address>();
  const out: Address[] = [];
  for (const raw of addresses) {
    if (typeof raw !== "string" || !isCanonicalPublicKey(raw) || seen.has(raw)) {
      throw new Error("Invalid server configuration: AGENT_SQUADRONS");
    }
    seen.add(raw);
    out.push(raw);
  }
  return Object.freeze(out);
}

/**
 * Parses comma-separated `AGENT_SQUADRONS` into a frozen list of unique canonical base58 public keys.
 * Empty or whitespace-only input yields an empty list (host serves no squadrons).
 */
export function parseAgentSquadrons(raw: string | undefined): readonly Address[] {
  if (raw === undefined) return Object.freeze([]);
  const trimmed = raw.trim();
  if (trimmed === "") return Object.freeze([]);
  const parts = trimmed.split(",").map((item) => item.trim());
  if (parts.some((item) => item.length === 0)) {
    throw new Error("Invalid server configuration: AGENT_SQUADRONS");
  }
  return validateAgentSquadrons(parts);
}

const agentSquadronsSchema = z.string().transform((value, context) => {
  try {
    return parseAgentSquadrons(value);
  } catch {
    context.addIssue({ code: "custom", message: "AGENT_SQUADRONS must be unique comma-separated base58 public keys" });
    return z.NEVER;
  }
});

const MAX_SERVICE_ACCOUNT_BYTES = 64 * 1024;
function loadServiceAccountFile(path: string): ServiceAccount {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SERVICE_ACCOUNT_BYTES) {
      throw new Error("Invalid file");
    }
    return serviceAccount.parse(readFileSync(path, "utf8"));
  } catch {
    // File paths or contents can hold credentials. Only name the setting.
    throw new Error("Invalid server configuration: FCM_SERVICE_ACCOUNT_FILE");
  }
}

function hasIndependentRpcPair(urls: readonly string[]): boolean {
  for (let i = 0; i < urls.length; i++) {
    for (let j = i + 1; j < urls.length; j++) {
      if (checkEndpointPair(urls[i]!, urls[j]!).ok) return true;
    }
  }
  return false;
}

const environment = z.object({
  HOST: emptyAsUndefined(z.string().min(1).default("127.0.0.1")),
  // The operator supplies the worktree's allocated port; core never picks another on conflict.
  PORT: z.coerce.number().int().min(1).max(65535),
  DATABASE_PATH: emptyAsUndefined(z.string().min(1).default("state/opensquadron.sqlite")),
  SIWS_ORIGIN: originUrl,
  SIWS_CHAIN_ID: emptyAsUndefined(z.enum(["mainnet", "devnet", "testnet", "localnet"]).default("mainnet")),
  SESSION_TTL_MS: integer(86_400_000, 604_800_000),
  SIWS_MAX_AGE_MS: integer(300_000, 600_000),
  RPC_URL: emptyAsUndefined(httpUrl.default("https://api.mainnet-beta.solana.com")),
  RPC_TIMEOUT_MS: integer(5_000, 60_000),
  RATE_LIMIT_WINDOW_MS: integer(60_000, 3_600_000),
  RATE_LIMIT_MAX: integer(120, 100_000),
  SESSION_RATE_LIMIT_MAX: integer(10, 1_000),
  TRUSTED_PROXY_PEER: emptyAsUndefined(trustedProxyPeerSchema.optional()),
  TELEGRAM_BOT_TOKEN: optionalSetting(z.string().min(1).regex(/^\S+$/)),
  TELEGRAM_BOT_USERNAME: optionalSetting(z.string().min(1)),
  TELEGRAM_WEBHOOK_SECRET: optionalSetting(z.string().min(1)),
  FCM_SERVICE_ACCOUNT_JSON: emptyAsUndefined(serviceAccount.optional()),
  FCM_SERVICE_ACCOUNT_FILE: optionalSetting(z.string().min(1)),
  HELIUS_RPC_URL: optionalSetting(httpUrl),
  ORBITFLARE_RPC_URL: optionalSetting(httpUrl),
  READ_RPC_SECONDARY: optionalSetting(httpUrl),
  WATCHER_POLL_INTERVAL_MS: emptyAsUndefined(z.coerce.number().int().min(1000).max(3_600_000).default(15_000)),
  MCP_ISSUER: optionalSetting(originUrl),
  MCP_COOKIE_KEYS: emptyAsUndefined(cookieKeysSchema.optional()),
  MCP_TRUST_PROXY: emptyAsUndefined(z.enum(["true", "false"]).default("false")).transform((value) => value === "true"),
  AGENT_SQUADRONS: emptyAsUndefined(agentSquadronsSchema.optional()),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = environment.safeParse(env);
  if (!result.success) {
    // Values may contain provider credentials. Only name invalid settings.
    throw new Error(`Invalid server configuration: ${[...new Set(result.error.issues.map((i) => i.path.join(".")))].join(", ")}`);
  }
  const c = result.data;
  if (c.FCM_SERVICE_ACCOUNT_JSON && c.FCM_SERVICE_ACCOUNT_FILE) {
    throw new Error("Invalid server configuration: specify either FCM_SERVICE_ACCOUNT_JSON or FCM_SERVICE_ACCOUNT_FILE, not both");
  }
  const fcmServiceAccount = c.FCM_SERVICE_ACCOUNT_JSON
    ?? (c.FCM_SERVICE_ACCOUNT_FILE ? loadServiceAccountFile(c.FCM_SERVICE_ACCOUNT_FILE) : undefined);
  const apns = apnsConfig(env);
  const telegram = c.TELEGRAM_BOT_USERNAME && c.TELEGRAM_WEBHOOK_SECRET && c.TELEGRAM_BOT_TOKEN
    ? Object.freeze({ botToken: c.TELEGRAM_BOT_TOKEN, pairing: Object.freeze({
      username: c.TELEGRAM_BOT_USERNAME, webhookSecret: c.TELEGRAM_WEBHOOK_SECRET,
    }) }) : undefined;
  if ((c.TELEGRAM_BOT_USERNAME || c.TELEGRAM_WEBHOOK_SECRET) && !telegramBinding(telegram)) {
    throw new Error("Invalid server configuration: Telegram pairing requires a token, username and webhook secret");
  }
  // Token-only legacy installations stay dormant. They cannot prove control of a private chat.
  const notificationsConfigured = Boolean(c.TELEGRAM_BOT_TOKEN || fcmServiceAccount || apns);

  const explicitRpcUrl = typeof env.RPC_URL === "string" && env.RPC_URL !== "" ? c.RPC_URL : undefined;
  const watcherRpcUrls = [...new Set([
    c.HELIUS_RPC_URL ?? c.RPC_URL,
    c.ORBITFLARE_RPC_URL,
    c.READ_RPC_SECONDARY,
    explicitRpcUrl,
  ].filter((url): url is string => Boolean(url)))];

  if (notificationsConfigured && new URL(c.SIWS_ORIGIN).protocol !== "https:") {
    throw new Error("Invalid server configuration: SIWS_ORIGIN must use HTTPS for notification links");
  }
  if (notificationsConfigured && !hasIndependentRpcPair(watcherRpcUrls)) {
    throw new Error("Invalid server configuration: watcher requires two independent RPC hosts (configure two endpoints from distinct providers such as HELIUS_RPC_URL/RPC_URL and ORBITFLARE_RPC_URL or READ_RPC_SECONDARY)");
  }
  const siwsOrigin = new URL(c.SIWS_ORIGIN).origin;
  const mcpIssuer = c.MCP_ISSUER ? new URL(c.MCP_ISSUER).origin : siwsOrigin;
  return Object.freeze({
    host: c.HOST, port: c.PORT,
    databasePath: c.DATABASE_PATH === ":memory:" ? c.DATABASE_PATH : resolve(c.DATABASE_PATH),
    siwsOrigin, siwsChainId: c.SIWS_CHAIN_ID,
    sessionTtlMs: c.SESSION_TTL_MS, siwsMaxAgeMs: c.SIWS_MAX_AGE_MS,
    rpcUrl: c.RPC_URL, rpcTimeoutMs: c.RPC_TIMEOUT_MS,
    rateLimitWindowMs: c.RATE_LIMIT_WINDOW_MS, rateLimitMax: c.RATE_LIMIT_MAX,
    sessionRateLimitMax: c.SESSION_RATE_LIMIT_MAX,
    trustedProxyPeer: c.TRUSTED_PROXY_PEER,
    notifications: Object.freeze({
      telegramBotToken: c.TELEGRAM_BOT_TOKEN,
      telegram, apns,
      fcmServiceAccount,
      rpcUrls: watcherRpcUrls, intervalMs: c.WATCHER_POLL_INTERVAL_MS,
    }),
    mcp: Object.freeze({
      issuer: mcpIssuer,
      cookieKeys: c.MCP_COOKIE_KEYS ? Object.freeze([...c.MCP_COOKIE_KEYS]) : undefined,
      trustProxy: c.MCP_TRUST_PROXY,
    }),
    agentSquadrons: c.AGENT_SQUADRONS ?? Object.freeze([] as Address[]),
  });
}

export type ServerConfig = ReturnType<typeof loadConfig>;
