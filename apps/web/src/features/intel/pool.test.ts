import assert from "node:assert/strict";
import test from "node:test";
import { checkMarket, checkPoolDepth } from "@opensquadron/intel";
import { isAddress } from "../../app/address.ts";
import { VERIFIED_USDC_MINT as U } from "../../data/live/tokens.ts";
import { PINNED_NOW as now } from "../proposals/tests/support.ts";
import { marketFindings } from "./marketChecks.ts";
import { chipSources, viewsOf } from "./model.ts";
import { DEEP, SMALL } from "./tests/poolData.ts";

const quote = { source: "cmc" as const, value: "130.00", observedAt: now - 4_000, stale: false };
const swap = { kind: "swap" as const, sell: { mint: "SOL", symbol: "SOL", decimals: 9 },
  buy: { mint: U, symbol: "USDC", decimals: 6 }, sellAmount: "1", minBuyAmount: "127.53", route: "Jupiter" };
const options = { now, maxAgeMs: 60_000, toleranceBps: 50 };
const context = { now, actions: [swap] };
const prices = { SOL: quote, [U]: { ...quote, value: "1" } };

test("the producer and local checks agree before the panel displays the reserve", () => {
  assert(isAddress(DEEP.pool) && isAddress(SMALL.pool));
  for (const pools of [[DEEP, SMALL], [SMALL, DEEP]]) {
    const input = { ...context, ...options, pools, prices, markets: [] };
    const original = structuredClone(input);
    const produced = checkMarket(input).find(f => f.check === "market.poolDepth")!;
    const local = marketFindings(input).find(f => f.check === produced.check);
    assert.deepEqual(local, produced);
    assert.equal(produced.verdict, "pass");
    assert.equal(produced.inputs.pool, DEEP.pool);
    assert.equal(produced.inputs.reserveUsd, DEEP.reserveUsd);
    assert.equal(produced.inputs.dex, DEEP.dex);
    assert.equal(produced.inputs.tradeUsd, "130");
    assert.deepEqual(input, original);
  }
});

test("the displayed reserve always names its own source and age", () => {
  for (const pools of [[DEEP, SMALL], [SMALL, DEEP]]) {
    const depth = checkPoolDepth(swap, quote, pools, options);
    const view = viewsOf([depth], context)[0]!;
    const row = view.inputs.find(r => r.value === "$100,000.00")!;
    assert.equal(row.reading?.source, DEEP.source);
    assert.equal(row.reading?.observedAt, DEEP.observedAt);
    assert.equal(row.reading?.stale, false);
    assert.equal(view.inputs.find(r => r.label === "Reference pool")?.value, `${DEEP.dex} pool ${DEEP.pool}`);
    assert.equal(view.inputs.find(r => r.label === "Trade at reference price")?.tag, undefined);
    assert.deepEqual(chipSources(view).map(r => r.source), [DEEP.source, quote.source]);
    assert.deepEqual(view.sources, depth.sources);
  }

  const depth = checkPoolDepth(swap, quote, [SMALL, DEEP], options);
  const selected = depth.sources.find(r => r.source === DEEP.source)!;
  for (const [sources, status] of [
    [[...depth.sources, { ...selected, source: SMALL.source }], "Ambiguous source"],
    [[quote, { ...selected, value: `${selected.value}-suffix` }], "Source unavailable"],
    [[quote, { ...selected, stale: true }], "Source unavailable"],
  ] as const) {
    const [view] = viewsOf([{ ...depth, sources: [...sources] }], context);
    assert.equal(view!.inputs.find(r => r.label === "Reference pool reserve")?.reading, undefined);
    assert.equal(view!.inputs.find(r => r.label === "Pool evidence")?.value, status);
    assert.deepEqual(chipSources(view!), [quote]);
  }

  const unpriced = checkPoolDepth(swap, undefined, [DEEP], options);
  const [view] = viewsOf([unpriced], context);
  assert.equal(view!.inputs.find(r => r.label === "Sell amount")?.value, "1.0000\u00a0SOL");
  assert.equal(view!.inputs.find(r => r.label === "Sell amount")?.tag, "decoded");
  assert.equal(view!.inputs.find(r => r.label === "Trade at reference price"), undefined);
  assert.deepEqual(chipSources(view!), []);
});
