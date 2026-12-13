import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../fixture/index.ts";
import { combineHistory, ledgerLifetime } from "./windows.ts";

test("an older slice cannot replace a previously displayed active decision", () => {
  const row = createFixtureData().proposals[0]!;
  const head = { ...row, index: "9007199254740992" };
  const newer = { ...row, index: "9007199254740993" };
  assert.deepEqual(combineHistory([
    { rows: [head, newer], before: newer.index, checkedOpen: true, requestedAt: 111 },
    { rows: [{ ...head, status: "cancelled" }, row], before: null, checkedOpen: false, requestedAt: 222 },
  ]), [newer, head, row]);
});

test("only matching Activity observations share a display window and slow reads use up that window", () => {
  const state = { data: { requestedAt: 1000, scope: "same" }, dataUpdatedAt: 8000 };
  assert.equal(ledgerLifetime(state, "same", 60_000, 22_000), 53_000);
  assert.equal(ledgerLifetime(state, "same", 600_000, 12_000), 53_000);
  assert.equal(ledgerLifetime(state, "same", 15_000, 10_000), 8_000);
  assert.equal(ledgerLifetime(state, "newer-head", 60_000, 10_000), 0);
  assert.equal(ledgerLifetime({ dataUpdatedAt: 8000 }, "same", 60_000, 10_000), 0);
  assert.equal(ledgerLifetime(state, "same", 60_000, 7999), 0);
  for (const dataUpdatedAt of [999, 61_000, 92_000, NaN]) {
    assert.equal(ledgerLifetime({ ...state, dataUpdatedAt }, "same", 60_000, 100_000), 0);
  }
});

