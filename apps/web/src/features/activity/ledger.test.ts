import assert from "node:assert/strict";
import test from "node:test";
import { createFixtureData } from "../../data/fixture/index.ts";
import { freshLedger, validLedger, ledgerScope } from "./ledger.ts";

const { proposals, snapshot } = createFixtureData();
const first = proposals[0]!;
const { multisig } = snapshot;

test("strict ledger accepts sparse exact u64 indices and empty histories", () => {
  assert.ok(validLedger(multisig, []));
  assert.ok(validLedger(multisig, [...proposals, { ...first, index: "18446744073709551615" }]));
});

test("another squadron, repeated or invalid indices and endpoint disagreement cannot be exported", () => {
  for (const index of ["1a", "0", "01", "-1", "18446744073709551616", first.index]) {
    assert.ok(!validLedger(multisig, [...proposals, { ...first, index }]));
  }
  assert.ok(!validLedger(snapshot.members[0]!.key, proposals));
  assert.ok(!validLedger(multisig, [{ ...first, read: { ...first.read, match: false } }]));
});

test("both observations must be recent and neither can be missing or in the future", () => {
  const now = 100_000;
  assert.ok(freshLedger(now, now, now - 60_000));
  for (const t of [0, NaN, now + 1, now - 60_001]) {
    assert.ok(!freshLedger(now, t, now));
    assert.ok(!freshLedger(now, now, t));
  }
});

test("a later slot alone can reuse a display, a different group, status, vote or account cannot", () => {
  const original = ledgerScope(snapshot, [first]);
  const later = { ...first, read: { ...first.read, accounts: first.read.accounts.map(a => ({ ...a, slot: a.slot + 100 })) } };
  assert.equal(ledgerScope({ ...snapshot, slot: snapshot.slot + 100 }, [later]), original);
  assert.notEqual(ledgerScope({ ...snapshot, threshold: snapshot.threshold + 1 }, [first]), original);
  assert.notEqual(ledgerScope({ ...snapshot, transactionIndex: "999999" }, [first]), original);
  assert.notEqual(ledgerScope({ ...snapshot, staleTransactionIndex: "999999" }, [first]), original);
  assert.notEqual(ledgerScope(snapshot, []), original);
  for (const row of [
    { ...first, status: first.status === "executed" ? "approved" as const : "executed" as const },
    { ...first, approved: [...first.approved, snapshot.multisig] },
    { ...first, read: { ...first.read, match: false } },
    { ...first, read: { ...first.read, accounts: [...first.read.accounts,
      { address: snapshot.multisig, dataHash: "a".repeat(64), slot: 2 }] } },
  ]) assert.notEqual(ledgerScope(snapshot, [row]), original);
});
