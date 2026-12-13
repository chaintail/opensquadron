import assert from "node:assert/strict";
import { test } from "node:test";
import { assetIdentity, balanceText, shownAmount, atReserve, rawOf, sendLabel, sendSelection, quickAmount, readAmount } from "./model.ts";

const SOL = { mint: "SOL", symbol: "SOL", decimals: 9 } as const;
const USDC = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 } as const;
const vault = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";

test("never rewrite malformed or over-precise payments", () => {
  for (const text of ["12,5", "1,234.56", "1.234,56", "1 234", "12\n3", "1,000", "-4", "+4", "$5", "1e3", "1.2.3", "abc"]) {
    assert.deepEqual(readAmount(text, "10000", USDC), { kind: "invalid" }, text);
  }
  assert.deepEqual(readAmount(".5", "10", USDC), { kind: "ok", value: "0.5" });
  assert.deepEqual(readAmount("0012", "15", USDC), { kind: "ok", value: "12" });
  assert.deepEqual(readAmount("1.1234567", "10", USDC), { kind: "precision" });
  assert.deepEqual(readAmount("1.5", "20", { ...USDC, decimals: 0 }), { kind: "precision" });
  assert.deepEqual(readAmount("7", "7", SOL), { kind: "reserve" });
  assert.deepEqual(readAmount("6.99910912", "7", SOL), { kind: "ok", value: "6.99910912" });
  for (const amount of ["0", "1.0000001", "1e3", "18446744073709.551616"]) assert.throws(() => rawOf(amount, USDC));
  assert.equal(rawOf("18446744073709.551615", USDC), "18446744073709551615");
  assert.equal(rawOf("0.000000001", SOL), "1");
});

test("send links preserve a specific vault and mint or fail closed", () => {
  assert.deepEqual(sendSelection(""), { vaultIndex: 0, mint: null });
  assert.deepEqual(sendSelection("?vault=255&mint=SOL"), { vaultIndex: 255, mint: "SOL" });
  assert.deepEqual(sendSelection("?vault=1&mint=" + USDC.mint), { vaultIndex: 1, mint: USDC.mint });
  for (const text of ["?vault=01", "?vault=256", "?vault=-1", "?vault=1&vault=0", "?mint=", "?mint=SOL&mint=SOL", "?mint=USDC"]) {
    assert.equal(sendSelection(text), null);
  }
  assert.deepEqual(sendSelection(`?vault=2&recipient=${vault}&mint=${USDC.mint}`), { vaultIndex: 2, mint: USDC.mint, recipient: vault });
  for (const query of ["recipient=", "recipient=none", "recipient=11111111111111111111111111111111",
    `recipient=${vault}%0A`, `recipient=${vault}&recipient=${vault}`, `recipient=${vault}&to=${USDC.mint}`,
    `recipient=${vault}%20${USDC.mint}`, `recipient=${vault}&address=${vault}`, `recipients=${vault}`,
    `recipient=${vault}&recipient[]=${USDC.mint}`, `Recipient=${vault}`]) {
    assert.equal(sendSelection("?" + query), null, query);
  }
  assert.equal(sendLabel({ ...USDC, symbol: "SOL" }), "USDC");
  assert.notEqual(sendLabel({ ...USDC, mint: vault }), "USDC");
});

test("an amount is empty, zero, over, or ok against the balance", () => {
  assert.deepEqual(readAmount("", "10"), { kind: "empty" });
  assert.deepEqual(readAmount("0", "10"), { kind: "zero" });
  assert.deepEqual(readAmount("0.000", "10"), { kind: "zero" });
  assert.deepEqual(readAmount("10.000001", "10"), { kind: "over", value: "10.000001" });
  assert.deepEqual(readAmount("10", "10"), { kind: "ok", value: "10" });
  assert.deepEqual(readAmount("25.", "100"), { kind: "ok", value: "25" });
});

test("quick amounts round down; Max leaves the SOL reserve and no token reserve", () => {
  assert.equal(quickAmount("25", "12230", USDC), "3057.5");
  assert.equal(quickAmount("50", "0.000003", USDC), "0.000001");
  assert.equal(quickAmount("max", "12230", USDC), "12230");
  assert.equal(quickAmount("max", "7", SOL), "6.99910912");
  assert.equal(quickAmount("max", "0.0005", SOL), "0");
  assert.equal(atReserve("6.99910912", "7", SOL), true);
  assert.equal(atReserve("6.9", "7", SOL), false);
  assert.equal(atReserve("12230", "12230", USDC), false);
});

test("SOL summaries round half-even, while Max and signing preserve whole lamports", () => {
  for (const [exact, display] of [
    ["0.515750001", "0.5158"], ["0.51575", "0.5158"], ["0.51585", "0.5158"],
    ["0.515749999", "0.5157"], ["0.000000001", "<0.0001"], ["0", "0.0000"],
  ] as const) assert.equal(balanceText(exact, SOL), display + "\u00a0SOL");
  const max = quickAmount("max", "0.515750001", SOL);
  assert.equal(max, "0.514859121");
  assert.equal(shownAmount(max, "SOL", 9), "0.514859121\u00a0SOL");
  assert.equal(rawOf(max, SOL), "514859121");
  assert.equal(readAmount("0.5158", "0.515750001", SOL).kind, "over");
  assert.equal(quickAmount("max", "0.000000001", SOL), "0");
});

test("Octokn is identified only by its listed mint and matching precision", () => {
  const listed = { mint: "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ", symbol: "USDC", decimals: 9 };
  assert.equal(sendLabel(listed), "OTK");
  assert.match(assetIdentity(listed), /Octokn.*Built-in token list.*9 decimals/);
  for (const asset of [{ ...listed, decimals: 6 }, { ...listed, mint: vault, symbol: "OTK" }]) {
    assert.notEqual(sendLabel(asset), "OTK");
    assert.match(assetIdentity(asset), /Unverified/);
  }
});
