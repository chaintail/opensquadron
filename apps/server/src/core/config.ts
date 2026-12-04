import { resolve } from "node:path";
import { createPrivateKey } from "node:crypto";
import { z } from "zod";

const integer = (fallback: number, max: number) => z.coerce.number().int().min(1).max(max).default(fallback);
const httpUrl = z.url().refine((value) => {
  try { return ["https:", "http:"].includes(new URL(value).protocol); }
  catch { return false; }
});
const optionalSetting = (schema: z.ZodType<string>) => z.preprocess(value => value === "" ? undefined : value, schema.optional());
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
const environment = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  // The operator supplies the worktree's allocated port; core never picks another on conflict.
  PORT: z.coerce.number().int().min(1).max(65535),
  DATABASE_PATH: z.string().min(1).default("state/opensquadron.sqlite"),
  SIWS_ORIGIN: httpUrl.refine((value) => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash && url.pathname === "/"
        && (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    } catch { return false; }
  }, "SIWS_ORIGIN must be an HTTPS origin (HTTP is allowed on loopback)"),
  SIWS_CHAIN_ID: z.enum(["mainnet", "devnet", "testnet", "localnet"]).default("mainnet"),
  SESSION_TTL_MS: integer(86_400_000, 604_800_000),
  SIWS_MAX_AGE_MS: integer(300_000, 600_000),
  RPC_URL: httpUrl.default("https://api.mainnet-beta.solana.com"),
  RPC_TIMEOUT_MS: integer(5_000, 60_000),
  RATE_LIMIT_WINDOW_MS: integer(60_000, 3_600_000),
  RATE_LIMIT_MAX: integer(120, 100_000),
  SESSION_RATE_LIMIT_MAX: integer(10, 1_000),
  TELEGRAM_BOT_TOKEN: optionalSetting(z.string().min(1).regex(/^\S+$/)),
  FCM_SERVICE_ACCOUNT_JSON: z.preprocess(value => value === "" ? undefined : value, serviceAccount.optional()),
  HELIUS_RPC_URL: optionalSetting(httpUrl),
  ORBITFLARE_RPC_URL: optionalSetting(httpUrl),
  WATCHER_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(15_000),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = environment.safeParse(env);
  if (!result.success) {
    // Values may contain provider credentials. Only name invalid settings.
    throw new Error(`Invalid server configuration: ${[...new Set(result.error.issues.map((i) => i.path.join(".")))].join(", ")}`);
  }
  const c = result.data;
  const watcherRpcUrls = [c.HELIUS_RPC_URL ?? c.RPC_URL, c.ORBITFLARE_RPC_URL].filter((url): url is string => Boolean(url));
  if ((c.TELEGRAM_BOT_TOKEN || c.FCM_SERVICE_ACCOUNT_JSON) && new URL(c.SIWS_ORIGIN).protocol !== "https:") {
    throw new Error("Invalid server configuration: SIWS_ORIGIN must use HTTPS for notification links");
  }
  if ((c.TELEGRAM_BOT_TOKEN || c.FCM_SERVICE_ACCOUNT_JSON)
    && new Set(watcherRpcUrls.map(url => new URL(url).hostname.toLowerCase().replace(/\.$/, ""))).size < 2) {
    throw new Error("Invalid server configuration: watcher requires two independent RPC hosts (HELIUS_RPC_URL/RPC_URL and ORBITFLARE_RPC_URL)");
  }
  return Object.freeze({
    host: c.HOST, port: c.PORT,
    databasePath: c.DATABASE_PATH === ":memory:" ? c.DATABASE_PATH : resolve(c.DATABASE_PATH),
    siwsOrigin: new URL(c.SIWS_ORIGIN).origin, siwsChainId: c.SIWS_CHAIN_ID,
    sessionTtlMs: c.SESSION_TTL_MS, siwsMaxAgeMs: c.SIWS_MAX_AGE_MS,
    rpcUrl: c.RPC_URL, rpcTimeoutMs: c.RPC_TIMEOUT_MS,
    rateLimitWindowMs: c.RATE_LIMIT_WINDOW_MS, rateLimitMax: c.RATE_LIMIT_MAX,
    sessionRateLimitMax: c.SESSION_RATE_LIMIT_MAX,
    notifications: Object.freeze({
      telegramBotToken: c.TELEGRAM_BOT_TOKEN,
      fcmServiceAccount: c.FCM_SERVICE_ACCOUNT_JSON,
      rpcUrls: watcherRpcUrls, intervalMs: c.WATCHER_POLL_INTERVAL_MS,
    }),
  });
}

export type ServerConfig = ReturnType<typeof loadConfig>;
