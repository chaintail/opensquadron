import assert from "node:assert/strict";
import { test } from "node:test";
import { changeVaults, trackedVaults, vaultIndex, vaultKey, watchVaults } from "./vaults.ts";
import { readVaults } from "./vaultReads.ts";

const scope = { network: "mainnet-beta", multisig: "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE" } as const;
const other = { ...scope, multisig: "4w3KzE7Nh5hWyttSNfaFPECivibo3wegX8UnmybHfySF" };
const dev = { ...scope, network: "devnet" } as const;
const memory = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
};

test("accept only canonical unsigned byte indices, with zero always part of the squadron", async () => {
  for (const bad of ["", " 7", "01", "+4", "-0", "1e2", "0xf", "7.0", "١", "256", "9999", "7\n"]) assert.equal(vaultIndex(bad), null);
  const store = memory();
  for (let i = 0; i <= 255; i++) {
    assert.equal(vaultIndex(String(i)), i);
    assert.equal(await changeVaults(scope, { index: i, include: true }, store), i > 0);
  }
  assert.equal(trackedVaults(scope, store).indexes.length, 255);
  for (const index of [256, 1.5, -1, Infinity, NaN]) {
    assert.equal(await changeVaults(scope, { index, include: true }, store), false);
  }
});

test("indices are device hints split by network and squadron, with idempotent local invalidation", async () => {
  const store = memory();
  const changes: (string | null)[] = [];
  const stop = watchVaults(scope.network, m => changes.push(m));
  try {
    for (const index of [255, 7, 7]) assert.equal(await changeVaults(scope, { index, include: true }, store), true);
    assert.deepEqual(changes, [scope.multisig, scope.multisig]);
    assert.deepEqual(trackedVaults(scope, store).indexes, [7, 255]);
    assert.deepEqual(trackedVaults(dev, store).indexes, []);
    assert.deepEqual(trackedVaults(other, store).indexes, []);
    assert.equal(await changeVaults(dev, { index: 2, include: true }, store), true);
    assert.equal(changes.length, 2);
    assert.equal(await changeVaults(scope, { resetInvalid: true }, store), false);
    assert.equal(await changeVaults(scope, { index: 7, include: false }, store), true);
    assert.deepEqual(trackedVaults(scope, store).indexes, [255]);
    await changeVaults(scope, { index: 255, include: false }, store);
    assert.equal(store.getItem(vaultKey(scope)), null);
    assert.deepEqual(trackedVaults(dev, store).indexes, [2]);
  } finally { stop(); }
  await changeVaults(other, { index: 3, include: true }, store);
  assert.equal(changes.length, 4);
});

test("invalid data requires an explicit reset, and denied storage cannot pretend to save", async () => {
  const store = memory();
  const key = vaultKey(scope);
  for (const invalid of [
    "bad", "null", "x".repeat(3000), JSON.stringify({ ...dev, version: 1, indexes: [7] }),
    JSON.stringify({ ...other, version: 1, indexes: [7] }),
    ...[[0], [7, 7], [null], ["7"], [7.2], [400]].map(indexes => JSON.stringify({ ...scope, version: 1, indexes })),
  ]) {
    store.setItem(key, invalid);
    assert.deepEqual(trackedVaults(scope, store), { status: "invalid", indexes: [] });
    assert.equal(await changeVaults(scope, { index: 7, include: true }, store), false);
    assert.equal(store.getItem(key), invalid);
    assert.equal(await changeVaults(scope, { resetInvalid: true }, store), true);
  }
  const denied = () => { throw new Error("denied"); };
  assert.equal(trackedVaults(scope, { ...store, getItem: denied }).status, "unavailable");
  for (const bad of [null, { ...store, setItem: denied }, { ...store, setItem: () => {} }]) {
    assert.equal(await changeVaults(scope, { index: 7, include: true }, bad), false);
  }
});

test("reads stay bounded and preserve order, failures never become partial totals", async () => {
  const indices = Array.from({ length: 45 }, (_, i) => i);
  let busy = 0, peak = 0;
  const results = await readVaults(indices, async i => {
    peak = Math.max(peak, ++busy);
    await Promise.resolve();
    busy--;
    return i;
  });
  assert.equal(peak, 4);
  assert.deepEqual(results, indices);
  let starts = 0;
  await assert.rejects(readVaults(indices, async i => {
    starts++;
    if (i === 2) throw new Error("offline");
    return i;
  }), /offline/);
  assert.equal(starts, 4);
  await assert.rejects(readVaults(indices, async () => assert.fail("cancelled"), AbortSignal.abort()), { name: "AbortError" });
});
