import { test } from "node:test";
import assert from "node:assert/strict";
import type { PerpPosition, SquadronSnapshot } from "@opensquadron/contracts";
import { createVenueRegistry } from "@opensquadron/venues";
import { add, calculateTreasuryValuation, compare, sum } from "@opensquadron/risk";
import { createFixtureData, FIXTURE_OBSERVED_AT } from "../fixture/data.ts";
import { venueAccount, venueTotals } from "./equity.ts";
import { liveTreasuryProjection, liveVenueBalances } from "./startup.ts";
import { createLiveProvider } from "./provider.ts";
import { portfolio } from "./portfolio.ts";
import { context, LIVE_MULTISIG, LIVE_VAULT, testSource } from "./testsupport/source.ts";

const instant = FIXTURE_OBSERVED_AT;
const sample = createFixtureData();
const snap: SquadronSnapshot = { ...sample.snapshot, vaults: [{ index: 0, address: LIVE_VAULT }] };
const open = (fields: Partial<PerpPosition> = {}): PerpPosition => ({
  ...sample.positions.find(p => p.venue === "jupiter")!, owner: LIVE_VAULT,
  collateralUsd: "20", unrealizedPnlUsd: "5", closeFeeUsd: "0.1", pending: { state: "filled" },
  ...fields,
});
const params = { multisig: LIVE_MULTISIG };

test("net equity preserves losses and precision with explicit fees or a reported value", () => {
  const signed = "-0.000001";
  for (const p of [
    open({ accruedFeesUsd: "25.000001" }), open({ equityUsd: signed }),
    open({ equityUsd: signed, accruedFeesUsd: "25.000001" }),
  ]) {
    assert.equal(venueAccount([p])?.equity, signed);
    const [row] = liveVenueBalances(snap, [p], instant, "https://rpc.example/path?token=private");
    assert.equal(row!.valueUsd, signed);
    assert.equal(row!.amount, "0");
    assert.equal(row!.price?.endpoint, "https://rpc.example");
  }
  const exact = open({ equityUsd: "9007199254.740993" });
  assert.equal(liveVenueBalances(snap, [exact], instant, "https://rpc.example")[0]?.amount, "9007199254740993");
});

test("missing fees without equity, invalid marks, inconsistent accounts and pending rows cannot produce NAV", () => {
  const full = open({ accruedFeesUsd: "2", equityUsd: "23" });
  for (const rows of [
    [open()], [full, full], [{ ...full, markPrice: "0" }], [{ ...full, accruedFeesUsd: "-1" }],
    [{ ...full, equityUsd: "25" }], [{ ...full, owner: LIVE_MULTISIG }],
    [{ ...full, pending: { state: "pending", request: LIVE_VAULT, expiresAt: instant + 1000 } }],
  ] satisfies PerpPosition[][]) assert.throws(() => liveVenueBalances(snap, rows, instant, "https://rpc.example"));
});

test("one Phoenix trader accounts for funding credits, collateral and equity once, even when funded entirely at the venue", () => {
  const p = open({ venue: "phoenix", symbol: "SOL", side: "short", equityUsd: "25", accruedFeesUsd: "-1", notionalUsd: "50" });
  const b = { ...p, symbol: "BTC", side: "long" as const, unrealizedPnlUsd: "1", accruedFeesUsd: "2" };
  const positions = [p, b];
  assert.deepEqual(venueTotals(positions), { equity: "25", collateral: "20" });
  assert.equal(venueTotals([p, { ...b, equityUsd: "26" }]), null);
  const balances = liveVenueBalances(snap, positions, instant, "https://rpc.example");
  const input = { snapshot: snap, balances, positions, pendingCount: 0, now: instant };
  const { overview, risk } = portfolio(input, liveTreasuryProjection(input));
  assert.equal(overview.navUsd, "25");
  assert.equal(risk.heldAtVenuesUsd, "25");
  assert.equal(risk.marginUsePct, "80");
  assert.equal(risk.liquidReservesUsd, "0");
  assert.equal(risk.leverage, "4");
  assert.deepEqual(risk.exposure.map(e => [e.asset, e.netUsd, e.navSharePct]), [["BTC", "50", "200"], ["SOL", "-50", "-200"]]);
});

function evidenceProvider(input: { sourceAt?: number; failed?: boolean; incomplete?: boolean } = {}) {
  const bank = testSource();
  const venue = {
    ...bank.venue,
    async positions() { throw new Error("Fallback read would lose fee and oracle evidence"); },
    async positionsWithEvidence(_context: unknown, vault: string) {
      if (input.failed) throw new Error("Venue read failed");
      const positions = vault === LIVE_VAULT ? [open({ accruedFeesUsd: "3", equityUsd: "22" })] : [];
      return { positions, observedAt: instant - 1, ...(input.sourceAt === undefined ? {} : { sourceAt: input.sourceAt }) };
    },
  };
  return createLiveProvider({
    ...bank.options,
    venues: createVenueRegistry({ venues: [venue], readGateFile: async () => null }),
    venueBalances: async (snapshot, _, read) => input.incomplete ? [] :
      liveVenueBalances(snapshot, read!.positions, read!.now, read!.rpc.endpoint, read!.times),
    treasury: async input => liveTreasuryProjection(input),
  });
}

test("raw holdings and a signed margin loss match the shared treasury projection down to the final digit", async () => {
  const holding = {
    holder: "vault" as const, owner: LIVE_VAULT, vaultIndex: 0, asset: { mint: "SOL", decimals: 9 }, amount: "1000000001",
    price: { value: "130.12345678", source: "pyth" as const, observedAt: instant, stale: false }, valueUsd: "130.12345691012345678",
  };
  const positions = [open({ symbol: "SOL", accruedFeesUsd: "25.000001", equityUsd: "-0.000001" })];
  const [loss] = liveVenueBalances(snap, positions, instant, "https://rpc.example");
  assert.ok(loss);
  const input = { snapshot: snap, balances: [holding, loss], positions, pendingCount: 0, now: instant };
  const treasury = liveTreasuryProjection(input);
  const { overview, risk } = portfolio(input, treasury);
  const shared = calculateTreasuryValuation(snap, [holding], positions, instant);
  assert.equal(overview.navUsd, "130.12345591012345678");
  assert.equal(risk.navUsd, shared.navUsd);
  assert.equal(risk.heldAtVenuesUsd, shared.heldAtVenuesUsd);
  assert.deepEqual(overview.exposure, shared.exposure);
  assert.deepEqual(risk.exposure, shared.exposure);
  assert.equal(overview.liquidReservesUsd, "0");
  for (const balances of [
    [{ ...holding, amount: "1000000000" }, loss],
    [{ ...holding, owner: LIVE_MULTISIG }, loss],
    [holding, { ...loss, valueUsd: "0" }],
    [holding, { ...loss, vaultIndex: 2 }],
    [holding, loss, loss],
    [holding],
  ]) {
    assert.throws(() => portfolio({ ...input, balances }, treasury), { code: "UNAVAILABLE" });
  }
});

test("a quote usable for the price chart can be too old for a treasury valuation", async () => {
  const { options } = testSource();
  const provider = createLiveProvider({ ...options, market: { async prices(mints) {
    const prices = await options.market!.prices(mints);
    return { ...prices, SOL: { ...prices.SOL!, source: "coingecko", observedAt: instant, sourceAt: instant - 60001 } };
  } } });
  assert.equal((await provider.read("useBalances", params, context())).find(b => b.asset.mint === "SOL")?.amount, "1000000001");
  await assert.rejects(provider.read("useOverview", params, context()), { code: "UNAVAILABLE" });
  await assert.rejects(provider.read("useRisk", params, context()), { code: "UNAVAILABLE" });
});

test("verified positions, holdings, exposure and risk agree with and without published mark time", async () => {
  for (const sourceAt of [instant - 40_000, undefined]) {
    const provider = evidenceProvider({ sourceAt });
    const overview = await provider.read("useOverview", params, context());
    const risk = await provider.read("useRisk", params, context());
    const holdings = overview.balances.filter(b => b.holder === "vault");
    const venue = overview.balances.find(b => b.holder === "jupiter")!;
    assert.equal(venue.valueUsd, "22");
    assert.equal(venue.price!.observedAt, instant - 1);
    assert.equal(venue.price!.sourceAt, sourceAt);
    assert.equal(overview.navUsd, add(sum(holdings.map(b => b.valueUsd!)), "22"));
    assert.equal(risk.heldAtVenuesUsd, "22");
    assert.equal(risk.navUsd, overview.navUsd);
    assert.deepEqual(risk.exposure, overview.exposure);
    assert.equal(risk.exposure.find(r => r.asset === "USDC")?.spotUsd, risk.liquidReservesUsd);
    assert.ok(compare(risk.navUsd, risk.liquidReservesUsd) > 0);
  }
});

test("stale or future oracle marks, incomplete equity, and venue read failures never become zero exposure", async () => {
  for (const opts of [{ sourceAt: instant - 60_001 }, { sourceAt: instant + 1 }, { failed: true }, { incomplete: true }]) {
    const provider = evidenceProvider(opts);
    for (const method of ["useOverview", "useRisk"] as const) await assert.rejects(provider.read(method, params, context()));
    assert.ok((await provider.read("useBalances", params, context())).length);
  }
});

test("expired prices hide valuations but on-chain quantities remain available", async () => {
  for (const change of [{ sourceAt: instant + 1 }, { observedAt: instant + 1 }, { sourceAt: instant - 120_001 }, { value: "0" }]) {
    const { options } = testSource();
    const provider = createLiveProvider({
      ...options, market: { async prices(mints) {
        const prices = await options.market!.prices(mints);
        return { ...prices, SOL: { ...prices.SOL!, ...change } };
      } },
    });
    const balances = await provider.read("useBalances", params, context());
    const sol = balances.find(b => b.asset.mint === "SOL")!;
    assert.equal(sol.amount, "1000000001");
    assert.equal(sol.price?.stale, true);
    assert.equal(sol.valueUsd, undefined);
    await assert.rejects(provider.read("useOverview", params, context()), { code: "UNAVAILABLE" });
  }
});
