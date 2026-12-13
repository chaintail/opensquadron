import assert from "node:assert/strict";
import { test } from "node:test";
import { fromRaw } from "@opensquadron/risk";
import { looksLikePayment, makePaymentRequest, paymentAmount, readPaymentRequest } from "./paymentRequest.ts";

const recipient = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const token = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const base = "solana:" + recipient;
const network = "mainnet-beta";
const native = { recipient, mint: "SOL", decimals: 9, amount: "0.100", network };
const spl = { ...native, mint: token, decimals: 6 };
const ok = <T>(got: {ok: true; value: T} | {ok: false; error: string}): T => {
  assert.ok(got.ok, got.ok ? "" : got.error);
  return got.value;
};

test("round trips use the vault owner, an optional mint and the exact intended unit", () => {
  assert.equal(ok(makePaymentRequest(native)), base + "?amount=0.1");
  assert.equal(ok(makePaymentRequest(spl)), base + "?amount=0.1&spl-token=" + token);
  for (const decimals of [0, 1, 6, 8, 9, 12, 18, 30, 44]) {
    for (const raw of ["1", "1000", "9007199254740993", "18446744073709551615"]) {
      const amount = fromRaw(raw, decimals);
      const mint = decimals === 9 ? "SOL" : token;
      const uri = ok(makePaymentRequest({ network, recipient, mint, decimals, amount }));
      assert.ok(uri.length <= 213);
      const result = ok(readPaymentRequest(uri));
      assert.deepEqual(result, { recipient, mint, amount });
      assert.deepEqual(ok(paymentAmount(result.amount!, decimals)), { raw, amount });
    }
  }
});

test("an absent amount stays absent, an absent mint requests native SOL", () => {
  assert.equal(looksLikePayment(recipient), false);
  assert.equal(looksLikePayment(" SOLANA:" + recipient), true);
  assert.deepEqual(ok(readPaymentRequest(" SOLANA:" + recipient + " ")), { recipient, mint: "SOL" });
  assert.deepEqual(ok(readPaymentRequest(base + "?spl-token=" + token)), { recipient, mint: token });
  assert.deepEqual(ok(readPaymentRequest(base + "?message=Invoice+no.+%231&label=Caf%C3%A9&amount=0.50")),
    { recipient, mint: "SOL", message: "Invoice no. #1", label: "Café", amount: "0.50" });
});

test("preserve requested precision for the checked mint and refuse rounding or overflow", () => {
  const result = ok(readPaymentRequest(base + "?spl-token=" + token + "&amount=1.0000000"));
  assert.equal(paymentAmount(result.amount!, 6).ok, false);
  for (const amount of ["-1", "+2", "0", "0.000", "1e6", "0x100", "01", ".25", "5.", "9,99", "1_0",
    "1 0", "1\n0", "0.0000000001", "18446744073.709551616", "0." + "0".repeat(255) + "1"]) {
    assert.equal(paymentAmount(amount, 9).ok, false, amount);
    assert.equal(readPaymentRequest(base + "?amount=" + amount).ok, false, amount);
  }
  for (const decimals of [-1, 0.1, 256, Infinity, NaN]) assert.equal(paymentAmount("1", decimals).ok, false);
});

test("never strip an instruction, infer a remote transaction or accept a disguised field", () => {
  for (const input of [
    "solana:https://example.com/create", "solana:https%3A%2F%2Fexample.com", "solana://example.com",
    "solana:11111111111111111111111111111111", "solana:abc", "solana:" + recipient + "/",
    recipient, "https://example.com/?address=" + recipient, base + "?", base + "#fee",
    ...["memo=Invoice", "reference=" + token, "amount=", "message=", "spl-token=", "amount=1&",
      "amount=1&amount=2", "label=A&label=B", "spl-token=" + token + "&spl-token=" + token,
      "amount=1&%61mount=2", "spl-token=SOL", "spl-token=" + recipient, "spl-token=trial", "cluster=devnet",
      "unknown=0", "memo=%00", "amount=1#fragment", "message=%0A", "message=%C0", "label=%E2%80%AEfoo",
      "label=" + "a".repeat(81), "message=" + "m".repeat(241), "message=%20", "amount=00&tip=3",
    ].map(field => base + "?" + field),
  ]) assert.equal(readPaymentRequest(input).ok, false, input);
});

test("no shareable request on devnet or when the destination, scale or amount is unusable", () => {
  for (const change of [
    { network: "devnet" }, { network: "" }, { recipient: "invalid" }, { amount: "1,500" },
    { mint: recipient }, { mint: "USDC" }, { decimals: 6 }, { amount: "0" }, { amount: " 1" },
    { amount: "1\n" }, { amount: "0.0000000001" }, { ...spl, decimals: 255, amount: "0." + "0".repeat(254) + "1" },
  ]) assert.equal(makePaymentRequest({ ...native, ...change }).ok, false);
});
