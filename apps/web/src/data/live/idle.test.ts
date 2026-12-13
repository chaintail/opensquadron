import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address, ValuedBalance } from "@opensquadron/contracts";
import { add, type IdleVenueEquity } from "@opensquadron/risk";
import { createVenueRegistry } from "@opensquadron/venues";
import { createPhoenixVenue, phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { makeChainCtx, makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { readVenueAccounts } from "../api/windows.ts";
import { FIXTURE_OBSERVED_AT as now } from "../fixture/data.ts";
import { idleBalances } from "./idle.ts";
import { treasuryValue } from "./portfolio.ts";
import { createLiveProvider } from "./provider.ts";
import { liveTreasuryProjection, liveVenueBalances } from "./startup.ts";
import { context, LIVE_MULTISIG as multisig, LIVE_VAULT as owner, testSource } from "./testsupport/source.ts";

const params = { multisig };
const account = phoenixTraderAddress(owner, 0, 0);

/** Exercise the actual gateway, paired Phoenix adapter and holdings reader together. */
function traderSource(lots: bigint | null, legs = 0, slot?: number, verifiedMatch = true) {
  const { options } = testSource();
  const phoenix = createPhoenixVenue();
  let reads = 0;
  const venue = {
    ...phoenix,
    async positionsWithEvidence(_context: unknown, vault: Address) {
      const trader = lots === null || vault !== owner ? null : makeTraderAccount({
        address: account, authority: vault, collateralQuoteLots: lots, slot,
        positions: Array.from({ length: legs }, (_, i) => ({
          assetId: 1 + i, baseLotPosition: -2n, virtualQuoteLotPosition: 1_360_000n, cumulativeFundingSnapshot: 0n,
        })),
      });
      if (vault === owner) reads++;
      const c = makeChainCtx({ vault, trader, verifiedMatch });
      return phoenix.positionsWithEvidence({ ...c, now }, vault);
    },
  };
  return { count: () => reads, data: createLiveProvider({
    ...options,
    venues: createVenueRegistry({ venues: [venue], readGateFile: async () => null }),
    venueBalances: async (snapshot, _, read) =>
      liveVenueBalances(snapshot, read!.positions, read!.now, read!.rpc.endpoint, read!.times),
    treasury: async input => liveTreasuryProjection(input),
  }) };
}

test("a paired flat Phoenix account changes NAV and venue holdings, never vault cash, reserves, or open legs", async () => {
  const baseline = await traderSource(null).data.read("useOverview", params, context());
  for (const [lots, amount, value] of [
    [50_000_000n, "50000000", "50"], [1n, "1", "0.000001"], [-1n, "0", "-0.000001"],
  ] as const) {
    const { data, count } = traderSource(lots);
    const observed = await readVenueAccounts(data, multisig, context().signal);
    assert.equal(count(), 1);
    assert.deepEqual(observed.positions, []);
    assert.equal(observed.idle.length, 1);
    const b = observed.idle[0]!;
    assert.equal(b.holder, "phoenix");
    assert.equal(b.owner, owner);
    assert.equal(b.vaultIndex, 0);
    assert.equal(b.amount, amount);
    assert.equal(b.valueUsd, value);
    assert.equal(b.price!.observedAt, now);
    assert.equal(b.price!.endpoint, "https://rpc-a.test");
    const direct = await data.read("useBalances", params, context());
    assert.ok(direct.length && direct.every(row => row.holder === "vault"));
    const overview = await data.read("useOverview", params, context());
    assert.equal(count(), 2);
    assert.equal(overview.navUsd, add(baseline.navUsd, value));
    assert.equal(overview.liquidReservesUsd, baseline.liquidReservesUsd);
    assert.equal(overview.balances.filter(row => row.holder === "phoenix").length, 1);
    const risk = await data.read("useRisk", params, context());
    assert.equal(risk.navUsd, overview.navUsd);
    assert.equal(risk.heldAtVenuesUsd, value);
    assert.equal(risk.liquidReservesUsd, baseline.liquidReservesUsd);
  }
});

test("no trader or zero equity produces no row, and two open legs count only the active trader", async () => {
  for (const lots of [null, 0n]) {
    const read = await readVenueAccounts(traderSource(lots).data, multisig, context().signal);
    assert.deepEqual(read, { positions: [], idle: [] });
  }
  const { data } = traderSource(50_000_000n, 2);
  const { positions, idle } = await readVenueAccounts(data, multisig, context().signal);
  assert.equal(positions.length, 2);
  assert.deepEqual(idle, []);
  const overview = await data.read("useOverview", params, context());
  const [expected] = liveVenueBalances(overview.snapshot, positions, now, "https://rpc-a.test");
  const rows = overview.balances.filter(b => b.holder === "phoenix");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.valueUsd, expected!.valueUsd);
  const baseline = await traderSource(null).data.read("useOverview", params, context());
  assert.equal(overview.navUsd, add(baseline.navUsd, expected!.valueUsd!));
});

test("older and mismatched account observations cannot feed the Assets view or NAV", async () => {
  for (const { data } of [traderSource(1n, 0, 99), traderSource(1n, 0, 101, false)]) {
    await assert.rejects(readVenueAccounts(data, multisig, context().signal));
    await assert.rejects(data.read("useOverview", params, context()));
  }
});

test("a reported margin row must exactly match one canonical account observation", async () => {
  const { snapshot } = await traderSource(null).data.read("useOverview", params, context());
  const trader: IdleVenueEquity = {
    venue: "phoenix", owner, account, amount: "50000000", valueUsd: "50", observedAt: now, slot: 101,
  };
  const materialize = (...rows: IdleVenueEquity[]) =>
    idleBalances(snapshot, [], rows, now, "https://rpc-a.test/path?key=ignored");
  const [b] = materialize(trader) as [ValuedBalance];
  assert.equal(b.price!.endpoint, "https://rpc-a.test");
  assert.throws(() => materialize(trader, trader));
  assert.throws(() => materialize({ ...trader, account: multisig }));
  assert.throws(() => materialize({ ...trader, observedAt: now - 60001 }));
  const value = (balances: ValuedBalance[], idleEquity = [trader]) =>
    treasuryValue({ snapshot, balances, positions: [], idleEquity, now, pendingCount: 0 });
  assert.equal(value([b]).navUsd, "50");
  assert.throws(() => value([b], []));
  assert.throws(() => value([b], [trader, trader]));
  for (const rows of [[], [b, b], [{ ...b, amount: "1" }], [{ ...b, valueUsd: "0" }],
    [{ ...b, price: { ...b.price!, slot: 103 } }], [{ ...b, asset: { ...b.asset, decimals: 9 } }]]) {
    assert.throws(() => value(rows));
  }
});
