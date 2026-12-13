import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProposalView } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { activityRows, applyFilters, batchesToCheck, executedOf, isKeeper, mintsOf, reclaimable } from "./model.ts";
import type { Filters, RowInputs } from "./model.ts";
import { paymentRecords, recordsOf, toCsv, toJson } from "./export.ts";

const { proposals, snapshot } = createFixtureData();
const transfer = proposals.find(row => row.index === "2")!;
const keeper = proposals.find(row => row.index === "4")!;
const batch: ProposalView = { ...transfer, kind: "batch", index: "5", status: "executed",
  actions: [...transfer.actions, ...keeper.actions], vaultIndex: 0 };
const approved: ProposalView = { ...batch, status: "approved", index: "18446744073709551615", stale: true };
const cancelled: ProposalView = { ...batch, status: "cancelled", index: "7", vaultIndex: 1 };
const all: Filters = { kind: "all", vault: "all" };
const input: RowInputs = { snapshot, contacts: [], prices: {}, settlements: {}, labels: {} };

test("completed batch headers produce one executed proposal without fabricated item amounts or fills", () => {
  for (const actions of [[], transfer.actions, keeper.actions, batch.actions]) {
    const p = { ...batch, actions };
    const rows = activityRows([approved, cancelled, p], input);
    assert.deepEqual(rows.map(r => [r.index, r.kind, r.title]), [["5", "batch", "Batch #5"]]);
    assert.deepEqual(applyFilters(rows, { ...all, kind: "batch" }), rows);
    assert.deepEqual(applyFilters(rows, { ...all, kind: "send" }), []);
    assert.deepEqual(mintsOf([p]), []);
    assert.equal(isKeeper(p), false);
    assert.deepEqual(paymentRecords(rows), []);
    const record = recordsOf(rows)[0]!;
    for (const k of ["asset", "amount", "counterparty", "usd", "usd_price_at", "fill_signature"] as const) assert.equal(record[k], null);
    assert.deepEqual(JSON.parse(toJson(p.multisig, rows)).rows, [record]);
    assert.equal(toCsv(rows).trim().split("\n").length, 2);
  }
});

test("partly executable batches remain review links only, without an inferred payment or rent claim", () => {
  const list = [cancelled, approved, { ...batch, status: "rejected" as const }, { ...batch, status: "active" as const }];
  assert.deepEqual(executedOf(list), []);
  assert.deepEqual(activityRows(list, input), []);
  assert.deepEqual(reclaimable(list, snapshot), []);
  assert.deepEqual(batchesToCheck(list, all), [approved, cancelled]);
  assert.deepEqual(batchesToCheck(list, { ...all, search: "#18446744073709551615" }), [approved]);
  assert.deepEqual(batchesToCheck(list, { ...all, search: "7" }), [cancelled]);
  assert.deepEqual(batchesToCheck(list, { ...all, search: "Cancelled" }), [cancelled]);
  assert.deepEqual(batchesToCheck(list, { ...all, vault: 0 }), [approved]);
  assert.deepEqual(batchesToCheck(list, { ...all, kind: "batch", vault: 1 }), [cancelled]);
  assert.deepEqual(batchesToCheck(list, { ...all, kind: "send" }), []);
});
