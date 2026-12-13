import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureData, FIXTURE_OBSERVED_AT as observedAt } from "../../data/fixture/index.ts";
import { actionHeading, amountLine, changeRows, kindWord, stripAmount } from "../../features/proposals/model.ts";
import { readFilters } from "../../features/proposals/inbox.ts";
import { isOrder, sizeTerms, venueTerms } from "../../features/proposals/venueTerms.ts";
import { estimate, FRESH_MS, nextExpiry, reference } from "./review.ts";

const now = observedAt + 4_000;
function example() {
  const { proposals, snapshot, overview, positions, markets } = createFixtureData();
  const p = proposals.find(p => p.index === "6")!;
  const a = p.actions.find(isOrder)!;
  const market = markets.find(m => m.venue === a.venue && m.symbol === "SOL")!;
  const portfolio = { reviewed: snapshot, positions, positionsAt: now, overview };
  const view = () => estimate(p, market.mark.value, portfolio, now);
  return { p, a, portfolio, market, view, line: overview.exposure[0]!, position: positions[0]! };
}

test("fresh matching short close adds base units, and the earliest source time expires on an idle page", () => {
  const { a, market, view, portfolio } = example();
  assert.deepEqual(view(), { before: "3.43", after: "5.18", asset: "SOL", liquidation: "205.30" });
  market.mark.sourceAt = observedAt - 700;
  const expires = observedAt - 700 + FRESH_MS + 1;
  const r = reference(a, [market], now);
  assert.equal(r.mark, "138.20");
  assert.equal(nextExpiry(r.source, portfolio, now), expires);
  assert.equal(reference(a, [market], expires - 1).mark, r.mark);
  assert.equal(reference(a, [market], expires).mark, undefined);
});

test("a single active market must match venue, symbol, source, value and time", () => {
  const { market, a } = example();
  for (const group of [[], [market, market], [{ ...market, active: false }], [{ ...market, symbol: "ETH" as const }],
    [{ ...market, venue: "phoenix" as const }]]) assert.ok(reference(a, group, now).reason);
  for (const change of [{ source: "oracle" }, { source: "pyth" }, { slot: 0 }, { observedAt: now + 1 },
    { sourceAt: observedAt + 1 }, { sourceAt: undefined }, { sourceAt: 0 }, { stale: true }, { value: "0" },
    { value: "NaN" }, { value: "0.0" }, { value: "1e8" }, { value: 138.2 }, { value: "-25" }]) {
    const m = structuredClone(market);
    Object.assign(m.mark, change);
    assert.equal(reference(a, [m], now).mark, undefined);
  }
  assert.equal(reference(a, [market], now, observedAt - 1).mark, undefined);
  const phoenix = { ...market, venue: "phoenix" as const, mark: { ...market.mark, source: "chain" as const } };
  delete phoenix.mark.sourceAt;
  assert.equal(reference({ ...a, venue: "phoenix" }, [phoenix], now).mark, "138.20");
  delete phoenix.mark.slot;
  assert.ok(reference({ ...a, venue: "phoenix" }, [phoenix], now).reason);
});

test("aggregate units come from tracked assets and positions, never a blended dollar amount divided by the venue price", () => {
  const { portfolio, line, view } = example();
  const spot = portfolio.overview.balances[0]!;
  spot.price!.value = "130";
  spot.valueUsd = line.spotUsd = "910";
  line.netUsd = "416.626";
  line.grossUsd = "1403.374";
  assert.deepEqual(view(), { before: "3.43", after: "5.18", asset: "SOL", liquidation: "205.30" });
  spot.amount = "1000000000";
  spot.valueUsd = line.spotUsd = "130";
  line.netUsd = "-363.374";
  line.grossUsd = "623.374";
  assert.deepEqual(view(), { before: "-2.57", after: "-0.82", asset: "SOL", liquidation: "205.30" });
});

test("long opens and closes and short opens respect the side and never infer a zero liquidation price", () => {
  const { a, view, position, line } = example();
  a.kind = "perp.open";
  position.liquidationPrice = "0";
  assert.deepEqual(view(), { before: "3.43", after: "1.68", asset: "SOL" });
  a.side = position.side = "long";
  line.netUsd = "1441.426";
  line.perpUsd = "474.026";
  assert.deepEqual(view(), { before: "10.43", after: "12.18", asset: "SOL" });
  a.kind = "perp.close";
  assert.deepEqual(view(), { before: "10.43", after: "8.68", asset: "SOL" });
});

test("one Phoenix trader can hold several markets, only the exact matching leg supplies liquidation", () => {
  const { a, view, position, portfolio } = example();
  a.venue = position.venue = "phoenix";
  const btc = { ...position, symbol: "BTC", side: "long" as const, liquidationPrice: "98000" };
  portfolio.positions.unshift(btc);
  assert.deepEqual(view(), { before: "3.43", after: "5.18", asset: "SOL", liquidation: "205.30" });
  portfolio.positions.unshift({ ...position });
  assert.ok("reason" in view());
});

test("disagreement, missing provenance, switched vaults, incomplete close, stale reads or other instructions remove the estimate", () => {
  const controls: ((input: ReturnType<typeof example>) => void)[] = [
    ({ p }) => { p.read.match = false; }, ({ p }) => { p.stale = true; },
    ({ p }) => { p.vaultIndex = 1; }, ({ p }) => { p.status = "executed"; }, ({ p }) => { p.status = "rejected"; },
    ({ p }) => { p.status = "cancelled"; }, ({ p, a }) => { p.actions.push({ ...a }); },
    ({ a }) => { a.venue = "phoenix"; }, ({ a }) => { a.side = "long"; }, ({ a }) => { a.account = "other"; },
    ({ a }) => { delete a.sizeUsd; }, ({ a }) => { a.sizeUsd = "500"; }, ({ a }) => { a.sizeBase = "0"; },
    ({ a }) => { a.sizeBase = "0.01"; }, ({ position }) => { position.markPrice = "140"; },
    ({ position }) => { position.owner = "other"; }, ({ line }) => { line.grossUsd = "0"; },
    ({ portfolio: x }) => { x.overview.snapshot = { ...x.overview.snapshot, transactionIndex: "9" }; },
    ({ portfolio: x }) => { x.positionsAt += 1; }, ({ portfolio: x }) => { x.positionsAt -= FRESH_MS + 1; },
    ({ portfolio: x }) => { x.overview.observedAt = now + 1; }, ({ portfolio: x }) => { x.overview.observedAt -= FRESH_MS; },
    ({ portfolio: x }) => { x.overview.balances[0]!.price!.stale = true; },
    ({ portfolio: x }) => { x.overview.balances[0]!.asset.decimals = 6; },
    ({ portfolio: x }) => { x.overview.balances[0]!.price!.value = "200"; },
    ({ portfolio: x }) => { x.overview.exposure.push(x.overview.exposure[0]!); },
    ({ portfolio: x }) => { x.overview.balances.push(x.overview.balances[0]!); },
    ({ portfolio: x }) => { x.positions.pop(); },
  ];
  for (const mutate of controls) {
    const input = example();
    mutate(input);
    assert.ok("reason" in input.view(), String(mutate));
  }
});

test("headers keep exact proposal units, and a balance diff cannot imply a keeper fill", () => {
  const { p, a, portfolio } = example();
  a.kind = "perp.open";
  a.sizeUsd = "14.970001";
  const asset = { ...portfolio.overview.balances[1]!.asset, symbol: "SOL" };
  a.collateral = { asset, amount: "5.000001" };
  assert.match(amountLine(p, "400")!, /^\$14\.970001 notional, 5\.000001\sUSDC collateral$/);
  assert.equal(amountLine(p, "400"), amountLine(p, "0.00001"));
  assert.deepEqual(changeRows(p, portfolio.reviewed), []);
  p.simulation!.diffs.push({ asset, account: p.creator, before: "5000001", after: "5000000" });
  const changes = changeRows(p, portfolio.reviewed);
  assert.equal(changes.length, 1);
  assert.match(changes[0]!.change, /^−0\.000001\sUSDC$/);
  assert.equal(changes[0]!.asset, "USDC");
  p.actions.push({ ...a, market: "BTC", sizeUsd: "17.123456" });
  assert.equal(actionHeading(p), "2 position orders");
  assert.equal(kindWord(p), "Multiple");
  assert.equal(readFilters(new URLSearchParams({ kind: kindWord(p) }), "active", true).kind, "Multiple");
  assert.equal(stripAmount(p), undefined);
  assert.equal(amountLine(p), "2 orders · SOL-PERP, BTC");
  p.actions.push({ kind: "unknown", programId: a.account, accounts: [], dataHex: "" });
  assert.match(actionHeading(p), /other actions/);
  assert.equal(amountLine(p), undefined);
});

test("base-only or unpriced terms keep their original units, and funding steps are never added together", () => {
  const { a, p, portfolio } = example();
  delete a.sizeUsd;
  assert.equal(amountLine(p, "1"), undefined);
  assert.equal(sizeTerms(a).notional, undefined);
  a.sizeBase = "0.000000001";
  assert.match(amountLine(p, "300")!, /^0\.000000001\sSOL short$/);
  const deposit = { kind: "perp.collateral" as const, direction: "deposit" as const, amount: "3.000001", asset: portfolio.overview.balances[1]!.asset,
    account: a.account, venue: "phoenix" as const };
  p.actions = [deposit, deposit];
  assert.equal(actionHeading(p), "2 collateral instructions");
  assert.equal(stripAmount(p), undefined);
  assert.equal(venueTerms(p.actions).movements.length, 2);
});
