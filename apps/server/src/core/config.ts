import { resolve } from "node:path";
import { z } from "zod";

const integer = (fallback: number, max: number) => z.coerce.number().int().min(1).max(max).default(fallback);
const httpUrl = z.url().refine((value) => {
  try { return ["https:", "http:"].includes(new URL(value).protocol); }
  catch { return false; }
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
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = environment.safeParse(env);
  if (!result.success) {
    // Values may contain provider credentials. Only name invalid settings.
    throw new Error(`Invalid server configuration: ${[...new Set(result.error.issues.map((i) => i.path.join(".")))].join(", ")}`);
  }
  const c = result.data;
  return Object.freeze({
    host: c.HOST, port: c.PORT,
    databasePath: c.DATABASE_PATH === ":memory:" ? c.DATABASE_PATH : resolve(c.DATABASE_PATH),
    siwsOrigin: new URL(c.SIWS_ORIGIN).origin, siwsChainId: c.SIWS_CHAIN_ID,
    sessionTtlMs: c.SESSION_TTL_MS, siwsMaxAgeMs: c.SIWS_MAX_AGE_MS,
    rpcUrl: c.RPC_URL, rpcTimeoutMs: c.RPC_TIMEOUT_MS,
    rateLimitWindowMs: c.RATE_LIMIT_WINDOW_MS, rateLimitMax: c.RATE_LIMIT_MAX,
    sessionRateLimitMax: c.SESSION_RATE_LIMIT_MAX,
  });
}

export type ServerConfig = ReturnType<typeof loadConfig>;
