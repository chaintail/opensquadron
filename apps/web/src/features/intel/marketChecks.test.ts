import assert from "node:assert/strict";
import { test } from "node:test";
import { VERIFIED_USDC_MINT as U } from "../../data/live/tokens.ts";
import { comparePrice } from "../../data/market/prices.ts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { isPerp, marketFindings, mergeMarketFindings } from "./marketChecks.ts";
import { viewsOf } from "./model.ts";
import { needsPriceAck, priceGate, samePriceRisk } from "./priceGate.ts";

const now = 1_796_385_604_000;
const read = (value: string, observedAt = now) => ({ value, source: "cmc" as const, observedAt, stale: false });
const swap = (minBuyAmount = "127.53") => ({
  kind: "swap" as const, sell: { mint: "SOL", symbol: "BAD", decimals: 9 },
  buy: { mint: U, symbol: "SOL", decimals: 6 }, sellAmount: "1", minBuyAmount, route: "Jupiter",
});
const input = { prices: { SOL: read("130"), [U]: read("1") }, markets: [], toleranceBps: 50, actions: [swap()], now };

test("acknowledgement follows exact primary prices and the user's local tolerance", () => {
  const gate = priceGate(input);
  assert.equal(gate.state, "stop");
  assert.equal(needsPriceAck(gate), true);
  assert.equal(priceGate({ ...input, toleranceBps: 200 }).state, "pass");
  assert.equal(priceGate({ ...input, actions: [swap("129.87")] }).state, "pass");
  assert.equal(priceGate({ ...input, actions: [] }).state, "none");
  assert.equal(priceGate(input, true).state, "pending");
  assert.equal(samePriceRisk(gate, priceGate({ ...input, prices: { ...input.prices, SOL: read("131") } })), false);
  assert.equal(samePriceRisk(gate, priceGate(input)), true);
});

test("a failed, missing, future or stale read requires review even when another source looks current", () => {
  const pass = { ...input, actions: [swap("129.87")] };
  for (const changed of [{ ...pass, now: now + 60_001 }, { ...pass, now: now - 1 }, { ...pass, prices: {} }]) {
    const gate = priceGate(changed);
    assert.equal(gate.state, "review");
    assert.equal(samePriceRisk(priceGate(pass), gate), false);
  }
  assert.equal(priceGate(pass, false, true).state, "review");
  assert.equal(priceGate(input, false, true).state, "stop");
});

test("a failed or unrelated read cannot erase an earlier stop", () => {
  const earlier = marketFindings(input);
  const stale = marketFindings({ ...input, prices: {} });
  assert.ok(mergeMarketFindings(earlier, stale).some(f => f.verdict === "stop"));
  const newTolerance = marketFindings({ ...input, toleranceBps: 200 });
  assert.equal(mergeMarketFindings(earlier, newTolerance).some(f => f.verdict === "stop"), false);
  const broken = { ...swap(), sellAmount: "broken" };
  const mixed = marketFindings({ ...input, actions: [broken, swap()] });
  assert.ok(mixed.some(f => f.verdict === "stop" && f.inputs.action === "1"));
  assert.ok(mixed.some(f => f.verdict === "review" && f.inputs.action === "0"));
});

test("asymmetric readings retain exact mint identity and a verified gap never adjusts the minimum", () => {
  const check = comparePrice("SOL", { primary: read("130"), observed: [{ ...read("120"), source: "coingecko" }] }, now);
  const results = marketFindings({ ...input, checks: { SOL: check } });
  assert.equal(results[0]!.inputs.underReferencePct, "1.9");
  assert.equal(results[2]!.inputs.widestBps, "770");
  assert.equal(results[2]!.verdict, "review");
  const row = viewsOf(results, { actions: input.actions, now })[0]!;
  assert.deepEqual(row.inputs.slice(0, 3).map(r => r.label), ["CMC SOL price", "Coingecko SOL price", "CMC USDC price"]);
});

test("a venue match is exact and ambiguous markets never generate a pass", () => {
  const data = createFixtureData();
  const perp = data.proposals.find(p => p.index === "6")!.actions.find(isPerp)!;
  const market = data.markets.find(m => m.venue === perp.venue && m.symbol === "SOL")!;
  const inspect = (markets: typeof data.markets) => marketFindings({ ...input, markets, actions: [perp] })[0]!;
  assert.equal(inspect([{ ...market, venue: "phoenix" }]).verdict, "review");
  assert.equal(inspect([market, market]).verdict, "review");
  assert.equal(inspect([{ ...market, active: false }]).verdict, "review");
  assert.equal(inspect([market]).inputs.reason, undefined);
});

test("mismatched known mint decimals require a fresh review", () => {
  const trade = swap("129.87");
  trade.buy.decimals = 9;
  assert.equal(priceGate({ ...input, actions: [trade] }).state, "review");
});
