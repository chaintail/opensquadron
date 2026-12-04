/**
 * The planner's offline data set at the numbers of docs/video/demo-ledger.md (the
 * squadron after row D-03): vault 0 holds 1.9976 SOL and 59.844 USDC, SOL at 130 USDC, time lock 60 s,
 * proposals #1 and #2 used. Jupiter Perps is ready, Phoenix reads data only, Percolator has no close
 * path. Used by the planner's checks and its offline page; never by a release build.
 */
import type { Exact, Reading } from "@opensquadron/contracts";
import { createFixtureData, FIXTURE_USDC } from "../../data/fixture/data.ts";
import type { FixtureData } from "../../data/fixture/data.ts";

export const LEDGER = {
  heldLamports: "1997600000",
  heldSol: "1.9976",
  usdcRaw: "59844000",
  price: "130",
  navUsd: "319.532",
  spotUsd: "259.688",
  transactionIndex: "2",
} as const;

export function ledgerData(): FixtureData {
  const data = createFixtureData();
  const at = data.overview.observedAt;
  const reading = (value: Exact, source: Reading<Exact>["source"]): Reading<Exact> => ({
    value, source, observedAt: at, sourceAt: at, slot: data.snapshot.slot, stale: false, endpoint: "https://api.mainnet-beta.solana.com",
  });
  const snapshot = { ...data.snapshot, timeLockSec: 60, transactionIndex: LEDGER.transactionIndex, staleTransactionIndex: "0" };
  const vault = snapshot.vaults[0]!.address;
  const balances: FixtureData["overview"]["balances"] = [
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: LEDGER.heldLamports, price: reading(LEDGER.price, "pyth"), valueUsd: LEDGER.spotUsd },
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: FIXTURE_USDC, symbol: "USDC", decimals: 6 }, amount: LEDGER.usdcRaw, price: reading("1", "pyth"), valueUsd: "59.844" },
  ];
  const exposure = [{ asset: "SOL", spotUsd: LEDGER.spotUsd, perpUsd: "0", netUsd: LEDGER.spotUsd, grossUsd: LEDGER.spotUsd, navSharePct: "81.27" }];
  return {
    ...data,
    snapshot,
    proposals: data.proposals.filter((p) => BigInt(p.index) <= BigInt(LEDGER.transactionIndex)),
    positions: [],
    settlements: {},
    overview: { ...data.overview, snapshot, balances, navUsd: LEDGER.navUsd, liquidReservesUsd: "59.844", exposure, pendingCount: 0 },
    risk: { ...data.risk, navUsd: LEDGER.navUsd, liquidReservesUsd: "59.844", exposure, stress: [] },
    markets: [
      { venue: "jupiter", symbol: "SOL", mark: reading(LEDGER.price, "jupiter"), feeBps: 6, carryAprPct: reading("-10.4", "jupiter"), maxSizeUsd: "50000000", minCollateralUsd: "10", maxLeverage: "100", active: true },
      { venue: "phoenix", symbol: "SOL", mark: reading(LEDGER.price, "phoenix"), feeBps: 2, carryAprPct: reading("3.1", "phoenix"), maxSizeUsd: "1200000", minCollateralUsd: "5", maxLeverage: "25", active: true },
      { venue: "percolator", symbol: "BTC", mark: reading("96500", "percolator"), feeBps: 10, carryAprPct: reading("0", "percolator"), maxSizeUsd: "5000", minCollateralUsd: "3", maxLeverage: "10", active: true },
    ],
    venueStatus: {
      jupiter: { ok: true, tradable: true, closePath: true, reasons: [], pins: data.venueStatus.jupiter.pins },
      phoenix: { ok: true, tradable: false, closePath: true, onboarded: false, reasons: ["G-X1b (proof/gates/x1b.json): gate evidence is missing"], pins: data.venueStatus.phoenix.pins },
      percolator: { ok: true, tradable: false, closePath: false, reasons: ["The deployed AMM refuses the close path"], pins: data.venueStatus.percolator.pins },
    },
    prices: { SOL: reading(LEDGER.price, "pyth"), [FIXTURE_USDC]: reading("1", "pyth") },
  };
}
