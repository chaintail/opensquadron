import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../../data/fixture/index.ts";
import { addressGroups, holdings, isOld, resolveSelection, splitUnit, vaultOptions, venueRows } from "./model.ts";

const data = createFixtureData();
const balances = data.overview.balances;
const vaults = vaultOptions(data.snapshot);

test("vault options carry the squadron's names and fall back to Vault n", () => {
  assert.deepEqual(vaults.map((v) => v.label), ["Operations", "Reserve"]);
  const unnamed = vaultOptions({ vaults: [{ index: 1, address: "b" }, { index: 0, address: "a" }] });
  assert.deepEqual(unnamed.map((v) => v.label), ["Vault\u00a00", "Vault\u00a01"]);
});

test("selection resolves to a vault that exists", () => {
  assert.equal(resolveSelection("all", vaults), "all");
  assert.equal(resolveSelection("1", vaults), 1);
  assert.equal(resolveSelection("7", vaults), 0);
  assert.equal(resolveSelection(null, vaults), 0);
  assert.equal(resolveSelection("x", []), "all");
});

test("vault 0 holds USDC above SOL, sorted by value, shares from the list total", () => {
  const h = holdings(balances, 0);
  assert.deepEqual(h.rows.map((r) => r.symbol), ["USDC", "SOL"]);
  assert.equal(h.rows[1]?.amountText, "7.0000\u00a0SOL");
  assert.equal(h.rows[0]?.amountText, "12,230.00\u00a0USDC");
  assert.equal(h.rows[0]?.name, "USD Coin");
  assert.equal(h.total, "13197.4");
  assert.equal(h.totalText, "$13,197.40");
  assert.equal(h.rows[0]?.shareText, "92.7%");
  assert.equal(h.rows[1]?.shareText, "7.3%");
});

test("all vaults merges an asset held in two vaults into one row", () => {
  const h = holdings(balances, "all");
  assert.deepEqual(h.rows.map((r) => r.symbol), ["USDC", "SOL"]);
  assert.equal(h.rows[0]?.amountText, "15,230.00\u00a0USDC");
  assert.equal(h.total, "16197.4");
});

test("an unpriced token has no value, no price and sorts last", () => {
  const extra = structuredClone(balances);
  extra.push({ holder: "vault", vaultIndex: 0, owner: vaults[0]!.address, asset: { mint: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", symbol: "SBR", decimals: 6 }, amount: "1500000" });
  const h = holdings(extra, 0);
  const row = h.rows[h.rows.length - 1]!;
  assert.equal(row.symbol, "SBR");
  assert.equal(row.valueText, "—");
  assert.equal(row.priceText, undefined);
  assert.equal(h.total, "13197.4");
});

test("an empty vault has no rows and a zero total", () => {
  const h = holdings([], 0);
  assert.equal(h.rows.length, 0);
  assert.equal(h.totalText, "$0.00");
});

test("a tiny price keeps its significant digits", () => {
  const extra = structuredClone(balances);
  const price = structuredClone(balances[0]!.price!);
  price.value = "0.00001234";
  extra.push({ holder: "vault", vaultIndex: 0, owner: vaults[0]!.address, asset: { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "BONK", decimals: 5 }, amount: "100000000000", price, valueUsd: "12.34" });
  assert.equal(holdings(extra, 0).rows.find((r) => r.symbol === "BONK")?.priceText, "$0.000012");
});

test("venue rows: equity from the venue's balance, profit from its positions", () => {
  const v0 = venueRows(balances, data.positions, data.snapshot, 0);
  assert.deepEqual(v0.rows.map((r) => [r.name, r.equityText, r.pnlText]), [["Jupiter Perps", "$385.05", "+$15.05"]]);
  assert.equal(v0.totalText, "$385.05");
  const all = venueRows(balances, data.positions, data.snapshot, "all");
  assert.deepEqual(all.rows.map((r) => r.name), ["Jupiter Perps", "Percolator"]);
  assert.equal(all.rows[1]?.pnlText, "−$0.02");
  assert.equal(all.rows[1]?.pnlSign, -1);
});

test("venue equity falls back to collateral plus profit without a venue balance", () => {
  const none = venueRows([], data.positions, data.snapshot, 0);
  assert.equal(none.rows[0]?.equity, "385.05");
});

test("old readings: marked stale or past the source's limit", () => {
  const r = { source: "pyth" as const, observedAt: 1_000_000, stale: false };
  assert.equal(isOld(r, 1_000_000 + 30_000), false);
  assert.equal(isOld(r, 1_000_000 + 120_000), true);
  assert.equal(isOld({ ...r, stale: true }, 1_000_000), true);
});

test("an unknown mint shows its shortened address with the unknown token state", () => {
  const unknownMint = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const extra = structuredClone(balances);
  extra.push({ holder: "vault", vaultIndex: 0, owner: vaults[0]!.address, asset: { mint: unknownMint, decimals: 6 }, amount: "2500000" });
  const h = holdings(extra, 0);
  const row = h.rows.find((r) => r.key === unknownMint)!;
  assert.equal(row.symbol, "7xKX…gAsU");
  assert.equal(row.name, "Unknown token");
  assert.equal(row.unknown, true);
  assert.equal(row.amountText, "2.500000\u00a07xKX…gAsU");
  assert.equal(row.valueText, "—");
});

test("address groups and unit split", () => {
  assert.deepEqual(addressGroups("ABCDEFGHIJ"), ["ABCD", "EFGH", "IJ"]);
  assert.deepEqual(splitUnit("1.9976 SOL"), { number: "1.9976", unit: "SOL" });
});
