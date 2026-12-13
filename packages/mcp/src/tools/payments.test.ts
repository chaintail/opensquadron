import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetRef, DecodedAction } from "@opensquadron/contracts";
import { displayAction, paymentSummary } from "./payments.ts";
import { proposalTitle } from "./proposal.ts";

const from = "2NjMMS6Fov7AgdYeieXK7EGu5Vz2H3HGcLUUqsyEksgP";
const first = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const second = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const usdc = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, symbol: "Unknown" };
const sol = { mint: "SOL", decimals: 9 };
const pay = (amount: string, to = first, asset: AssetRef = sol) => ({ kind: "transfer" as const, from, to, amount, asset });
const memo = { kind: "memo" as const, detail: "Only one recipient" };
const setup = { kind: "token.account.create" as const, detail: "Alice owns this account" };

test("exact principal and destination counts come from the whole decoded payment", () => {
  const actions = [memo, pay("0.000000001"), pay("2.001", second)];
  assert.equal(proposalTitle(actions, "vault"), "2 transfers to 2 addresses · 2.001000001 SOL total");
  assert.equal(proposalTitle([memo, pay("2.001")], "vault"), "Send 2.001 SOL to 7xKX...gAsU");
  assert.equal(proposalTitle([], "vault"), "Proposal not decoded");
  assert.equal(proposalTitle([], "batch"), "Batch proposal");
  assert.equal(paymentSummary([memo, setup]), undefined);
  const large = [pay("9007199254.740993", first, usdc), pay("0.000001", second, usdc)];
  assert.equal(paymentSummary(large)?.total?.amount, "9007199254.740994");
});

test("token accounts remain accounts, even with setup, repeated payments and a conflicting symbol", () => {
  const actions = [setup, pay("100", first, usdc), memo, pay("0.000001", second, usdc), pay("3", second, usdc)];
  const title = proposalTitle(actions, "vault");
  assert.match(title, /^3 transfers to 2 token accounts · 103\.000001 USDC total/);
  assert.match(title, /more than once/);
  assert.match(title, /rent/);
  assert.doesNotMatch(title, /Alice|Unknown|recipient/);
  assert.deepEqual(displayAction(actions[1]!), pay("100", first, { mint: usdc.mint, decimals: 6 }));
  assert.equal(usdc.symbol, "Unknown");
  const fake = { mint: from, symbol: "USDC", decimals: 6 };
  for (const lines of [[pay("2.00", first, fake)], [pay("2", first, fake), pay("7.000001", second, fake)]]) {
    const label = proposalTitle(lines, "vault");
    assert.doesNotMatch(label, /USDC/);
    assert.ok(label.includes(from));
  }
});

test("mixed, self, unrelated or unrepresentable actions never produce a transfer total", () => {
  const payment = pay("2.000001", first, usdc);
  const extras: DecodedAction[] = [
    pay("1"), { ...payment, from: second }, { ...payment, to: from },
    { ...payment, asset: { ...usdc, decimals: 7 } }, { ...payment, amount: "0.0000001" },
    { ...payment, amount: "-1" }, { ...payment, amount: "18446744073709.551616" },
    { kind: "account.create", detail: "payer debited" }, { kind: "config", op: "changeThreshold", before: "3", after: "2" },
    { kind: "unknown", accounts: [], programId: second, dataHex: "ff" },
  ];
  for (const other of extras) {
    const actions = [memo, payment, other];
    const summary = paymentSummary(actions)!;
    assert.equal(summary.total, undefined);
    assert.ok(summary.notes.length > 0);
    const title = proposalTitle(actions, "vault");
    assert.ok(title.includes(payment.amount));
    assert.doesNotMatch(title, /total|Only one/);
    if (other.kind === "transfer") assert.ok(title.includes(other.amount));
    else assert.match(title, /and 1 other action/);
  }
  assert.equal(paymentSummary([{ ...payment, asset: { ...usdc, decimals: 9 } }])?.total, undefined);
  assert.equal(paymentSummary([pay("1", first, { mint: from, decimals: NaN })])?.total, undefined);
});
