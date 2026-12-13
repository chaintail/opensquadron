/**
 * Data for the S16 and S17 specs: the local data set bent into the state a case names. Times
 * are relative to the fixture's own observation time, which the specs' clock stands 4 s after.
 */
import { createFixtureData, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import type { CallLogEntry, Exact, Reading } from "@opensquadron/contracts";

export const WSOL = "So11111111111111111111111111111111111111112";
export const BTC = "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh";
export const TAIL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
export const CMC_HOST = "https://pro-api.coinmarketcap.com";
export const CG_HOST = "https://pro-api.coingecko.com";
const MIN = 60_000;

export const CMC_PATHS = [
  "/v2/cryptocurrency/quotes/latest",
  "/v1/global-metrics/quotes/latest",
  "/v3/fear-and-greed/latest",
  "/v4/dex/spot-pairs/latest",
  "/v4/dex/pairs/quotes/latest",
];

function cmc(value: Exact, at: number, ageMs = 0): Reading<Exact> {
  return { value, source: "cmc", observedAt: at - ageMs, sourceAt: at - ageMs, stale: false, endpoint: `${CMC_HOST}${CMC_PATHS[0]}` };
}

function dayOf(open: Exact, close: Exact, at: number) {
  return { "1D": [{ t: at - 86_400_000, price: open }, { t: at, price: close }], "30D": [{ t: at - 30 * 86_400_000, price: open }, { t: at, price: close }], "1Y": [{ t: at - 365 * 86_400_000, price: open }, { t: at, price: close }] };
}

function calls(at: number): CallLogEntry[] {
  const now = at + 4000;
  const live = (path: string, ago: number, ms: number, host = CMC_HOST): CallLogEntry => ({ provider: host === CMC_HOST ? "cmc" : "coingecko", endpoint: `${host}${path}`, at: now - ago, status: 200, latencyMs: ms, lastLiveAt: now - ago + ms });
  return [
    live(CMC_PATHS[0]!, 13_000, 182),
    live(CMC_PATHS[1]!, 31_000, 144),
    live(CMC_PATHS[2]!, 31_000, 210),
    live(CMC_PATHS[3]!, 52_000, 480),
    live(CMC_PATHS[4]!, 52_000, 395),
    live("/api/v3/simple/token_price/solana", 9_000, 121, CG_HOST),
    live("/api/v3/onchain/networks/solana/tokens/multi", 40_000, 260, CG_HOST),
  ];
}

export function bend(name: string): FixtureData {
  const data = createFixtureData();
  const at = data.overview.observedAt;
  const vault = data.snapshot.vaults[0]!.address;

  // Three held assets, every price a CMC reading.
  data.overview.balances.push({ holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: BTC, symbol: "BTC", decimals: 8 }, amount: "10000000", price: cmc("96500", at), valueUsd: "9650" });
  for (const b of data.overview.balances) if (b.price) b.price = cmc(b.price.value, at);
  // CoinMarketCap prices SOL; the browser's own keyless readers price USDC (Jupiter) and BTC (Pyth).
  const keyless = (value: Exact, source: "jupiter" | "pyth", endpoint: string): Reading<Exact> => ({ value, source, observedAt: at - 2000, sourceAt: at - 2000, stale: false, endpoint });
  data.prices = {
    SOL: cmc("138.20", at),
    [FIXTURE_USDC]: keyless("1.0001", "jupiter", "https://lite-api.jup.ag/price/v3"),
    [BTC]: keyless("96500", "pyth", "https://hermes.pyth.network/v2/updates/price/latest"),
  };
  data.history = {
    SOL: dayOf("134.95", "138.20", at),
    [FIXTURE_USDC]: dayOf("1", "1.0001", at),
    [BTC]: dayOf("97280", "96500", at),
  };
  data.pools = {
    [WSOL]: [
      { pool: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", dex: "Raydium", baseMint: WSOL, quoteMint: FIXTURE_USDC, reserveUsd: "812400000", volume24hUsd: "96100000", source: "cmc", observedAt: at },
      { pool: "HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ", dex: "Orca", baseMint: WSOL, quoteMint: FIXTURE_USDC, reserveUsd: "48200000", volume24hUsd: "12400000", source: "coingecko", observedAt: at - 12_000 },
      { pool: "BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY", dex: "Meteora", baseMint: WSOL, quoteMint: FIXTURE_USDC, reserveUsd: "21300000", volume24hUsd: "5800000", source: "cmc", observedAt: at },
      { pool: "7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm", dex: "Lifinity", baseMint: WSOL, quoteMint: FIXTURE_USDC, reserveUsd: "3100000", volume24hUsd: "600000", source: "cmc", observedAt: at },
    ],
  };
  data.globalMarket = { marketCapUsd: "2410000000000", btcDominancePct: "58.2", fearGreed: 62, observedAt: at };
  data.callLog = calls(at);

  switch (name) {
    case "gap": {
      const base = cmc("138.20", at);
      data.prices.SOL = Object.assign({}, base, {
        readings: [base, { ...base, value: "134.05", source: "coingecko" }, { ...base, value: "135.70", source: "chain", observedAt: at - 2_000 }],
        disagreement: { bps: 1, marked: false, limitBps: 100, compared: ["coingecko", "cmc", "chain"] },
      });
      break;
    }
    case "missing":
      delete data.prices.SOL;
      for (const b of data.overview.balances) if (b.asset.mint === "SOL") { delete b.price; delete b.valueUsd; }
      break;
    case "mixed-clocks":
      data.prices.SOL = cmc("138.20", at, 100_000);
      data.prices[FIXTURE_USDC]!.observedAt = at - 56_000;
      break;
    case "stalepeg":
      data.prices[FIXTURE_USDC]!.stale = true;
      for (const b of data.overview.balances) if (b.asset.mint === FIXTURE_USDC && b.price) b.price.stale = true;
      break;
    case "old":
      data.prices.SOL = cmc("138.20", at, 6 * MIN);
      for (const b of data.overview.balances) if (b.asset.symbol === "SOL" && b.price) b.price = cmc("138.20", at, 6 * MIN);
      break;
    case "coingecko":
      data.prices.SOL = { ...data.prices.SOL!, source: "coingecko" };
      break;
    case "offpeg":
      data.prices[FIXTURE_USDC] = { ...data.prices[FIXTURE_USDC]!, value: "0.9931" };
      break;
    case "nofear":
      delete data.globalMarket.fearGreed;
      break;
    case "longtail": {
      data.overview.balances.push({ holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: TAIL, symbol: "SBR", decimals: 6 }, amount: "1500000", price: cmc("1000", at), valueUsd: "1500", liquidityAdjustedUsd: "1224" });
      data.prices[TAIL] = cmc("1000", at);
      data.history[TAIL] = dayOf("1010", "1000", at);
      break;
    }
    case "refused":
      data.callLog[1] = { ...data.callLog[1]!, status: 403, lastLiveAt: data.callLog[1]!.lastLiveAt! - 120_000 };
      break;
    case "limited":
      data.callLog[0] = { ...data.callLog[0]!, status: 429, latencyMs: 60 };
      break;
    case "notinplan":
      data.callLog[3] = { provider: "cmc", endpoint: `${CMC_HOST}${CMC_PATHS[3]}`, at: at + 4000 - 52_000, status: 403, latencyMs: 90 };
      break;
    case "down":
      data.callLog = data.callLog.map((c) => (c.provider === "cmc" ? { provider: "cmc" as const, endpoint: c.endpoint, at: c.at, status: 0, latencyMs: 10_000 } : c));
      break;
    case "cached":
      data.callLog = data.callLog.map((c) => (c.provider === "cmc" ? { ...c, status: 502, latencyMs: 30 } : c));
      break;
    case "slow":
      data.callLog[0] = { ...data.callLog[0]!, latencyMs: 4800 };
      break;
    case "noserver":
      data.callLog = [];
      break;
    case "many":
      for (let i = 0; i < 120; i += 1) data.callLog.push({ provider: "coingecko", endpoint: `${CG_HOST}/api/v3/coins/markets/${i}`, at: at - i * 1000, status: 200, latencyMs: 100 + i, lastLiveAt: at - i * 1000 });
      break;
    case "empty":
      data.overview.balances = [];
      data.prices = {};
      data.history = {};
      data.pools = {};
      break;
    default:
      break;
  }
  return data;
}
