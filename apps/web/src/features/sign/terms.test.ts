import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecodedAction } from "@opensquadron/contracts";
import { additionalTerms, amountOf, reviewTerms, summaryOf } from "./model.ts";
import { examples } from "./e2e/terms.ts";

const open = examples.single[0]!;
const move = examples.funding[0]!;
const swap = examples.swap[1]!;
const setup = examples.swap[0]!;
const compact = (actions: DecodedAction[]) => reviewTerms(actions).rows.map(([k,v]) => [k,v.replaceAll("\u00a0", " ")]);

test("one order names notional, size and collateral separately without a market quote", () => {
  assert.deepEqual(compact([open]), [["Position notional", "$14.97 short"], ["Order collateral", "5.00 USDC"]]);
  const large = examples.large[0]!;
  const rows = compact([large]);
  assert.equal(rows.length, 3);
  assert.match(rows[0]![1]!.replaceAll(",", ""), /18446744073\.709551615 SOL short/);
  assert.match(rows[1]![1]!.replaceAll(",", ""), /18446744073709\.551615 short/);
  assert.match(rows[2]![1]!.replaceAll(",", ""), /18446744073709\.551615 USDC/);
  assert.equal(additionalTerms({ ...large, kind: "perp.close" }).length, 2);
  const { sizeUsd, collateral, ...withoutSize } = open;
  assert.equal(amountOf([withoutSize]), null);
  assert.deepEqual(compact([withoutSize]), []);
});

test("multiple trades in any order and mixed actions never inherit the first figure", () => {
  assert.equal(summaryOf(examples.double), "2 position orders");
  assert.equal(summaryOf([open, open]), "2 position orders");
  assert.equal(summaryOf([swap, swap]), "2 swaps");
  assert.equal(summaryOf(examples.deposit), "2 collateral instructions");
  for (const actions of [examples.double, examples.mixed, examples.unknown, examples.varied, examples.deposit,
    [swap, swap], [swap, ...examples.pay], [swap, { kind: "account.create", detail: "New account" } as const],
    [open, { kind: "perp.account", account: open.account, venue: open.venue, op: "close" } as const],
    [open, move], [open, { ...move, venue: open.venue, account: "another" }]]) {
    for (const order of [actions, [...actions].reverse()]) {
      assert.equal(amountOf(order), null);
      assert.deepEqual(compact(order), []);
    }
  }
});

test("only setup and metadata can accompany a swap without changing its terms", () => {
  const memo = { kind: "memo", detail: "untrusted" } as const;
  const budget = { kind: "compute.budget", detail: "compute" } as const;
  for (const actions of [[setup, swap], [swap, setup], [memo, budget, swap, memo]]) {
    assert.deepEqual(compact(actions), [["Sell", "1.000000001 SOL"], ["Minimum received", "59.000001 USDC"]]);
  }
});

test("venue registration and collateral steps are separate from an order", () => {
  const { collateral, sizeUsd, ...other } = open;
  const order = { ...other, venue: move.venue, settle: "sync", sizeBase: "0.000000001" } satisfies DecodedAction;
  const registration = { kind: "perp.account", account: move.account, venue: move.venue, op: "create" } satisfies DecodedAction;
  assert.deepEqual(compact([registration, move, order]), [["Position size", "0.000000001 SOL short"], ["Collateral deposit", "3.000001 USDC"]]);
  assert.deepEqual(compact([move, move, order]), [["Position size", "0.000000001 SOL short"]]);
  assert.deepEqual(compact([{ ...move, direction: "withdraw" }]), [["Collateral withdrawal", "3.000001 USDC"]]);
  assert.deepEqual(compact(examples.pay), [["Transfer total", "3.000000001 SOL"]]);
});
