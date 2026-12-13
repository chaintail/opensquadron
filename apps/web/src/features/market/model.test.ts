import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallLogEntry, ValuedBalance } from "@opensquadron/contracts";
import { VERIFIED_USDC_MINT as U, VERIFIED_USDT_MINT as T } from "../../data/live/tokens.ts";
import { assetRoute, endpointPath, chipText, dayChange, groups, heldAssets, summaryReading, priceText } from "./model.ts";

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

const live = (provider: "cmc" | "coingecko", path: string, ago: number, extra: Partial<CallLogEntry> = {}): CallLogEntry => ({
  provider, endpoint: `https://example.test${path}`, at: NOW - ago, status: 200, latencyMs: 100, lastLiveAt: NOW - ago + 100, ...extra,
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

