/**
 * Gate-driven CoinMarketCap token security and holder-concentration reader.
 * Calls only endpoints proved by proof/gates/m1.json:
 *   GET  /v1/dex/security/detail
 *   POST /v1/dex/holders/list
 *   GET  /v1/dex/holders/count
 *
 * Read path only. Never reads environment variables or logs credentials.
 */
import type { Address, CallLogEntry, Exact, Reading, UnixMs } from "@opensquadron/contracts";
import { cmpDec, parseDec, renderExact, sumDec } from "./decimal.ts";
import {
  CMC_HOLDERS_COUNT_PATH,
  CMC_HOLDERS_LIST_PATH,
  CMC_SECURITY_DETAIL_PATH,
  parseCmcTokenGate,
} from "./gates.ts";
import type { CmcTokenGate } from "./gates.ts";

const HOST = "https://pro-api.coinmarketcap.com";
const SOLANA_PLATFORM_ID = "16";
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 8_000_000;

export type TriState = "yes" | "no" | "unknown";

export type ProviderOutcome<T> =
  | { status: "ok"; reading: Reading<T> }
  | { status: "noData"; reason: string; reading?: Reading<string>; endpoint?: string }
  | { status: "unavailable"; reason: string; endpoint?: string; httpStatus?: number }
  | { status: "disabled"; reason: string; endpoint?: string };

export interface CmcSecurityItem {
  code: string;
  riskCode?: string;
  riskyLevel: string;
  isHit: boolean;
  description?: string;
  groupId?: string;
}

export interface CmcSolanaDisplay {
  mintable: TriState;
  freezable: TriState;
  rugPull: TriState;
  fakeToken: TriState;
}

export interface CmcTokenSecurity {
  mint: Address;
  securityLevel: string | null;
  categoryLevel: string | null;
  buyTaxPct?: Exact;
  sellTaxPct?: Exact;
  tags: string[];
  solanaDisplay: CmcSolanaDisplay;
  items: CmcSecurityItem[];
  hits: CmcSecurityItem[];
}

export interface CmcHolder {
  walletAddress: Address;
  percent: Exact;
  balance?: Exact;
  publicName?: string;
}

export interface CmcHoldersSummary {
  mint: Address;
  top10Pct: Exact;
  top1Pct: Exact;
  returnedCount: number;
  topHolders: CmcHolder[];
}

export interface CmcTokenClientOptions {
  /** Parsed proof/gates/m1.json. Absent or null enables no endpoints. */
  gate: unknown;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  now?: () => UnixMs;
  sleep?: (ms: number) => Promise<void>;
  maxAgeMs?: number;
  cacheTtlMs?: number;
  rateLimitPerMinute?: number;
  minIntervalMs?: number;
  timeoutMs?: number;
  onCall?: (entry: CallLogEntry) => void;
}

export interface CmcTokenClient {
  readonly gate: CmcTokenGate;
  securityDetail(mint: Address): Promise<ProviderOutcome<CmcTokenSecurity>>;
  holdersList(mint: Address): Promise<ProviderOutcome<CmcHoldersSummary>>;
  holdersCount(mint: Address): Promise<ProviderOutcome<number>>;
}

// ---- exact wire parsing (no floats for money, taxes or percentages) ----

/** Quote every JSON number lexeme before parsing so decimal precision survives intact. */
export function parseWireJson(raw: string): unknown {
  return JSON.parse(
    raw.replace(
      /"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
      (token: string, offset: number) => {
        if (token.startsWith('"')) return token;
        if (raw.slice(offset + token.length).trimStart().startsWith(":")) {
          throw new SyntaxError("Invalid JSON key");
        }
        return JSON.stringify(token);
      },
    ),
  ) as unknown;
}

function asObject(value: unknown, what = "object"): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid CMC ${what}`);
  }
  return value as Record<string, unknown>;
}

function asText(value: unknown, what = "string"): string {
  if (typeof value !== "string" || !value) throw new Error(`Invalid CMC ${what}`);
  return value;
}

function optionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("Invalid CMC string");
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertMint(value: unknown): Address {
  const s = asText(value, "mint");
  if (!MINT_RE.test(s)) throw new Error("Invalid Solana mint");
  return s;
}

function expandUnsignedDecimal(value: unknown, what = "decimal"): Exact {
  const raw = asText(value, what).trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match || raw.length > 4096) throw new Error(`Invalid CMC ${what}`);
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) {
    throw new Error(`Invalid CMC ${what} exponent`);
  }
  const whole = match[1]!;
  const digits = whole + (match[2] ?? "");
  const point = whole.length + exponent;
  const expanded = point <= 0
    ? "0." + "0".repeat(-point) + digits
    : point >= digits.length
      ? digits + "0".repeat(point - digits.length)
      : digits.slice(0, point) + "." + digits.slice(point);
  return renderExact(parseDec(expanded.replace(/^0+(?=\d)/, ""), what));
}

function parseIsoTimestamp(value: unknown): UnixMs {
  const raw = asText(value, "timestamp");
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(raw)) {
    throw new Error("Invalid CMC timestamp");
  }
  const parsed = Date.parse(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid CMC timestamp");
  return parsed;
}

function parseTriState(value: unknown): TriState {
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value !== "string") return "unknown";
  const normalized = value.trim().toLowerCase();
  if (normalized === "yes" || normalized === "true") return "yes";
  if (normalized === "no" || normalized === "false") return "no";
  return "unknown";
}

function isAged(sourceAt: UnixMs | undefined, observedAt: UnixMs, maxAgeMs: number): boolean {
  return sourceAt === undefined || sourceAt > observedAt || observedAt - sourceAt > maxAgeMs;
}

function parseEnvelope(raw: string): { data: unknown; sourceAt: UnixMs } {
  if (raw.length > MAX_BODY_BYTES) throw new Error("CMC response too large");
  const body = asObject(parseWireJson(raw), "envelope");
  const status = asObject(body.status, "status");
  if (status.error_code !== "0") throw new Error("CMC API error");
  return { data: body.data, sourceAt: parseIsoTimestamp(status.timestamp) };
}

function isSolanaRecord(row: Record<string, unknown>): boolean {
  const pid = row.platformId;
  const pname = row.platformName;
  if (pid === SOLANA_PLATFORM_ID) return true;
  if (typeof pname === "string" && pname.trim().toLowerCase() === "solana") return true;
  return false;
}

/** Pure wire parser for `GET /v1/dex/security/detail`. */
export function parseCmcSecurityDetail(
  rawJson: string,
  expectedMint: Address,
  observedAt: UnixMs,
  endpoint: string,
  maxAgeMs = 120_000,
): ProviderOutcome<CmcTokenSecurity> {
  const target = assertMint(expectedMint);
  const { data, sourceAt } = parseEnvelope(rawJson);
  const stale = isAged(sourceAt, observedAt, maxAgeMs);
  const rows = Array.isArray(data) ? data : [];
  const match = rows
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object" && !Array.isArray(entry))
    .find((row) => row.tokenContractAddress === target && isSolanaRecord(row));

  if (!match) {
    return {
      status: "noData",
      reason: "tokenNotIndexed",
      endpoint,
      reading: { value: "no security detail for token", source: "cmc", endpoint, observedAt, sourceAt, stale },
    };
  }

  const securityLevel = optionalText(match.securityLevel)?.toLowerCase() ?? null;
  const categoryLevel = optionalText(match.categoryLevel)?.toLowerCase() ?? null;
  const extra = match.extra != null && typeof match.extra === "object" && !Array.isArray(match.extra)
    ? (match.extra as Record<string, unknown>)
    : undefined;
  const buyTaxPct = extra?.buyTax != null && extra.buyTax !== "" ? expandUnsignedDecimal(extra.buyTax, "buyTax") : undefined;
  const sellTaxPct = extra?.sellTax != null && extra.sellTax !== "" ? expandUnsignedDecimal(extra.sellTax, "sellTax") : undefined;

  const tags = Array.isArray(match.tags)
    ? match.tags.filter((t): t is string => typeof t === "string" && t.length > 0)
    : [];

  const displayRaw = match.solanaDisplay != null && typeof match.solanaDisplay === "object" && !Array.isArray(match.solanaDisplay)
    ? (match.solanaDisplay as Record<string, unknown>)
    : {};
  const solanaDisplay: CmcSolanaDisplay = {
    mintable: parseTriState(displayRaw.mintableStatus),
    freezable: parseTriState(displayRaw.freezableStatus),
    rugPull: parseTriState(displayRaw.rugPullStatus),
    fakeToken: parseTriState(displayRaw.fakeTokenStatus),
  };

  const items: CmcSecurityItem[] = [];
  if (Array.isArray(match.securityItems)) {
    for (const rawItem of match.securityItems) {
      const item = asObject(rawItem, "securityItem");
      if (typeof item.isHit !== "boolean") throw new Error("Invalid CMC securityItem isHit");
      const code = asText(item.code, "securityItem code");
      const riskCode = optionalText(item.riskCode)?.toLowerCase() ?? undefined;
      const riskyLevel = optionalText(item.riskyLevel)?.toLowerCase() ?? "unknown";
      const description = optionalText(item.des) ?? undefined;
      const groupId = optionalText(item.groupId) ?? undefined;
      items.push({
        code,
        riskyLevel,
        isHit: item.isHit,
        ...(riskCode === undefined ? {} : { riskCode }),
        ...(description === undefined ? {} : { description }),
        ...(groupId === undefined ? {} : { groupId }),
      });
    }
  }

  const value: CmcTokenSecurity = {
    mint: target,
    securityLevel,
    categoryLevel,
    tags,
    solanaDisplay,
    items,
    hits: items.filter((i) => i.isHit),
    ...(buyTaxPct === undefined ? {} : { buyTaxPct }),
    ...(sellTaxPct === undefined ? {} : { sellTaxPct }),
  };
  return {
    status: "ok",
    reading: { value, source: "cmc", endpoint, observedAt, sourceAt, stale },
  };
}

/** Pure wire parser for `POST /v1/dex/holders/list`. Computes exact top-10 and top-1 shares. */
export function parseCmcHoldersList(
  rawJson: string,
  expectedMint: Address,
  observedAt: UnixMs,
  endpoint: string,
  maxAgeMs = 120_000,
): ProviderOutcome<CmcHoldersSummary> {
  const target = assertMint(expectedMint);
  const { data, sourceAt } = parseEnvelope(rawJson);
  const stale = isAged(sourceAt, observedAt, maxAgeMs);
  if (data === null || data === undefined || typeof data !== "object" || Array.isArray(data)) {
    return {
      status: "noData",
      reason: "holdersListEmpty",
      endpoint,
      reading: { value: "no holder list for token", source: "cmc", endpoint, observedAt, sourceAt, stale },
    };
  }
  const container = data as Record<string, unknown>;
  const rawHolders = Array.isArray(container.holders) ? container.holders : [];
  if (rawHolders.length === 0) {
    return {
      status: "noData",
      reason: "holdersListEmpty",
      endpoint,
      reading: { value: "no holder list for token", source: "cmc", endpoint, observedAt, sourceAt, stale },
    };
  }

  const byWallet = new Map<Address, CmcHolder>();
  for (const rawRow of rawHolders) {
    const row = asObject(rawRow, "holder");
    if (row.tokenAddress !== undefined && row.tokenAddress !== null && row.tokenAddress !== target) {
      throw new Error("CMC holder tokenAddress mismatch");
    }
    if (row.platformId !== undefined && row.platformId !== null && row.platformId !== SOLANA_PLATFORM_ID) {
      throw new Error("CMC holder platform mismatch");
    }
    const walletAddress = assertMint(row.walletAddress);
    const percent = expandUnsignedDecimal(row.percent, "holder percent");
    if (cmpDec(parseDec(percent), { digits: 100n, scale: 0 }) > 0) {
      throw new Error("CMC holder percent exceeds 100");
    }
    const balance = row.balance != null && row.balance !== "" ? expandUnsignedDecimal(row.balance, "holder balance") : undefined;
    const publicName = optionalText(row.publicName) ?? undefined;
    const holder: CmcHolder = {
      walletAddress,
      percent,
      ...(balance === undefined ? {} : { balance }),
      ...(publicName === undefined ? {} : { publicName }),
    };
    const existing = byWallet.get(walletAddress);
    if (!existing || cmpDec(parseDec(holder.percent), parseDec(existing.percent)) > 0) {
      byWallet.set(walletAddress, holder);
    }
  }

  const sorted = [...byWallet.values()].sort((a, b) => cmpDec(parseDec(b.percent), parseDec(a.percent)));
  const topHolders = sorted.slice(0, 10);
  const top10Pct = renderExact(sumDec(topHolders.map((h) => parseDec(h.percent))));
  const top1Pct = topHolders[0]!.percent;

  return {
    status: "ok",
    reading: {
      value: {
        mint: target,
        top10Pct,
        top1Pct,
        returnedCount: sorted.length,
        topHolders,
      },
      source: "cmc",
      endpoint,
      observedAt,
      sourceAt,
      stale,
    },
  };
}

/** Pure wire parser for `GET /v1/dex/holders/count`. */
export function parseCmcHoldersCount(
  rawJson: string,
  expectedMint: Address,
  observedAt: UnixMs,
  endpoint: string,
  maxAgeMs = 120_000,
): ProviderOutcome<number> {
  const target = assertMint(expectedMint);
  const { data, sourceAt } = parseEnvelope(rawJson);
  const stale = isAged(sourceAt, observedAt, maxAgeMs);
  if (data === null || data === undefined || typeof data !== "object" || Array.isArray(data)) {
    return {
      status: "noData",
      reason: "holdersCountMissing",
      endpoint,
      reading: { value: "no holder count for token", source: "cmc", endpoint, observedAt, sourceAt, stale },
    };
  }
  const record = data as Record<string, unknown>;
  if (record.tokenAddress !== undefined && record.tokenAddress !== null && record.tokenAddress !== target) {
    throw new Error("CMC holder count tokenAddress mismatch");
  }
  if (record.platformId !== undefined && record.platformId !== null && record.platformId !== SOLANA_PLATFORM_ID) {
    throw new Error("CMC holder count platform mismatch");
  }
  if (record.count === undefined || record.count === null || record.count === "") {
    return {
      status: "noData",
      reason: "holdersCountMissing",
      endpoint,
      reading: { value: "no holder count for token", source: "cmc", endpoint, observedAt, sourceAt, stale },
    };
  }
  const rawCount = asText(record.count, "holder count").trim();
  if (!/^(?:0|[1-9]\d*)$/.test(rawCount)) throw new Error("Invalid CMC holder count");
  const count = Number(rawCount);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid CMC holder count");
  return {
    status: "ok",
    reading: { value: count, source: "cmc", endpoint, observedAt, sourceAt, stale },
  };
}

// ---- rate limiter and gated HTTP client ----

function createRateLimiter(
  rateLimitPerMinute: number,
  minIntervalMs: number,
  now: () => UnixMs,
  sleep: (ms: number) => Promise<void>,
) {
  let queue: Promise<void> = Promise.resolve();
  const hits: number[] = [];
  let lastAt = -Infinity;

  return function acquire(): Promise<void> {
    const next = queue.then(async () => {
      let current = now();
      const prune = (at: number) => {
        while (hits.length > 0 && (at - hits[0]! >= WINDOW_MS || hits[0]! > at)) hits.shift();
      };
      prune(current);
      const gapWait = minIntervalMs > 0 && lastAt <= current ? Math.max(0, lastAt + minIntervalMs - current) : 0;
      const windowWait = hits.length >= rateLimitPerMinute ? Math.max(0, hits[0]! + WINDOW_MS - current) : 0;
      const wait = Math.max(gapWait, windowWait);
      if (wait > 0) {
        await sleep(wait);
        current = Math.max(now(), current + wait);
        prune(current);
      }
      hits.push(current);
      lastAt = current;
    });
    queue = next.catch(() => {});
    return next;
  };
}

interface CacheEntry<T> {
  outcome: ProviderOutcome<T>;
  cachedAt: UnixMs;
}

/**
 * Create a CoinMarketCap token-security and holders client driven strictly by `proof/gates/m1.json`.
 * Returns `ProviderOutcome` objects instead of throwing on provider failure, so callers always turn
 * outages or missing token coverage into `review` with an explicit reason.
 */
export function createCmcTokenClient(options: CmcTokenClientOptions): CmcTokenClient {
  const gate = parseCmcTokenGate(options.gate);
  if (!options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) {
    throw new Error("CoinMarketCap credential required");
  }
  const apiKey = options.apiKey.trim();
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAgeMs = options.maxAgeMs ?? 120_000;
  const cacheTtlMs = options.cacheTtlMs ?? 15_000;
  const rateLimitPerMinute = options.rateLimitPerMinute ?? gate.rateLimitMinute ?? 30;
  const minIntervalMs = options.minIntervalMs ?? 0;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (
    !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0
    || !Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0
    || !Number.isSafeInteger(rateLimitPerMinute) || rateLimitPerMinute <= 0
    || !Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0
    || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0
  ) {
    throw new Error("Invalid CoinMarketCap token client timing options");
  }

  const acquire = createRateLimiter(rateLimitPerMinute, minIntervalMs, now, sleep);
  const cache = new Map<string, CacheEntry<unknown>>();
  const inflight = new Map<string, Promise<ProviderOutcome<unknown>>>();

  async function request<T>(
    enabled: boolean,
    path: string,
    cacheKey: string,
    init: { method: "GET" | "POST"; query?: Record<string, string>; body?: Record<string, string> },
    parse: (raw: string, observedAt: UnixMs, endpoint: string) => ProviderOutcome<T>,
  ): Promise<ProviderOutcome<T>> {
    const url = new URL(HOST + path);
    if (init.query) {
      for (const [k, v] of Object.entries(init.query).sort()) url.searchParams.set(k, v);
    }
    const endpoint = url.toString();
    const started = now();

    if (!enabled) {
      return { status: "disabled", reason: "endpointNotServedByGate", endpoint: HOST + path };
    }
    if (started >= gate.expiresAt) {
      return { status: "unavailable", reason: "gateExpired", endpoint: HOST + path };
    }

    const hit = cache.get(cacheKey) as CacheEntry<T> | undefined;
    if (hit && cacheTtlMs > 0 && started >= hit.cachedAt && started - hit.cachedAt < cacheTtlMs) {
      return structuredClone(hit.outcome);
    }

    const pending = inflight.get(cacheKey) as Promise<ProviderOutcome<T>> | undefined;
    if (pending) return structuredClone(await pending);

    const task = (async (): Promise<ProviderOutcome<T>> => {
      let status = 0;
      let requestStarted = started;
      let outcome: ProviderOutcome<T>;
      try {
        await acquire();
        requestStarted = now();
        if (requestStarted >= gate.expiresAt) {
          return { status: "unavailable", reason: "gateExpired", endpoint: HOST + path };
        }
        const headers: Record<string, string> = {
          accept: "application/json",
          "x-cmc_pro_api_key": apiKey,
        };
        let payload: string | undefined;
        if (init.body) {
          headers["content-type"] = "application/json";
          payload = JSON.stringify(init.body);
        }
        const response = await fetcher(endpoint, {
          method: init.method,
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
        status = response.status;
        if (!response.ok) {
          outcome = {
            status: "unavailable",
            reason: status === 429 ? "rateLimited" : `http_${status}`,
            endpoint,
            httpStatus: status,
          };
        } else {
          const raw = await response.text();
          const observedAt = now();
          outcome = parse(raw, observedAt, endpoint);
          if (outcome.status === "ok" || outcome.status === "noData") {
            cache.set(cacheKey, { outcome: structuredClone(outcome), cachedAt: observedAt });
          }
        }
      } catch {
        outcome = { status: "unavailable", reason: status === 0 ? "providerDown" : "invalidResponse", endpoint };
      } finally {
        options.onCall?.({
          provider: "cmc",
          endpoint,
          at: requestStarted,
          status,
          latencyMs: Math.max(0, now() - requestStarted),
        });
      }
      return outcome;
    })();

    inflight.set(cacheKey, task as Promise<ProviderOutcome<unknown>>);
    try {
      return structuredClone(await task);
    } finally {
      inflight.delete(cacheKey);
    }
  }

  return {
    gate,
    securityDetail(mint) {
      const target = assertMint(mint);
      return request(
        gate.securityDetail,
        CMC_SECURITY_DETAIL_PATH,
        `sec:${target}`,
        { method: "GET", query: { platformName: "solana", address: target } },
        (raw, observedAt, endpoint) => parseCmcSecurityDetail(raw, target, observedAt, endpoint, maxAgeMs),
      );
    },
    holdersList(mint) {
      const target = assertMint(mint);
      return request(
        gate.holdersList,
        CMC_HOLDERS_LIST_PATH,
        `hl:${target}`,
        { method: "POST", body: { tokenAddress: target, platform: "solana", tag: "tag_all" } },
        (raw, observedAt, endpoint) => parseCmcHoldersList(raw, target, observedAt, endpoint, maxAgeMs),
      );
    },
    holdersCount(mint) {
      const target = assertMint(mint);
      return request(
        gate.holdersCount,
        CMC_HOLDERS_COUNT_PATH,
        `hc:${target}`,
        { method: "GET", query: { platform: "solana", tokenAddress: target } },
        (raw, observedAt, endpoint) => parseCmcHoldersCount(raw, target, observedAt, endpoint, maxAgeMs),
      );
    },
  };
}
