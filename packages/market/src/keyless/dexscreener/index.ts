/**
 * Pool depth from DexScreener's public API, which needs no key. Read path only.
 *
 * GET /token-pairs/v1/{chainId}/{tokenAddress} is documented at 300 requests per minute:
 * https://docs.dexscreener.com/api/reference (read 2026-12-24). The server builds up to four of these
 * readers on one address, so each keeps to 60 a minute.
 */
import type { MarketData, PoolLiquidity } from "@opensquadron/contracts";
import { decimal, list, mint, object, parseWire, text } from "../../cmc/wire.ts";

const BASE = "https://api.dexscreener.com/token-pairs/v1/solana";
const WINDOW_MS = 60_000;

export interface DexScreenerOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long an answer is reused. Default 30 000 ms, the lifetime DexScreener gives its own answers. */
  cacheTtlMs?: number;
  /** Most requests in any 60 seconds; a request over it waits. Default 60. */
  rateLimitPerMinute?: number;
  timeoutMs?: number;
}

export type DexScreenerMarket = Pick<MarketData, "id" | "pools">;

function parsePools(body: string, address: string, observedAt: number): PoolLiquidity[] {
  return list(parseWire(body)).flatMap((raw) => {
    const row = object(raw);
    const baseMint = mint(object(row.baseToken).address);
    const quoteMint = mint(object(row.quoteToken).address);
    if (row.chainId !== "solana" || (baseMint !== address && quoteMint !== address)) throw new Error("DexScreener pair mismatch");
    // DexScreener leaves these out when it does not know them. Unknown depth is no pool, never a zero.
    const reserve = row.liquidity == null ? undefined : object(row.liquidity).usd;
    const volume = row.volume == null ? undefined : object(row.volume).h24;
    if (reserve == null || volume == null) return [];
    return [{
      pool: mint(row.pairAddress), dex: text(row.dexId), baseMint, quoteMint,
      reserveUsd: decimal(reserve), volume24hUsd: decimal(volume), source: "dexscreener" as const, observedAt,
    }];
  });
}

export function createDexScreener(options: DexScreenerOptions = {}): DexScreenerMarket {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ttl = options.cacheTtlMs ?? 30_000;
  const limit = options.rateLimitPerMinute ?? 60;
  const cache = new Map<string, { at: number; pools: Promise<PoolLiquidity[]> }>();
  const sent: number[] = [];
  let turn = Promise.resolve();

  function slot(): Promise<void> {
    turn = turn.then(async () => {
      if (sent.length >= limit) {
        const wait = sent.shift()! + WINDOW_MS - now();
        if (wait > 0) await sleep(wait);
      }
      sent.push(now());
    });
    return turn;
  }

  async function read(address: string): Promise<PoolLiquidity[]> {
    await slot();
    const response = await (options.fetch ?? globalThis.fetch)(`${BASE}/${address}`, {
      headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (!response.ok) throw new Error(`DexScreener HTTP ${response.status}`);
    return parsePools(await response.text(), address, now());
  }

  return {
    id: "dexscreener",
    async pools(address) {
      mint(address);
      const hit = cache.get(address);
      if (hit && now() - hit.at < ttl) return structuredClone(await hit.pools);
      const entry = { at: now(), pools: read(address) };
      cache.delete(address);
      if (cache.size >= 500) cache.delete(cache.keys().next().value!);
      cache.set(address, entry);
      try {
        const pools = await entry.pools;
        entry.at = now();
        return structuredClone(pools);
      } catch (error) {
        // A failure is not an answer: the next caller asks again.
        if (cache.get(address) === entry) cache.delete(address);
        throw error;
      }
    },
  };
}
