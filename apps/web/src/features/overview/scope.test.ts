import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureData } from "../../data/fixture/index.ts";
import { hero, links, vaultRows } from "./model.ts";
import { attributedHoldings, coverageLabel, covers, fundedSource, holdingAmounts, selectedVault, trackedVaults } from "./scope.ts";
import { sparse } from "./tests/sparse.ts";

test("sparse coverage is ordered by actual index, includes limited and explicitly added addresses", () => {
  const { snapshot, overview } = sparse(createFixtureData());
  const choices = trackedVaults(snapshot);
  assert.deepEqual(choices.map(v => v.index), [0, 7, 255]);
  assert.equal(coverageLabel(choices), "Vaults 0, 7, 255");
  assert.equal(coverageLabel([...choices, { index: 18 }]), "4 tracked vaults");
  assert.equal(covers(overview, choices), true);
  assert.equal(hero(overview, null).navUsd, "172.75");
  assert.deepEqual(vaultRows(overview).map(v => [v.index, v.valueUsd]), [[0, "0"], [7, "172.75"], [255, "0"]]);
  assert.deepEqual(vaultRows(undefined, snapshot).map(v => v.valueUsd), [undefined, undefined, undefined]);
  assert.equal(fundedSource(overview.balances, null), 7);
  assert.equal(fundedSource(overview.balances, 0), undefined);
  assert.equal(fundedSource(overview.balances, 255), undefined);
  assert.equal(links.findVault(snapshot.multisig), `/s/${snapshot.multisig}/assets?findVault=1`);
});

test("an invalid request or a removed vault never chooses index zero or the last remaining vault", () => {
  const choices = trackedVaults(sparse(createFixtureData()).snapshot);
  for (const request of [["7", "7"], ["7", "0"], ["256"], [""], ["01"], [" 7"], ["1"], ["-1"]]) {
    const result = selectedVault(request, choices);
    assert.ok(result.invalid);
    assert.equal(result.current, undefined);
  }
  assert.ok(selectedVault(["7"], choices.slice(0, 1)).invalid);
  assert.equal(selectedVault(["255"], choices).current?.index, 255);
  assert.equal(selectedVault([], choices).current, undefined);
  assert.equal(selectedVault(["all"], choices).current, undefined);
  assert.equal(selectedVault([], choices.slice(1, 2)).current?.index, 7);
});

test("malformed rosters and omitted spending-limit vaults cannot produce duplicate totals or addresses", () => {
  const { snapshot } = sparse(createFixtureData());
  const seven = snapshot.vaults.find(v => v.index === 7)!;
  for (const vaults of [
    [...snapshot.vaults, seven],
    [...snapshot.vaults, { ...seven, index: 8 }],
    [...snapshot.vaults, { index: 256, address: snapshot.multisig }],
    snapshot.vaults.filter(v => v.index !== 255),
  ]) assert.deepEqual(trackedVaults({ ...snapshot, vaults }), []);
});

test("both spot and venue rows must refer to the tracked owner and index", () => {
  const { snapshot, overview } = createFixtureData();
  const choices = trackedVaults(snapshot);
  assert.equal(covers(overview, choices), true);
  for (const holder of ["vault", "jupiter", "percolator"]) {
    const balances = overview.balances.map(row => row.holder === holder ? { ...row, owner: snapshot.multisig } : row);
    assert.equal(covers({ ...overview, balances }, choices), false);
  }
  assert.equal(covers(overview, choices.slice(0, 1)), false);
  assert.equal(covers(overview, trackedVaults(sparse(createFixtureData()).snapshot)), false);
  const missing = overview.balances.filter(b => b.holder !== "vault" || b.vaultIndex === 0);
  assert.equal(attributedHoldings(missing, choices), false);
  assert.equal(covers({ ...overview, balances: missing }, choices), false);
});

test("fallback quantities use raw vault amounts with no venue equity, price or invented currency", () => {
  const { overview } = createFixtureData();
  const amounts = overview.balances.map(b => ({ ...b, valueUsd: undefined, price: undefined }));
  assert.equal(holdingAmounts(amounts, null), "7.0000\u00a0SOL · 15,230.00\u00a0USDC");
  assert.equal(holdingAmounts(amounts, 1), "3,000.00\u00a0USDC");
  assert.doesNotMatch(holdingAmounts(amounts, 0), /\$/);
  assert.equal(fundedSource(amounts.filter(b => b.holder !== "vault"), null), undefined);
  assert.equal(fundedSource(amounts, 1), 1);
  assert.equal(fundedSource(amounts, null), 0);
});
