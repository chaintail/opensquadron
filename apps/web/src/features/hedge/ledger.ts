/**
 * The planner's offline data set at the numbers of docs/video/demo-ledger.md (the
 * squadron after row D-03): vault 0 holds 1.9976 SOL and 59.844 USDC, SOL at 130 USDC, time lock 60 s,
 * proposals #1 and #2 used. Jupiter Perps is ready, Phoenix reads data only. Percolator mirrors mainnet:
 * its Round 4 markets are resolved, so its reader returns no market and its status says the markets are
 * closed. Used by the planner's checks and its offline page; never by a release build.
 */
import type { Exact, Reading } from "@opensquadron/contracts";
import { multisigPda, vaultPda } from "@opensquadron/squads";
import { PERCOLATOR_MARKETS_CLOSED } from "@opensquadron/venue-percolator";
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
  const multisig = multisigPda(data.snapshot.createKey);
  const vaults = data.snapshot.vaults.map(v => ({ ...v, address: vaultPda(multisig, v.index) }));
  const snapshot = { ...data.snapshot, multisig, vaults, timeLockSec: 60, transactionIndex: LEDGER.transactionIndex, staleTransactionIndex: "0" };
  const vault = snapshot.vaults[0]!.address;
  const balances: FixtureData["overview"]["balances"] = [
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: LEDGER.heldLamports, price: reading(LEDGER.price, "pyth"), valueUsd: LEDGER.spotUsd },
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: FIXTURE_USDC, symbol: "USDC", decimals: 6 }, amount: LEDGER.usdcRaw, price: reading("1", "pyth"), valueUsd: "59.844" },
    ...vaults.slice(1).map(v => ({ holder: "vault" as const, vaultIndex: v.index, owner: v.address,
      asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "0" })),
  ];
  const exposure = [{ asset: "SOL", spotUsd: LEDGER.spotUsd, perpUsd: "0", netUsd: LEDGER.spotUsd, grossUsd: LEDGER.spotUsd, navSharePct: "81.27" }];
  return {
    ...data,
    snapshot,
    proposals: data.proposals.filter((p) => BigInt(p.index) <= BigInt(LEDGER.transactionIndex)).map(p => ({ ...p, multisig })),
    positions: [],
    settlements: {},
    overview: { ...data.overview, snapshot, balances, navUsd: LEDGER.navUsd, liquidReservesUsd: "59.844", exposure, pendingCount: 0 },
    risk: { ...data.risk, navUsd: LEDGER.navUsd, liquidReservesUsd: "59.844", exposure, stress: [] },
    markets: [
      { venue: "jupiter", symbol: "SOL", mark: reading(LEDGER.price, "jupiter"), feeBps: 6, carryAprPct: reading("-10.4", "jupiter"), maxSizeUsd: "50000000", minCollateralUsd: "10", maxLeverage: "100", active: true },
      { venue: "phoenix", symbol: "SOL", mark: reading(LEDGER.price, "phoenix"), feeBps: 2, carryAprPct: reading("3.1", "phoenix"), maxSizeUsd: "1200000", minCollateralUsd: "5", maxLeverage: "25", active: true },
    ],
    venueStatus: {
      jupiter: { ok: true, tradable: true, closePath: true, reasons: [], pins: data.venueStatus.jupiter.pins },
      phoenix: { ok: true, tradable: false, closePath: true, onboarded: false, reasons: ["G-X1b (proof/gates/x1b.json): gate evidence is missing"], pins: data.venueStatus.phoenix.pins },
      percolator: { ok: false, tradable: false, closePath: false, reasons: [PERCOLATOR_MARKETS_CLOSED], pins: data.venueStatus.percolator.pins },
    },
    prices: { SOL: reading(LEDGER.price, "pyth"), [FIXTURE_USDC]: reading("1", "pyth") },
  };
}
