import { test } from "node:test";
import assert from "node:assert/strict";
import { vaultQuery } from "./vaultRefresh.ts";

test("a changed vault invalidates these holdings and this list, leaving other squadrons and receipts alone", () => {
  const key = (name: string, multisig?: string) => ["opensquadron", "data", 5, name, { multisig }];
  for (const name of ["useSquadron", "useBalances", "useOverview", "useRisk", "usePositions", "useHealth"]) {
    assert.equal(vaultQuery(key(name, "a"), "a"), true);
    assert.equal(vaultQuery(key(name, "b"), "a"), false);
    assert.equal(vaultQuery(key(name, "b"), null), true);
  }
  assert.equal(vaultQuery(key("useSquadrons"), "a"), true);
  assert.equal(vaultQuery(key("useSettlement", "a"), "a"), false);
  assert.equal(vaultQuery(["other", "data", 5, "useSquadron", { multisig: "a" }], "a"), false);
  assert.equal(vaultQuery(key("usePrices"), null), false);
});
