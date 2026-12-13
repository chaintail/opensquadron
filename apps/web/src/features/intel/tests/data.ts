/**
 * Edited copies of the fixture data set for the intelligence panel and S18: two swap proposals
 * (the minimum received 1.9% and 0.1% under the reference), a transfer, a hedge inside tolerance,
 * and the states around them. The findings are produced by `@opensquadron/intel` from the same
 * readings the price hooks serve, so what the screen shows is what the checks say.
 */
import type { Finding, ProposalView, Reading } from "@opensquadron/contracts";
import { checkMarket, checkProposal } from "@opensquadron/intel";
import type { PriceReading } from "@opensquadron/intel";
import { FIXTURE_USDC, createFixtureData } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { DEEP, SMALL } from "./poolData.ts";
import { OBSERVED_AT, PINNED_NOW } from "../../proposals/tests/support.ts";

export type Scenario =
  | "depth" | "depth-first" | "depth-ambiguous" | "depth-pending" | "depth-many"
  | "default" | "stop" | "review" | "perp" | "gap" | "oldprice" | "unknownprice" | "unflagged" | "mismatch" | "loading" | "error" | "stale" | "slow" | "obsolete";

const RPC = "https://api.mainnet-beta.solana.com";

function reading(value: string, source: Reading<string>["source"], secondsOld: number, endpoint: string): Reading<string> {
  return { value, source, observedAt: OBSERVED_AT, sourceAt: OBSERVED_AT - secondsOld * 1000 + 4000, stale: false, endpoint };
}

/** A reference price from two providers, CMC first, as the composite market reads it. */
export function composite(cmc: string, coingecko: string, cmcAgeSec = 8, geckoAgeSec = 12): PriceReading {
  const a = reading(cmc, "cmc", cmcAgeSec, "/v2/cryptocurrency/quotes/latest");
  const b = reading(coingecko, "coingecko", geckoAgeSec, "/simple/token_price/solana");
  return { ...a, readings: [a, b], disagreement: { bps: 4, marked: false, limitBps: 100, compared: ["cmc", "coingecko"] } } as PriceReading;
}

function swapProposal(data: FixtureData, index: string, minBuyAmount: string, flagged: boolean): ProposalView {
  const base = structuredClone(data.proposals.find((p) => p.index === "5")!);
  base.index = index;
  base.status = "active";
  base.approved = [];
  delete (base as { executableAt?: number }).executableAt;
  base.actions = [
    {
      kind: "swap",
      sell: { mint: "SOL", symbol: "SOL", decimals: 9 },
      buy: { mint: FIXTURE_USDC, symbol: "USDC", decimals: 6 },
      sellAmount: "1",
      minBuyAmount,
      route: "Jupiter: SOL > USDC",
    },
  ];
  base.simulation = { scope: "innerAsVault", verdict: "confirmed", unitsConsumed: 187340, diffs: [] };
  delete (base as { executeCheck?: unknown }).executeCheck;
  base.statusAt = OBSERVED_AT - 120_000;
  // The decoded Stop reaches the dock the way every danger flag does: as a flag on the proposal.
  base.flags = flagged
    ? [{ code: "PRICE_TOLERANCE_EXCEEDED", severity: "danger", enforcement: "advisory", evidence: { underReferencePct: "1.9", tolerancePct: "0.5" } }]
    : [];
  return base;
}

function served(p: ProposalView, data: FixtureData): Finding[] {
  const chain = reading("slot 381245117", "chain", 4, RPC);
  const market = checkMarket({
    actions: p.actions,
    prices: { SOL: composite("130.00", "130.05"), [FIXTURE_USDC]: composite("1", "1", 8, 12) },
    pools: data.pools[FIXTURE_USDC] ?? [],
    now: PINNED_NOW,
    maxAgeMs: 60_000,
  });
  const rest = checkProposal({
    proposal: p, snapshot: data.snapshot, sources: [chain], now: PINNED_NOW, maxAgeMs: 60_000, scope: "innerAsVault",
    treasurySharePct: { ...reading("4", "chain", 4, RPC) },
    history: { value: data.proposals, source: "chain", observedAt: OBSERVED_AT, stale: false, endpoint: RPC },
  });
  return [...market, ...rest];
}

export function edit(scenario: Scenario): FixtureData {
  const data = createFixtureData();
  data.prices = { SOL: composite("130.00", "130.05"), [FIXTURE_USDC]: composite("1", "1") };
  const stop = swapProposal(data, "9", "127.53", true);
  const pass = swapProposal(data, "10", "129.87", false);
  if (scenario.startsWith("depth")) {
    data.pools[FIXTURE_USDC] = scenario === "depth-first" ? [DEEP, SMALL]
      : scenario === "depth-ambiguous" ? [SMALL, { ...DEEP, source: "chain", observedAt: PINNED_NOW - 4_000 }, DEEP]
      : [SMALL, DEEP];
    if (scenario === "depth-many") stop.actions.push({
      kind: "swap",
      sell: { mint: FIXTURE_USDC, decimals: 6 },
      buy: { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", decimals: 6 },
      sellAmount: "4.000001", minBuyAmount: "1", route: "Other route",
    });
  }
  data.proposals.push(stop, pass);
  data.intelByIndex["9"] = served(stop, data);
  data.intelByIndex["10"] = served(pass, data);

  // A transfer to an address the squadron has paid before, and one it has not.
  const paid = structuredClone(data.proposals.find((p) => p.index === "2")!);
  paid.index = "11";
  paid.status = "active";
  paid.approved = [];
  paid.statusAt = OBSERVED_AT - 90_000;
  data.proposals.push(paid);
  data.intelByIndex["11"] = served(paid, data).map((f) => (f.check === "recipient.novelty" ? { ...f, verdict: "review" as const, title: "First payment", code: "NEW_RECIPIENT" as const } : f));

  if (scenario === "obsolete") {
    const row = data.proposals.find(p => p.kind === "config")!;
    row.status = "approved";
    row.stale = true;
    row.actions = [{ kind: "config", op: "changeThreshold", before: "", after: "2 approvals" }];
    row.creator = data.snapshot.members.find(m => m.kind === "agent")!.key;
    data.intelByIndex[row.index] = served(row, data);
  }
  if (scenario === "perp") {
    for (const m of data.markets) if (m.venue === "jupiter" && m.symbol === "SOL") m.mark = composite("139.50", "139.52");
    data.intelByIndex["6"] = [];
  }
  if (scenario === "unflagged") stop.flags = [];
  if (scenario === "gap") {
    data.prices.SOL = composite("130", "135.2");
    pass.flags = [];
  }
  if (scenario === "unknownprice") {
    delete data.prices.SOL;
    data.intelByIndex["10"] = [];
  }
  if (scenario === "oldprice") {
    data.intelByIndex["9"] = [];
    stop.flags = [];
    data.prices = { SOL: composite("130.00", "130.05", 360, 12), [FIXTURE_USDC]: composite("1", "1") };
  }
  if (scenario === "mismatch") data.proposals.find((p) => p.index === "9")!.read.match = false;
  return data;
}
