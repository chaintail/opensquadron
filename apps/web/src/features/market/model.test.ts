import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { CallLogEntry, ValuedBalance } from "@opensquadron/contracts";
import { VERIFIED_USDC_MINT as U, VERIFIED_USDT_MINT as T } from "../../data/live/tokens.ts";
import { ATTRIBUTION_LINE, ATTRIBUTION_URL } from "./attribution.ts";
import { assetRoute, endpointPath, chipText, dayChange, fearText, groups, heldAssets, logText, oldest, summaryReading, peg, priceText, shortMoney, statusText } from "./model.ts";

const NOW = 1_796_385_604_000;
const NB = " ";
const bal = (mint: string, symbol: string, valueUsd: string | undefined, extra: Partial<ValuedBalance> = {}): ValuedBalance => ({
  holder: "vault", vaultIndex: 0, owner: "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL", asset: { mint, symbol, decimals: 6 }, amount: "1", ...(valueUsd ? { valueUsd } : {}), ...extra,
});

const unknownMint = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
test("sort complete totals first and never label an unpriced or partly priced holding zero", () => {
  const rows = heldAssets([bal(U, "AAA", "10"), bal(T, "BBB", "900.5"), bal(U, "AAA", "5.25"), bal(unknownMint, "CCC", undefined), bal(U, "ZERO", "1", { amount: "0" })]);
  assert.deepEqual(rows.map((r) => [r.mint, r.valueUsd]), [[T, "900.5"], [U, "15.25"], [unknownMint, undefined]]);
  const [partial] = heldAssets([bal(U, "USDC", "10", { liquidityAdjustedUsd: "9" }), bal(U, "USDC", undefined)]);
  assert.equal(partial?.valueUsd, undefined);
  assert.equal(partial?.liquidityUsd, undefined);
});

test("a spoofed symbol cannot steal a stable label, route or price", () => {
  const rows = heldAssets([bal(U, "Untrusted", "100"), bal(unknownMint, "USDC", "1500", { liquidityAdjustedUsd: "1224" }), bal("constructor", "USDC", "0")]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.stable, true);
  assert.equal(rows[0]!.stable, false);
  assert.equal(rows[0]!.liquidityUsd, "1224");
  assert.deepEqual(rows.map(assetRoute), [unknownMint, "USDC"]);
});

test("old, incomplete and future day series never stand in for a day change", () => {
  for (const [start, end] of [[-5, 0], [-172_800_000, -86_400_000], [-86_400_000, 1]] as const)
    assert.equal(dayChange([{ t: NOW + start, price: "1" }, { t: NOW + end, price: "2" }], NOW), null);
  assert.equal(priceText("0.00000000001"), "<$0.000001");
});

test("private paths and old successful calls are never exposed as live", () => {
  assert.equal(endpointPath("https://priv.example/v3/tokens/" + U + "?secret"), "/v3/tokens/…");
  assert.equal(endpointPath("https://priv.example/secret/path"), "/…/…");
  assert.equal(endpointPath("NOT A URL"), "Private endpoint");
  assert.equal(groups([live("cmc", "/v2/quotes/latest", 500_000)], { readings: [] }, NOW)[0]?.status, "cached");
});

test("day change is exact and signed", () => {
  const up = dayChange([{ t: 2, price: "138.20" }, { t: 1, price: "134.95" }]);
  assert.deepEqual(up, { dir: 1, text: "+2.4%" });
  assert.deepEqual(dayChange([{ t: 1, price: "97280" }, { t: 2, price: "96500" }]), { dir: -1, text: "−0.8%" });
  assert.deepEqual(dayChange([{ t: 1, price: "1" }, { t: 2, price: "1" }]), { dir: 0, text: "0.0%" });
  assert.equal(dayChange([{ t: 1, price: "1" }]), null);
  assert.equal(dayChange([{ t: 1, price: "0" }, { t: 2, price: "1" }]), null);
});

test("prices keep their digits and the short form of market figures", () => {
  assert.equal(priceText("138.2"), "$138.20");
  assert.equal(priceText("96500"), "$96,500.00");
  assert.equal(priceText("0.0412"), "$0.0412");
  assert.equal(priceText("0.000412345"), "$0.000412");
  assert.equal(shortMoney("2410000000000"), "$2.41T");
  assert.equal(shortMoney("812400000"), "$812.4M");
  assert.equal(shortMoney("1500"), "$1.5K");
  assert.equal(shortMoney("12.5"), "$12.50");
});

test("fear and greed bands", () => {
  assert.equal(fearText(62), `62${NB}Greed`);
  assert.equal(fearText(45), `45${NB}Neutral`);
  assert.equal(fearText(24), `24${NB}Extreme fear`);
  assert.equal(fearText(25), `25${NB}Fear`);
  assert.equal(fearText(75), `75${NB}Extreme greed`);
});

test("peg: inside $0.995 to $1.005 passes, outside is off", () => {
  assert.deepEqual(peg("1.0001"), { text: "$1.0001", inside: true });
  assert.equal(peg("0.995").inside, true);
  assert.equal(peg("1.005").inside, true);
  assert.equal(peg("0.9931").inside, false);
  assert.equal(peg("1.0051").inside, false);
});

test("reading chips say old after the freshness limit or when stale", () => {
  const r = { source: "cmc" as const, observedAt: NOW - 8000, stale: false };
  assert.equal(chipText(r, NOW), `CMC${NB}8${NB}s`);
  assert.equal(chipText({ ...r, observedAt: NOW - 6 * 60_000 }, NOW), `CMC${NB}6${NB}min${NB}old`);
  assert.equal(chipText({ source: "coingecko", observedAt: NOW - 12_000, stale: true }, NOW), `Coingecko${NB}12${NB}s${NB}old`);
  assert.equal(chipText({ source: "pyth", observedAt: NOW - 90_000, stale: false }, NOW), `Pyth${NB}1${NB}min${NB}old`);
  assert.equal(oldest([{ observedAt: 5 }, { observedAt: 2 }, { observedAt: 9 }])?.observedAt, 2);
});

test("a longer-lived source cannot mask an invalid clock or expired quote", () => {
  const keyed = { source: "cmc" as const, observedAt: NOW - 120_000, stale: false };
  const fast = { source: "pyth" as const, observedAt: NOW - 60_001, sourceAt: NOW, stale: false };
  const invalid = { ...fast, observedAt: NOW + 1 };
  assert.equal(summaryReading([keyed, fast], NOW), fast);
  assert.equal(summaryReading([fast, invalid], NOW), invalid);
  assert.equal(chipText(keyed, NOW), `CMC${NB}2${NB}min`);
  assert.equal(chipText(keyed, NOW + 1), `CMC${NB}2${NB}min${NB}old`);
  assert.equal(chipText(fast, NOW), `Pyth${NB}1${NB}min${NB}old`);
  assert.equal(chipText(invalid, NOW), `Pyth${NB}time invalid`);
  assert.equal(chipText({ ...fast, sourceAt: 0 }, NOW), `Pyth${NB}time invalid`);
});

test("status words", () => {
  assert.equal(statusText(200), `OK${NB}200`);
  assert.equal(statusText(403), `Refused${NB}403`);
  assert.equal(statusText(429), `Limited${NB}429`);
  assert.equal(statusText(500), `Error${NB}500`);
  assert.equal(statusText(0), "No answer");
});

const live = (provider: "cmc" | "coingecko", path: string, ago: number, extra: Partial<CallLogEntry> = {}): CallLogEntry => ({
  provider, endpoint: `https://example.test${path}`, at: NOW - ago, status: 200, latencyMs: 100, lastLiveAt: NOW - ago + 100, ...extra,
});

test("groups: server rows fill the two keyed providers, in the spec's order", () => {
  const out = groups([live("coingecko", "/price", 5000), live("cmc", "/v2/quotes", 13_000), live("cmc", "/v1/info", 30_000)], { readings: [] }, NOW);
  assert.deepEqual(out.map((g) => g.id), ["cmc", "coingecko"]);
  assert.deepEqual(out[0]!.rows.map((r) => r.path), ["/v1/info", "/v2/quotes"]);
  assert.equal(out[0]!.status, "live");
  assert.equal(out[0]!.rows[1]!.lastLiveAt, NOW - 13_000 + 100);
});

test("groups: refused with a last good call stays live, with no good call it is not in the plan", () => {
  const out = groups([live("cmc", "/price", 1000), live("cmc", "/range", 1000, { status: 403, lastLiveAt: NOW - 60_000 }), live("cmc", "/latest", 1000, { status: 403, lastLiveAt: undefined })], { readings: [] }, NOW);
  const rows = Object.fromEntries(out[0]!.rows.map((r) => [r.path, r.state]));
  assert.deepEqual(rows, { "/price": "ok", "/range": "refused", "/latest": "notInPlan" });
  assert.equal(out[0]!.status, "live");
});

test("groups: retained answers are cached with their age, never live; no answer ever is down", () => {
  const cached = groups([live("cmc", "/q", 1000, { status: 502, lastLiveAt: NOW - 30_000 })], { readings: [] }, NOW);
  assert.equal(cached[0]!.status, "cached");
  assert.equal(cached[0]!.cacheMs, 30_000);
  const down = groups([{ provider: "cmc", endpoint: "https://example.test/q", at: NOW - 1000, status: 0, latencyMs: 10_000 }], { readings: [] }, NOW);
  assert.equal(down[0]!.status, "down");
  const slow = groups([live("cmc", "/q", 1000, { latencyMs: 4800 })], { readings: [] }, NOW);
  assert.equal(slow[0]!.status, "slow");
});

test("groups: with no server the browser's own readings fill Jupiter, Pyth and Solana RPC", () => {
  const out = groups([], {
    readings: [
      { value: "1", source: "jupiter", observedAt: NOW - 2000, stale: false, endpoint: "https://lite-api.jup.ag/price/v3?ids=abc" },
      { value: "2", source: "pyth", observedAt: NOW - 3000, stale: true, endpoint: "https://hermes.example/v2/updates" },
      { value: "3", source: "cmc", observedAt: NOW, stale: false },
    ],
    rpc: { url: "https://rpc.example/?api-key=secret", observedAt: NOW - 4000 },
  }, NOW);
  assert.deepEqual(out.map((g) => g.id), ["jupiter", "pyth", "rpc"]);
  assert.equal(out[0]!.rows[0]!.path, "/price/v3");
  assert.equal(out[1]!.status, "cached");
  assert.equal(out[2]!.rows[0]!.path, "rpc.example", "a key in the URL never reaches the screen");
});

test("groups: a squadron read that did not land shows its endpoint as failed, never live", () => {
  const out = groups([], { readings: [], rpc: { url: "https://rpc.example/", observedAt: NOW, failed: 429 } }, NOW);
  assert.deepEqual(out.map((g) => [g.id, g.status, g.rows[0]!.statusText, g.rows[0]!.lastLiveAt]), [["rpc", "down", "Limited\u00a0429", undefined]]);
});

test("the call log copies as text, newest first", () => {
  const text = logText([live("cmc", "/historical", 9000), live("coingecko", "/latest", 1000)]);
  const lines = text.split("\n");
  assert.equal(lines[0], "Time\tProvider\tEndpoint\tStatus\tLatency");
  assert.match(lines[1]!, /Coingecko\t\/latest\tOK 200\t100 ms$/);
  assert.match(lines[2]!, /CoinMarketCap\t\/historical/);
});

test("the attribution is the line and link of the G-CG1 file", () => {
  const file = readFileSync(new URL("../../../../../docs/listings/coingecko-attribution.md", import.meta.url), "utf8");
  const section = file.split(/^## 3\. /m)[1]!;
  assert.equal(/^- Line: \*\*(.+?)\*\*\s*$/m.exec(section)?.[1], ATTRIBUTION_LINE);
  assert.equal(/^- Link target: (\S+)/m.exec(section)?.[1], ATTRIBUTION_URL);
});
