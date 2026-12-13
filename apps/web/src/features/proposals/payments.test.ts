import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecodedAction } from "@opensquadron/contracts";
import { createFixtureData, FIXTURE_USDC } from "../../data/fixture/index.ts";
import { paymentReview } from "./payments.ts";
import { actionHeading, amountLine, proposalDescription, stripAmount } from "./model.ts";
import { matchesSearch } from "./inbox.ts";

const { snapshot, proposals } = createFixtureData();
const sample = proposals.find(p => p.index === "6")!;
const from = snapshot.vaults[0]!.address;
const first = snapshot.members[0]!.key;
const second = snapshot.members[1]!.key;
const sol = { mint: "SOL", decimals: 9, symbol: "SOL" };
const usdc = { mint: FIXTURE_USDC, decimals: 6, symbol: "Other" };
function send(amount: string, to = first, asset = sol) {
  return { kind: "transfer" as const, from, to, amount, asset };
}
const setup = { kind: "token.account.create" as const, detail: "Associated account for an arbitrary name" };

test("the title, inbox, detail and search refer to the full transfer and every account", () => {
  const p = { ...sample, actions: [send("0.000000001"), send("2.001", second)] };
  assert.equal(actionHeading(p), "Send to 2 addresses");
  assert.match(stripAmount(p)!, /^2\.001000001\sSOL$/);
  assert.equal(amountLine(p, undefined), "Transfer total · " + stripAmount(p));
  for (const q of [first, second, "2 addresses", "2.001000001", "0.000000001"]) assert.ok(matchesSearch(p, snapshot, q), q);
  assert.equal(paymentReview([send("0.000000001")])?.heading, undefined);
  assert.match(stripAmount({ ...p, actions: [send("0.000000001")] })!, /^0\.000000001\sSOL$/);
});

test("token accounts are destinations, account setup is separate, and aliases cannot override mint identity", () => {
  const token = send("100", first, usdc);
  const actions = [setup, token, send("0.000001", second, usdc)];
  const payment = paymentReview(actions)!;
  assert.equal(payment.heading, "Send to 2 accounts");
  assert.equal(payment.total?.amount, "100.000001");
  assert.match(payment.total!.display, /^100\.000001\sUSDC$/);
  assert.match(payment.notes.join(" "), /rent/);
  assert.ok(!payment.heading?.includes("arbitrary"));
  assert.ok(proposalDescription(token).lines.includes("To token account " + first));
  assert.ok(!proposalDescription(token).title.includes("Other"));
  const fake = { mint: second, decimals: 6, symbol: "USDC" };
  assert.doesNotMatch(paymentReview([send("10", first, fake)])!.total!.display, /USDC/);
});

test("repeated destinations get a warning and both amounts count", () => {
  const pay = paymentReview([send("1"), send("1.5")])!;
  assert.equal(pay.heading, "2 transfers to 1 account");
  assert.equal(pay.repeated, true);
  assert.equal(pay.total?.amount, "2.5");
  assert.match(pay.notes[0]!, /more than once/);
});

test("a lead amount cannot stand for mixed mints, sources, precisions, return transfers or additional actions", () => {
  const payment = send("2.000001", first, usdc);
  const variations: DecodedAction[] = [
    send("1", second), { ...payment, asset: { ...usdc, decimals: 9 } }, { ...payment, from: second },
    { ...payment, to: from }, { ...payment, amount: "0.0000001" }, { ...payment, amount: "-1" },
    ...sample.actions,
  ];
  for (const extra of variations) {
    const p = { ...sample, actions: [payment, extra] };
    assert.equal(paymentReview(p.actions)?.total, null);
    assert.equal(amountLine(p, "75"), undefined);
    assert.equal(stripAmount(p), undefined);
    assert.ok(paymentReview(p.actions)?.notes.length);
    assert.doesNotMatch(actionHeading(p), /2\.000001/);
  }
  assert.equal(paymentReview([send("1", first, { ...usdc, decimals: 9 })])?.total, null);
  assert.equal(paymentReview(sample.actions), null);
});

test("precision beyond JavaScript numbers and high-decimal mints survives intact", () => {
  const one = send("9007199254.740993", first, usdc);
  const two = send("1.000002", second, usdc);
  assert.equal(paymentReview([one, two])?.total?.amount, "9007199255.740995");
  const fine = { mint: first, decimals: 20, symbol: "SOL" };
  assert.equal(paymentReview([send("0.00000000000000000009", second, fine)])?.total?.amount, "0.00000000000000000009");
});
