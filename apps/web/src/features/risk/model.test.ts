import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExposureLine } from "@opensquadron/contracts";
import { calculateStress } from "@opensquadron/risk";
import { percent, usd } from "@opensquadron/ui-web";
import { createFixtureData } from "../../data/fixture/index.ts";
import { comparePrice } from "../../data/market/prices.ts";
import { solRate, valuationCoverage } from "./model.ts";
import { barScale, exposureRows, geometry, metrics, oneDecimal, parseSpend, runwayMonths, scenarioLabel, slug, stressRows } from "./model.ts";

const risk = createFixtureData().risk;

test("the stress rows are the report's, formatted: they equal the risk output for the fixture", () => {
  const computed = calculateStress(risk.navUsd, risk.exposure, risk.stress.map(({ scenario, moves }) => ({ scenario, moves })));
  const shown = stressRows(risk);
  assert.equal(shown.length, computed.length);
  computed.forEach((c, i) => {
    assert.equal(shown[i]?.navAfter, usd(c.navUsd, "halfEven"));
    assert.equal(shown[i]?.change, usd(c.changeUsd, "halfEven", "always"));
    assert.equal(shown[i]?.changePct, percent(c.changePct, 2, "halfEven", "always"));
  });
});

test("scenario labels read as the asset and its move", () => {
  assert.equal(scenarioLabel({ scenario: "x", moves: { SOL: "-30" }, navUsd: "1", changeUsd: "0", changePct: "0" }), "SOL −30%");
  assert.equal(scenarioLabel({ scenario: "x", moves: { SOL: "10" }, navUsd: "1", changeUsd: "0", changePct: "0" }), "SOL +10%");
  assert.equal(scenarioLabel({ scenario: "Rates up", moves: { SOL: "-5", BTC: "-3" }, navUsd: "1", changeUsd: "0", changePct: "0" }), "Rates up");
  assert.equal(slug("SOL falls 10%"), "sol-falls-10");
});

test("spend accepts dollars and cents only", () => {
  assert.equal(parseSpend("1900"), "1900");
  assert.equal(parseSpend("$1,900.50"), "1900.5");
  assert.equal(parseSpend("40.555"), null);
  assert.equal(parseSpend("4x0"), null);
  assert.equal(parseSpend("-5"), null);
  assert.equal(parseSpend("007"), null);
  assert.equal(parseSpend("1,,9"), null);
  assert.equal(parseSpend("1,90"), null);
});

test("an unpriced vault row and an expired quote are not current, even when another vault has a price", () => {
  const balances = createFixtureData().overview.balances;
  const base = balances[0]!;
  const now = base.price!.observedAt;
  const { price: _p, valueUsd: _v, ...unknown } = base;
  const coverage = valuationCoverage([...balances, unknown], now);
  assert.deepEqual([...coverage.missing], ["SOL"]);
  assert.equal(coverage.valued, true);
  assert.equal(coverage.old.size, 0);
  assert.equal(valuationCoverage(balances, now + 60_001).old.size, 2);
  assert.equal(valuationCoverage([{ ...unknown, amount: "0" }], now).missing.size, 0);
  const old = valuationCoverage([{ ...base, price: { ...base.price!, stale: true } }], now);
  assert.equal(old.missing.size, 0);
  assert.equal(old.old.has("SOL"), true);
});

test("a direct current quote is required for SOL units, without a gap", () => {
  const price = createFixtureData().prices.SOL!;
  const now = price.observedAt;
  const other = { ...price, value: "163", source: "coingecko" as const };
  const check = comparePrice("SOL", { primary: price }, now);
  assert.equal(solRate(price, check, now), price.value);
  assert.equal(solRate(price, check, now + 60_001), null);
  assert.equal(solRate(price, comparePrice("SOL", { primary: price, observed: [other] }, now), now), null);
  assert.equal(solRate(undefined, comparePrice("SOL", { observed: [other] }, now), now), null);
  assert.equal(solRate({ ...price, value: "0" }, check, now), null);
});

test("runway is reserves over spend, rounded down", () => {
  assert.equal(runwayMonths("15230", "1999.99")?.startsWith("7.615"), true);
  assert.equal(oneDecimal("7.6150"), "7.6");
  assert.equal(oneDecimal("7.99"), "7.9");
  assert.equal(runwayMonths("15230", "0"), undefined);
  assert.equal(runwayMonths("15230", undefined), undefined);
  assert.equal(metrics(risk, undefined).runway.value, "—");
  assert.equal(metrics(risk, "1900").runway.value, "8.0 months");
  assert.equal(metrics(risk, "1900").runway.caption, "at $1,900.00 a month");
});

test("one scale for every asset; the marker sits at net over scale", () => {
  const lines: ExposureLine[] = [
    { asset: "SOL", spotUsd: "1000", perpUsd: "-500", netUsd: "500", grossUsd: "1500", navSharePct: "3" },
    { asset: "BTC", spotUsd: "200", perpUsd: "0", netUsd: "200", grossUsd: "200", navSharePct: "1" },
  ];
  assert.equal(barScale(lines), "1000");
  const sol = geometry(lines[0]!, "1000");
  assert.deepEqual(sol.spot, { left: "50", width: "50" });
  assert.deepEqual(sol.perp, { left: "25", width: "25" });
  assert.equal(sol.net, "75");
  const btc = geometry(lines[1]!, "1000");
  assert.equal(btc.net, "60");
});

test("a perp leg on the same side stacks after the spot leg", () => {
  const l: ExposureLine = { asset: "SOL", spotUsd: "100", perpUsd: "100", netUsd: "200", grossUsd: "200", navSharePct: "1" };
  const g = geometry(l, barScale([l]));
  assert.deepEqual(g.spot, { left: "50", width: "25" });
  assert.deepEqual(g.perp, { left: "75", width: "25" });
  assert.equal(g.net, "100");
});

test("net is shown with gross; only assets with a market and spot can be hedged", () => {
  const rows = exposureRows(risk.exposure, new Set(["SOL"]), "138.20", risk.navUsd);
  assert.equal(rows[0]?.net, "+$474.03");
  assert.equal(rows[0]?.gross, "$1,460.77");
  assert.equal(rows[0]?.units, "3.4300 SOL");
  assert.equal(rows[0]?.netSharePct, "2.86");
  assert.equal(rows[0]?.spotSharePct, "5.83");
  assert.equal(rows[0]?.canHedge, true);
  assert.equal(exposureRows(risk.exposure, new Set(), "138.20")[0]?.canHedge, false);
  assert.equal(exposureRows(risk.exposure, new Set(["SOL"]), null)[0]?.units, undefined);
});
