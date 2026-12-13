import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding, Reading } from "@opensquadron/contracts";
import { checkMarket } from "@opensquadron/intel";
import { bpsText, panelRows, pct, signedPct, summarize, viewsOf } from "./model.ts";
import { loadTolerance, saveTolerance } from "./tolerance.ts";

const NOW = 1_796_385_604_000;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const read = (value: string, source: Reading<string>["source"], ageSec: number): Reading<string> => ({ value, source, observedAt: NOW - ageSec * 1000, stale: false });
const swap = (minBuyAmount: string) => ({
  kind: "swap" as const,
  sell: { mint: "SOL", symbol: "SOL", decimals: 9 },
  buy: { mint: USDC, symbol: "USDC", decimals: 6 },
  sellAmount: "1",
  minBuyAmount,
  route: "Jupiter",
});
const prices = { SOL: read("130", "cmc", 8), [USDC]: read("1", "cmc", 8) };
const run = (min: string, toleranceBps?: number): Finding[] => checkMarket({ actions: [swap(min)], prices, now: NOW, maxAgeMs: 60_000, ...(toleranceBps ? { toleranceBps } : {}) });
/** The price check alone: pool and provider checks need pools and a second provider, which these readings leave out. */
const views = (min: string, toleranceBps?: number) => viewsOf(run(min, toleranceBps).filter((f) => f.check === "market.swapMinimum"), { actions: [swap(min)], now: NOW });

test("a minimum 1.9% under the reference reads Stop with its number and the rule", () => {
  const v = views("127.53");
  const swapRow = v.find((x) => x.check === "market.swapMinimum")!;
  assert.equal(swapRow.verdict, "stop");
  assert.equal(swapRow.words, "1.9% under market");
  assert.equal(swapRow.figure, "−1.9%");
  assert.equal(swapRow.rule, "Stop above 0.50%");
  assert.equal(summarize(v).verdict, "stop");
  assert.equal(summarize(v).headline, "1.9% under market");
});

test("a minimum 0.1% under reads Pass", () => {
  const s = summarize(views("129.87"));
  assert.equal(s.verdict, "pass");
  assert.equal(s.headline, "0.1% under market");
});

test("the tolerance changes the verdict: 1.9% passes at 2.00% and stops at 1.00%", () => {
  assert.equal(summarize(views("127.53", 200)).verdict, "pass");
  assert.equal(summarize(views("127.53", 100)).verdict, "stop");
  assert.equal(views("127.53", 200).find((x) => x.check === "market.swapMinimum")!.rule, "Stop above 2.00%");
});

test("the panel keeps the market rows and every non-pass row, at most five", () => {
  const extra: Finding[] = ["program.unknown", "authority.change", "recipient.novelty", "treasury.share"].map((check) => ({ check, verdict: "review", title: check, inputs: {}, sources: [] }));
  const v = viewsOf([...run("127.53"), ...extra, { check: "payment.duplicate", verdict: "pass", title: "x", inputs: {}, sources: [] }], { actions: [swap("127.53")], now: NOW });
  const rows = panelRows(v);
  assert.equal(rows.length, 5);
  assert.ok(rows.slice(0, 3).every((r) => r.market));
  assert.ok(!rows.some((r) => r.check === "payment.duplicate"));
});

test("a proposal with no market check reads its count, and sections run market, proposal, data", () => {
  const f = (check: string, verdict: Finding["verdict"]): Finding => ({ check, verdict, title: check, inputs: {}, sources: [] });
  const v = viewsOf([f("endpoint.mismatch", "pass"), f("recipient.novelty", "pass"), f("data.stale", "pass")], { actions: [], now: NOW });
  assert.deepEqual(v.map((x) => x.section), ["proposal", "data", "data"]);
  assert.equal(summarize(v).headline, "3 of 3 passed");
});

test("a known proposer key is distinct from evidence of its role", () => {
  const role = (verdict: Finding["verdict"], creatorKind: string) => viewsOf([{
    check: "agent.configProposal", title: "Settings", verdict, inputs: { creator: USDC, creatorKind }, sources: [],
  }], { actions: [], now: NOW })[0]!;
  const former = role("review", "unknown");
  assert.equal(former.verdict, "review");
  assert.equal(former.title, "Settings change");
  assert.equal(former.words, "Proposer role unknown");
  assert.ok(former.inputs.some(row => row.label === "Proposed by" && row.value.startsWith("EPjF")));
  assert.equal(role("stop", "agent").words, "Agent wants a settings change");
  assert.equal(role("pass", "human").words, "No");
});

test("percentages never understate and keep two places at most", () => {
  assert.equal(pct("1.9000"), "1.9%");
  assert.equal(pct("2.0000"), "2%");
  assert.equal(pct("0.0401"), "0.05%");
  assert.equal(signedPct("-1.9"), "−1.9%");
  assert.equal(bpsText(50), "0.50%");
  assert.equal(bpsText(200), "2.00%");
});

test("a stale price reads as old, never as a gap", () => {
  const old = { ...prices, SOL: read("130", "cmc", 360) };
  const f = checkMarket({ actions: [swap("127.53")], prices: old, now: NOW, maxAgeMs: 60_000 });
  const row = viewsOf(f, { actions: [swap("127.53")], now: NOW }).find((x) => x.check === "market.swapMinimum")!;
  assert.equal(row.verdict, "review");
  assert.equal(row.words, "Price is old");
  assert.equal(row.figure, undefined);
});

test("the tolerance this device holds is one of the four presets, per squadron", () => {
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(loadTolerance(store, "a"), 50);
  saveTolerance(store, "a", 200);
  assert.equal(loadTolerance(store, "a"), 200);
  assert.equal(loadTolerance(store, "b"), 50);
  assert.throws(() => saveTolerance(store, "a", 75), RangeError);
  mem.set("opensquadron.tolerance.v1", "{not json");
  assert.equal(loadTolerance(store, "a"), 50);
});
