/**
 * Test fixtures for the tools: a squadron whose policy is in breach, a CoinGecko adapter answering from
 * fixed readings, a swap route and a perps venue that build plans from what they are asked. Imported by
 * tests only.
 */
import type {
  Address, AssetRef, BuildEnv, Exact, HedgeRequest, InnerPlan, MarketData, PerpMarket, PerpPosition, PerpQuote, PerpsVenue,
  PoolLiquidity, Reading, SquadronSnapshot, ValuedBalance, VenueStatus,
} from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import { PublicKey } from "@solana/web3.js";
import { vaultPda } from "@opensquadron/txcheck";
import { fromRaw, multiply } from "@opensquadron/risk";
import { USDC_MINT, WRAPPED_SOL_MINT } from "../read.ts";
import type { SwapPlanRequest, TreasurySource } from "../types.ts";

export const NOW = 1_765_000_000_000;

export function address(seed: number): Address {
  return new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i * 7) % 256)).toBase58();
}

export const MULTISIG = address(1);
export const VAULT0 = vaultPda(MULTISIG, 0);
export const AGENT = address(2);
export const THIN_MINT = address(3);
export const SOL_POOL = address(4);
export const THIN_POOL = address(5);
export const SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const PERP_PROGRAM = address(30);

export const SOL: AssetRef = { mint: "SOL", symbol: "SOL", decimals: 9 };
export const USDC_REF: AssetRef = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };
export const THIN: AssetRef = { mint: THIN_MINT, symbol: "THIN", decimals: 5 };

export function snapshot(): SquadronSnapshot {
  return {
    multisig: MULTISIG, createKey: address(9), configAuthority: null, threshold: 2, timeLockSec: 0,
    transactionIndex: "7", staleTransactionIndex: "0", rentCollector: null,
    members: [
      { key: address(10), initiate: true, vote: true, execute: true, kind: "human" },
      { key: address(11), initiate: true, vote: true, execute: true, kind: "human" },
      { key: AGENT, initiate: true, vote: false, execute: false, kind: "agent" },
    ],
    vaults: [{ index: 0, address: VAULT0 }],
    spendingLimits: [],
    slot: 1000,
  };
}

export function holding(asset: AssetRef, amount: string): ValuedBalance {
  return { holder: "vault", vaultIndex: 0, owner: VAULT0, asset, amount };
}

export function policy(overrides: Partial<Policy> = {}): Policy {
  return {
    version: 1, hash: "0".repeat(64), monthlySpendUsd: "20000", minRunwayMonths: 6, maxSingleAssetPct: 40,
    maxExecutionDiscountBps: 300, maxProviderSpreadBps: 100, maxPoolImpactBps: 100,
    hedgeBandPct: [{ symbol: "SOL", min: 20, max: 60 }], maxLeverage: "3",
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap", "hedge"] },
    signedBy: address(10), sig: "1".repeat(64),
    ...overrides,
  };
}

export function source(balances: ValuedBalance[], positions: PerpPosition[] = []): TreasurySource {
  return {
    snapshot: async (multisig) => {
      if (multisig !== MULTISIG) throw new Error("unknown squadron");
      return snapshot();
    },
    balances: async () => balances.map((b) => ({ ...b })),
    positions: async () => positions.map((p) => ({ ...p })),
  };
}

function reading(value: Exact, ageMs = 10_000, stale = false): Reading<Exact> {
  return { value, source: "coingecko", observedAt: NOW, sourceAt: NOW - ageMs, stale, endpoint: "https://pro-api.coingecko.com/api/v3/simple/price" };
}

export interface MarketFixture {
  prices?: Record<string, Exact>;
  stale?: string[];
  reserves?: Record<Address, Exact>;
  failPrices?: boolean;
  id?: MarketData["id"];
}

/** A CoinGecko adapter answering from fixed readings. Pools are keyed by mint as CoinGecko lists them. */
export function coingecko(f: MarketFixture = {}): MarketData & { calls: string[] } {
  const prices = f.prices ?? { SOL: "150", [USDC_MINT]: "1", [THIN_MINT]: "0.02" };
  const reserves = f.reserves ?? { [WRAPPED_SOL_MINT]: "40000000", [THIN_MINT]: "400000" };
  const calls: string[] = [];
  return {
    id: f.id ?? "coingecko",
    attribution: { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" },
    calls,
    async prices(mints) {
      calls.push(`prices:${mints.length}`);
      if (f.failPrices) throw new Error("CoinGecko HTTP 429");
      const out: Record<string, Reading<Exact>> = {};
      for (const m of mints) {
        const v = prices[m];
        if (v !== undefined) out[m] = { ...reading(v, 10_000, (f.stale ?? []).includes(m)), source: f.id === "keyless" ? "jupiter" : "coingecko" };
      }
      return out;
    },
    async pools(mint): Promise<PoolLiquidity[]> {
      calls.push(`pools:${mint}`);
      const reserve = reserves[mint];
      if (reserve === undefined) return [];
      return [{
        pool: mint === THIN_MINT ? THIN_POOL : SOL_POOL, dex: "raydium", baseMint: mint, quoteMint: USDC_MINT,
        reserveUsd: reserve, volume24hUsd: "1000000", source: "coingecko", observedAt: NOW - 5_000,
      }];
    },
    async history() {
      return [];
    },
    async tokenInfo() {
      return { flags: [] };
    },
  };
}

/** A swap route that builds one instruction and decodes it as the sale it was asked for. */
export function swapRoute(tamper?: (r: SwapPlanRequest) => Partial<{ sellAmount: string; minBuyAmount: string }>) {
  const requests: SwapPlanRequest[] = [];
  const planner = async (r: SwapPlanRequest): Promise<InnerPlan> => {
    requests.push(r);
    const changed = tamper?.(r) ?? {};
    const sellRaw = changed.sellAmount ?? r.sellAmount;
    const buyRaw = changed.minBuyAmount ?? r.minBuyAmount;
    return {
      vaultIndex: r.env.vaultIndex,
      instructions: [{
        programId: SWAP_PROGRAM,
        keys: [{ pubkey: r.env.vault, isSigner: true, isWritable: true }, { pubkey: THIN_POOL, isSigner: false, isWritable: true }],
        dataB64: Buffer.from(`swap:${sellRaw}:${buyRaw}`).toString("base64"),
      }],
      lookupTables: [],
      ephemeralSigners: 0,
      actions: [{
        kind: "swap", sell: r.sell, buy: r.buy, sellAmount: fromRaw(sellRaw, r.sell.decimals),
        minBuyAmount: fromRaw(buyRaw, r.buy.decimals), route: "fixture",
      }],
    };
  };
  return { planner, requests };
}

/** A perps venue with one SOL market at a mark of 150. */
export function perpsVenue(options: { tradable?: boolean } = {}): PerpsVenue & { opened: PerpQuote[]; closed: { fraction: Exact }[] } {
  const opened: PerpQuote[] = [];
  const closed: { fraction: Exact }[] = [];
  const market: PerpMarket = {
    venue: "jupiter", symbol: "SOL", mark: { ...reading("150"), source: "jupiter" }, feeBps: 6,
    carryAprPct: { ...reading("-8"), source: "jupiter" }, maxSizeUsd: "10000000", minCollateralUsd: "10", maxLeverage: "100", active: true,
  };
  const plan = (e: BuildEnv, note: string): InnerPlan => ({
    vaultIndex: e.vaultIndex,
    instructions: [{ programId: PERP_PROGRAM, keys: [{ pubkey: e.vault, isSigner: true, isWritable: true }], dataB64: Buffer.from(note).toString("base64") }],
    lookupTables: [], ephemeralSigners: 0, actions: [],
  });
  return {
    id: "jupiter",
    capabilities: { maturity: "production", settle: "keeper", symbols: ["SOL"], needsOnboarding: false, carryModel: "borrow" },
    opened,
    closed,
    async status(): Promise<VenueStatus> {
      return { ok: true, tradable: options.tradable ?? true, closePath: true, reasons: options.tradable === false ? ["gate not passed"] : [], pins: {} };
    },
    async markets() {
      return [market];
    },
    async quote(_c, r: HedgeRequest): Promise<PerpQuote> {
      return {
        venue: "jupiter", request: r, sizeBase: multiply(r.notionalUsd, "0.0066666667"), expectedPrice: "150", limitPrice: "149.25",
        feeUsd: multiply(r.notionalUsd, "0.0006"), carryAprPct: "-8", liquidationPrice: "290", warnings: [], observedAt: NOW,
      };
    },
    async positions() {
      return [];
    },
    async buildOpen(_c, q, e) {
      opened.push(q);
      return plan(e, `open:${q.request.notionalUsd}`);
    },
    async buildClose(_c, _p, fraction, _s, e) {
      closed.push({ fraction });
      return plan(e, `close:${fraction}`);
    },
    async buildOuterPrelude() {
      return { instructions: [], lookupTables: [], computeUnitLimit: 0 };
    },
    async settlement() {
      return { state: "filled" };
    },
    decode() {
      return null;
    },
    explainError() {
      return null;
    },
  };
}

export function short(notionalUsd: Exact): PerpPosition {
  return {
    venue: "jupiter", symbol: "SOL", side: "short", account: address(20), owner: VAULT0, sizeBase: "100", notionalUsd,
    entryPrice: "150", markPrice: "150", collateralUsd: "20000", unrealizedPnlUsd: "0", accruedFeesUsd: "0",
    liquidationPrice: "290", leverage: "5", health: "0.9",
  };
}
