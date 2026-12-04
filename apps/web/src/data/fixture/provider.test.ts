import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DATA_HOOK_NAMES, SquadronListItemSchema, SquadronSnapshotSchema, SquadronOverviewSchema,
  ValuedBalanceSchema, ProposalViewSchema, SettlementSchema, PerpPositionSchema, RiskReportSchema,
  FindingSchema, PerpMarketSchema, VenueStatusSchema, ReadingExactSchema, PricePointSchema,
  PoolLiquiditySchema, GlobalMetricsSchema, CallLogEntrySchema,
} from "@opensquadron/contracts";
import type { DataHookName } from "@opensquadron/contracts";
import snapshotJson from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import proposalsJson from "@opensquadron/contracts/fixtures/core/proposals.json" with { type: "json" };
import positionsJson from "@opensquadron/contracts/fixtures/core/positions.json" with { type: "json" };
import findingsJson from "@opensquadron/contracts/fixtures/core/findings.json" with { type: "json" };
import { createFixtureProvider, FixtureDataError } from "./provider.ts";
import { createFixtureData, FIXTURE_MULTISIG, FIXTURE_USDC } from "./data.ts";
import { fixtureParams } from "./cases.ts";

const context = () => ({ signal: new AbortController().signal });
const schemas = {
  useSquadrons: SquadronListItemSchema.array(), useSquadron: SquadronSnapshotSchema,
  useOverview: SquadronOverviewSchema, useBalances: ValuedBalanceSchema.array(),
  useProposals: ProposalViewSchema.array(), useProposal: ProposalViewSchema,
  useSettlement: SettlementSchema.nullable(), usePositions: PerpPositionSchema.array(),
  useRisk: RiskReportSchema, useHealth: FindingSchema.array(), useIntel: FindingSchema.array(),
  useVenueMarkets: PerpMarketSchema.array(), useVenueStatus: VenueStatusSchema,
  usePrices: { parse: (v: unknown) => Object.values(v as object).map(p => ReadingExactSchema.parse(p)) },
  usePriceHistory: PricePointSchema.array(), usePools: PoolLiquiditySchema.array(),
  useGlobalMarket: GlobalMetricsSchema, useCallLog: CallLogEntrySchema.array(),
} satisfies Record<DataHookName, { parse: (value: unknown) => unknown }>;

for (const name of DATA_HOOK_NAMES) {
  test(`${name} returns its contract schema offline`, async () => {
    const value = await createFixtureProvider().read(name, fixtureParams[name], context());
    assert.doesNotThrow(() => schemas[name].parse(value));
  });
}

test("the four contract fixtures retain their values, simulation scopes, flags and permissions", async () => {
  const p = createFixtureProvider();
  assert.deepEqual(await p.read("useSquadron", fixtureParams.useSquadron, context()), snapshotJson);
  assert.deepEqual(await p.read("useProposals", fixtureParams.useProposals, context()), proposalsJson);
  assert.deepEqual(await p.read("usePositions", fixtureParams.usePositions, context()), positionsJson);
  assert.deepEqual(await p.read("useHealth", fixtureParams.useHealth, context()), findingsJson.filter(f => f.code === "HEALTH"));
  for (const proposal of proposalsJson) {
    assert.deepEqual(await p.read("useProposal", { multisig: FIXTURE_MULTISIG, index: proposal.index }, context()), proposal);
  }
  assert.deepEqual(await p.read("useIntel", fixtureParams.useIntel, context()), findingsJson.filter(f => f.code === "UNKNOWN_PROGRAM"));
});

test("parameters select vault, venue, mint, range and recorded spend without numeric money", async () => {
  const p = createFixtureProvider();
  const balances = await p.read("useBalances", { multisig: FIXTURE_MULTISIG, vaultIndex: 1 }, context());
  assert.equal(balances.length, 2);
  assert.ok(balances.every(b => b.vaultIndex === 1 && typeof b.amount === "string" && typeof b.valueUsd === "string"));
  assert.ok((await p.read("useVenueMarkets", { venue: "jupiter" }, context())).every(m => m.venue === "jupiter"));
  const prices = await p.read("usePrices", { mints: [FIXTURE_USDC, FIXTURE_USDC, "missing"] }, context());
  assert.deepEqual(Object.keys(prices), [FIXTURE_USDC]);
  assert.equal(prices[FIXTURE_USDC]!.value, "1");
  assert.ok(prices[FIXTURE_USDC]!.endpoint);
  assert.deepEqual(await p.read("usePrices", { mints: [] }, context()), {});
  const day = await p.read("usePriceHistory", { mint: "SOL", range: "1D" }, context());
  const year = await p.read("usePriceHistory", { mint: "SOL", range: "1Y" }, context());
  assert.ok(year[0]!.t < day[0]!.t);
  for (const hook of ["useOverview", "useRisk"] as const) {
    const value = await p.read(hook, { multisig: FIXTURE_MULTISIG, monthlySpendUsd: "2000" }, context());
    assert.equal(value.monthlySpendUsd, "2000");
    assert.equal(value.runwayMonths, "7.615");
    assert.equal((await p.read(hook, { multisig: FIXTURE_MULTISIG, monthlySpendUsd: "0" }, context())).runwayMonths, undefined);
    await assert.rejects(p.read(hook, { multisig: FIXTURE_MULTISIG, monthlySpendUsd: "123" }, context()), { code: "UNAVAILABLE" });
  }
});

test("unknown squadron, proposal and vault fail; absent optional data stays absent", async () => {
  const p = createFixtureProvider();
  for (const name of ["useSquadron", "useOverview", "useBalances", "useProposals", "usePositions", "useRisk", "useHealth"] as const) {
    await assert.rejects(p.read(name, { multisig: "11111111111111111111111111111111" }, context()), { name: "FixtureDataError", code: "NOT_FOUND" });
  }
  for (const name of ["useProposal", "useSettlement", "useIntel"] as const) {
    await assert.rejects(p.read(name, { multisig: FIXTURE_MULTISIG, index: "9007199254740993" }, context()), FixtureDataError);
  }
  await assert.rejects(p.read("useBalances", { multisig: FIXTURE_MULTISIG, vaultIndex: 255 }, context()), { code: "NOT_FOUND" });
  await assert.rejects(p.read("useVenueStatus", { venue: "jupiter", vault: FIXTURE_MULTISIG }, context()), { code: "NOT_FOUND" });
  assert.equal(await p.read("useSettlement", { multisig: FIXTURE_MULTISIG, index: "6" }, context()), null);
  assert.deepEqual(await p.read("usePools", { mint: "missing" }, context()), []);
  assert.deepEqual(await p.read("useIntel", { multisig: FIXTURE_MULTISIG, index: "1" }, context()), []);
  await assert.rejects(p.read("usePriceHistory", { mint: "missing", range: "1D" }, context()), { code: "UNAVAILABLE" });
  assert.deepEqual(await p.read("useCallLog", {}, context()), []);
});

test("injected settlement scenarios, large integer indexes and mismatches survive verbatim", async () => {
  const data = createFixtureData();
  const index = "9007199254740993";
  data.proposals[0]!.index = index;
  data.proposals[0]!.read.match = false;
  data.settlements[index] = { state: "refunded", reason: "Price moved outside the limit" };
  const p = createFixtureProvider(data);
  assert.equal((await p.read("useProposal", { multisig: FIXTURE_MULTISIG, index }, context())).read.match, false);
  assert.deepEqual(await p.read("useSettlement", { multisig: FIXTURE_MULTISIG, index }, context()), data.settlements[index]);
  for (const settlement of [
    { state: "pending", request: FIXTURE_MULTISIG, expiresAt: 1796385645000 },
    { state: "refundPending", request: FIXTURE_MULTISIG },
    { state: "failed", code: "PRICE_BAND", retryable: true },
  ] as const) {
    data.settlements[index] = settlement;
    assert.deepEqual(await createFixtureProvider(data).read("useSettlement", { multisig: FIXTURE_MULTISIG, index }, context()), settlement);
  }
});

test("reads and provider instances do not share mutable fixture objects", async () => {
  const input = createFixtureData();
  const p = createFixtureProvider(input);
  input.snapshot.members[0]!.vote = false;
  const first = await p.read("useSquadron", fixtureParams.useSquadron, context());
  first.members[0]!.vote = false;
  assert.equal((await p.read("useSquadron", fixtureParams.useSquadron, context())).members[0]!.vote, true);
  assert.equal((await createFixtureProvider().read("useSquadron", fixtureParams.useSquadron, context())).members[0]!.vote, true);
});

test("cancelled reads reject before returning fixture data", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(createFixtureProvider().read("useSquadron", fixtureParams.useSquadron, { signal: controller.signal }), { name: "AbortError" });
});
