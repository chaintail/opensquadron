import test from "node:test";
import assert from "node:assert/strict";
import { WSOL_MINT } from "@opensquadron/swap";
import type { JupiterQuoteResponse } from "@opensquadron/swap";
import { amountOf, choices, choosePair, impact, quickAmount, rate, routeFees, SOL, unit, USDC } from "./model.ts";
import { fixture } from "./e2e/fixture.ts";

test("typed amounts never lose precision, truncate extra digits or turn bad text into money", () => {
  const choice = { asset: SOL, raw: "18446744073709551615" };
  assert.equal(amountOf("18446744073.709551615", choice).raw, choice.raw);
  assert.equal(amountOf("18446744073.709551616", choice).raw, undefined);
  assert.equal(amountOf(".000000001", choice).raw, "1");
  assert.equal(amountOf("0002.", choice).raw, "2000000000");
  for (const text of ["0", "1e4", "1.0000000001", "9".repeat(150), "-4", "+5", "1.2.3"]) {
    assert.equal(amountOf(text, choice).raw, undefined, text);
  }
});

test("vault choices exclude venue and other vault balances and cannot swap SOL against its wrapper", () => {
  const row = { asset: SOL, raw: "12000000000", holder: "vault" as const, vaultIndex: 2, owner: "test", amount: "12000000000" };
  const list = choices([row, { ...row, vaultIndex: 1, asset: USDC }, { ...row, holder: "jupiter", asset: USDC },
    { ...row, owner: "different", asset: USDC },
    { ...row, asset: { mint: WSOL_MINT, symbol: "USDC", decimals: 9 } }], 2, "test");
  assert.equal(choices([row, row], 2, "test")[0]?.raw, "24000000000");
  const [sell, buy] = choosePair(list, "SOL", WSOL_MINT);
  assert.equal(buy.asset.mint, USDC.mint);
  assert.equal(buy.raw, "0");
  assert.equal(unit(list[1]!.asset), "wSOL");
  const unheld = list.filter(c => c.raw === "0").map(c => unit(c.asset)).sort();
  assert.deepEqual(unheld, ["BTC", "ETH", "USDC", "USDT"]);
  const bitcoin = list.find(c => unit(c.asset) === "BTC")!.asset;
  assert.equal(unit({ ...bitcoin, symbol: "USDC" }), "BTC");
  assert.notEqual(unit({ ...bitcoin, decimals: 6 }), "BTC");
  assert.equal(quickAmount(sell, buy, "50"), "6");
  assert.equal(quickAmount(sell, buy, "100"), "11.99503056");
});

test("rates and impact are exact decimals and missing fees are never shown as zero", () => {
  const { input } = fixture();
  assert.equal(rate(input, "32438799"), "1 USDC ≈ 0.016219399 SOL");
  assert.equal(impact({ priceImpactPct: "0.000001" } as JupiterQuoteResponse), "<0.01%");
  assert.equal(impact({ priceImpactPct: "0.015" } as JupiterQuoteResponse), "1.5%");
  assert.equal(impact({} as JupiterQuoteResponse), "Unavailable");
  const q = { routePlan: [{ swapInfo: {} }] } as unknown as JupiterQuoteResponse;
  assert.equal(routeFees(q, input), "Not itemized");
});
