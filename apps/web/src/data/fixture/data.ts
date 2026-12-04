import snapshotJson from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import proposalsJson from "@opensquadron/contracts/fixtures/core/proposals.json" with { type: "json" };
import positionsJson from "@opensquadron/contracts/fixtures/core/positions.json" with { type: "json" };
import findingsJson from "@opensquadron/contracts/fixtures/core/findings.json" with { type: "json" };
import {
  SquadronSnapshotSchema, ProposalViewSchema, PerpPositionSchema, FindingSchema,
} from "@opensquadron/contracts";
import type {
  DataHookResult, Exact, HistoryRange, Reading, Settlement, VenueId,
} from "@opensquadron/contracts";

export const FIXTURE_MULTISIG = snapshotJson.multisig;
export const FIXTURE_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const FIXTURE_OBSERVED_AT = 1796385600000;

export interface FixtureData {
  snapshot: DataHookResult<"useSquadron">;
  proposals: DataHookResult<"useProposals">;
  positions: DataHookResult<"usePositions">;
  overview: DataHookResult<"useOverview">;
  risk: DataHookResult<"useRisk">;
  health: DataHookResult<"useHealth">;
  intelByIndex: Record<string, DataHookResult<"useIntel">>;
  settlements: Record<string, Settlement>;
  markets: DataHookResult<"useVenueMarkets">;
  venueStatus: Record<VenueId, DataHookResult<"useVenueStatus">>;
  prices: DataHookResult<"usePrices">;
  history: Record<string, Record<HistoryRange, DataHookResult<"usePriceHistory">>>;
  pools: Record<string, DataHookResult<"usePools">>;
  globalMarket: DataHookResult<"useGlobalMarket">;
  callLog: DataHookResult<"useCallLog">;
  /** Fixed projections until the exact risk helpers land. Unsupported spends fail explicitly. */
  spendScenarios: Record<Exact, { monthlySpendUsd: Exact; runwayMonths?: Exact }>;
}

/** Offline projections, never a gate result or proof of signing-path verification. */
export function createFixtureData(): FixtureData {
  const snapshot = SquadronSnapshotSchema.parse(snapshotJson);
  const proposals = ProposalViewSchema.array().parse(proposalsJson);
  const positions = PerpPositionSchema.array().parse(positionsJson);
  const findings = FindingSchema.array().parse(findingsJson);
  const observedAt = FIXTURE_OBSERVED_AT;
  const vault = snapshot.vaults[0]!.address;
  const reserve = snapshot.vaults[1]!.address;
  const reading = (value: Exact, source: Reading<Exact>["source"] = "pyth"): Reading<Exact> => ({
    value, source, observedAt, sourceAt: observedAt, slot: snapshot.slot, stale: false,
    endpoint: "https://api.mainnet-beta.solana.com",
  });
  const sol = { mint: "SOL", symbol: "SOL", decimals: 9 } as const;
  const usdc = { mint: FIXTURE_USDC, symbol: "USDC", decimals: 6 };
  const balances: FixtureData["overview"]["balances"] = [
    { holder: "vault", vaultIndex: 0, owner: vault, asset: sol, amount: "7000000000", price: reading("138.20"), valueUsd: "967.40" },
    { holder: "vault", vaultIndex: 0, owner: vault, asset: usdc, amount: "12230000000", price: reading("1"), valueUsd: "12230" },
    { holder: "vault", vaultIndex: 1, owner: reserve, asset: usdc, amount: "3000000000", price: reading("1"), valueUsd: "3000" },
    { holder: "jupiter", vaultIndex: 0, owner: vault, asset: usdc, amount: "385050000", price: reading("1"), valueUsd: "385.05" },
    { holder: "percolator", vaultIndex: 1, owner: reserve, asset: usdc, amount: "4979000", price: reading("1"), valueUsd: "4.979" },
  ];
  const exposure = [
    { asset: "SOL", spotUsd: "967.40", perpUsd: "-493.374", netUsd: "474.026", grossUsd: "1460.774", navSharePct: "2.86" },
  ];
  const overview: FixtureData["overview"] = {
    snapshot, balances, navUsd: "16587.429", liquidReservesUsd: "15230", exposure,
    pendingCount: proposals.filter(p => p.status === "active" || p.status === "approved").length,
    observedAt,
  };
  const risk: FixtureData["risk"] = {
    navUsd: overview.navUsd, liquidReservesUsd: overview.liquidReservesUsd, exposure,
    concentration: [{ asset: "SOL", sharePct: "5.83" }, { asset: "USDC", sharePct: "94.17" }],
    leverage: "0.03", marginUsePct: "26", heldAtVenuesUsd: "390.029", observedAt,
    stress: [
      { scenario: "SOL falls 10%", moves: { SOL: "-10" }, navUsd: "16540.0264", changeUsd: "-47.4026", changePct: "-0.29" },
      { scenario: "SOL rises 10%", moves: { SOL: "10" }, navUsd: "16634.8316", changeUsd: "47.4026", changePct: "0.29" },
    ],
  };
  const markets: FixtureData["markets"] = [
    ...(["SOL", "BTC", "ETH"] as const).map(symbol => ({
      venue: "jupiter" as const, symbol, mark: reading({ SOL: "138.20", BTC: "96500", ETH: "3650" }[symbol], "jupiter"),
      feeBps: 6, carryAprPct: reading("-4.2", "jupiter"), maxSizeUsd: "10000000",
      minCollateralUsd: "10", maxLeverage: "10", active: true,
    })),
    { venue: "percolator", symbol: "BTC", mark: reading("50684.10", "percolator"), feeBps: 2, carryAprPct: reading("10.95", "percolator"), maxSizeUsd: "100", minCollateralUsd: "3", maxLeverage: "10", active: true },
    { venue: "phoenix", symbol: "SOL", mark: reading("138.20", "phoenix"), feeBps: 4, carryAprPct: reading("2.4", "phoenix"), maxSizeUsd: "100000", minCollateralUsd: "5", maxLeverage: "25", active: true },
  ];
  return {
    snapshot, proposals, positions, overview, risk,
    health: findings.filter(f => f.code === "HEALTH"),
    intelByIndex: {
      "2": findings.filter(f => f.check === "recipient.novelty"),
      "5": findings.filter(f => f.code === "PRICE_TOLERANCE_EXCEEDED" || f.code === "DATA_STALE"),
      "7": findings.filter(f => f.code === "UNKNOWN_PROGRAM"),
    },
    settlements: { "4": positions[0]!.pending! },
    markets,
    venueStatus: {
      jupiter: { ok: true, tradable: true, closePath: true, reasons: [], pins: { program: "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu" } },
      percolator: { ok: true, tradable: false, closePath: false, reasons: ["The deployed AMM refuses the close path"], pins: { program: "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB" } },
      phoenix: { ok: true, tradable: false, closePath: false, onboarded: false, reasons: ["Vault trading has not been verified"], pins: { program: "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih" } },
    },
    prices: { SOL: reading("138.20"), [FIXTURE_USDC]: reading("1") },
    history: {
      SOL: {
        "1D": [{ t: observedAt - 86400000, price: "142.50" }, { t: observedAt, price: "138.20" }],
        "30D": [{ t: observedAt - 2592000000, price: "150" }, { t: observedAt, price: "138.20" }],
        "1Y": [{ t: observedAt - 31536000000, price: "180" }, { t: observedAt, price: "138.20" }],
      },
      [FIXTURE_USDC]: {
        "1D": [{ t: observedAt - 86400000, price: "1" }, { t: observedAt, price: "1" }],
        "30D": [{ t: observedAt - 2592000000, price: "1" }, { t: observedAt, price: "1" }],
        "1Y": [{ t: observedAt - 31536000000, price: "1" }, { t: observedAt, price: "1" }],
      },
    },
    pools: {
      [FIXTURE_USDC]: [{ pool: "5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq", dex: "Jupiter", baseMint: "So11111111111111111111111111111111111111112", quoteMint: FIXTURE_USDC, reserveUsd: "638000000", volume24hUsd: "20000000", source: "jupiter", observedAt }],
    },
    globalMarket: { marketCapUsd: "3200000000000", btcDominancePct: "58.4", fearGreed: 45, observedAt },
    // No recorded live API calls occurred in this provider.
    callLog: [],
    spendScenarios: {
      "0": { monthlySpendUsd: "0" },
      "1000": { monthlySpendUsd: "1000", runwayMonths: "15.23" },
      "2000": { monthlySpendUsd: "2000", runwayMonths: "7.615" },
    },
  };
}
