import { test } from "node:test";
import assert from "node:assert/strict";
import { paymentExample } from "./paymentExample.ts";

test("one of three members still needs a second vote and the vault keeps its balance", () => {
  const proposed = paymentExample("proposed");
  assert.deepEqual(proposed.voters, ["Mia", "Leo", "Uma"]);
  assert.deepEqual(proposed.approvals, ["Mia"]);
  assert.equal(proposed.threshold, 2);
  assert.equal(proposed.needed, 1);
  assert.equal(proposed.balance, 12n);
  assert.equal(proposed.after, 10n);
});

test("the second vote reaches the threshold, only execution deducts rent", () => {
  const approved = paymentExample("approved");
  const paid = paymentExample("executed");
  assert.equal(approved.needed, 0);
  assert.deepEqual(approved.approvals, ["Mia", "Leo"]);
  assert.equal(approved.executed, false);
  assert.equal(approved.balance, approved.opening);
  assert.deepEqual(paid.approvals, approved.approvals);
  assert.equal(paid.executed, true);
  assert.equal(paid.balance, approved.balance - 2n);
  assert.equal(paid.balance + paid.rental, paid.opening);
  assert.equal(paymentExample("proposed").balance, 12n);
});
