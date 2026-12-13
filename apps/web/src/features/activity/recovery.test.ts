import assert from "node:assert/strict";
import { test } from "node:test";
import { readReceipt, receiptKey, reserveReceipt, removeReceipt } from "./recovery.ts";

function setup() {
  const records = new Map<string, string>();
  const store = {
    getItem(key: string) { return records.get(key) ?? null; },
    setItem(key: string, v: string) { records.set(key, v); },
    removeItem(key: string) { records.delete(key); },
  };
  const key = receiptKey("mainnet-beta", "squad", "4", "member");
  const receipt = { signature: "1".repeat(63) + "2", lastValidBlockHeight: 421,
    collector: "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf" };
  return { key, receipt, records, store };
}

test("recovery is isolated by network, squadron, proposal and signing wallet", () => {
  const { key, receipt, store } = setup();
  assert.equal(reserveReceipt(store, key, receipt), true);
  for (const other of [receiptKey("devnet", "squad", "4", "member"), receiptKey("mainnet-beta", "second", "4", "member"),
    receiptKey("mainnet-beta", "squad", "2", "member"), receiptKey("mainnet-beta", "squad", "4", "other")]) {
    assert.deepEqual(readReceipt(store, other), { kind: "empty" });
  }
});

test("only a public receipt survives. No signed wire, private endpoints or stale replacement", () => {
  const { key, receipt, store, records } = setup();
  const untrusted = { ...receipt, signedB64: "unused", endpoints: ["one", "two"] };
  assert.equal(reserveReceipt(store, key, untrusted), true);
  assert.deepEqual(readReceipt(store, key), { kind: "pending", receipt });
  assert.deepEqual(JSON.parse(records.get(key)!), receipt);
  assert.equal(reserveReceipt(store, key, { ...receipt, signature: "1".repeat(63) + "4" }), false);
  for (const patch of [{ signature: "other" }, { collector: "another" }, { lastValidBlockHeight: 444 }]) {
    assert.equal(removeReceipt(store, key, { ...receipt, ...patch }), false);
    assert.equal(readReceipt(store, key).kind, "pending");
  }
  for (const bad of [null, { ...store, getItem() { throw new Error(); } }, { ...store, removeItem() {} },
    { ...store, removeItem() { throw new Error(); } }]) {
    assert.equal(removeReceipt(bad, key, receipt), false);
    assert.deepEqual(readReceipt(store, key), { kind: "pending", receipt });
  }
  assert.equal(removeReceipt(store, key, receipt), true);
  assert.equal(readReceipt(store, key).kind, "empty");
});

test("lost, broken and unreadable storage cannot admit a second claim", () => {
  const { key, receipt, store, records } = setup();
  for (const input of [null, { ...store, getItem() { throw new Error(); } },
    { ...store, setItem() {} }, { ...store, setItem() { throw new Error(); } }]) {
    assert.equal(reserveReceipt(input, key, receipt), false);
  }
  for (const raw of ["", "{", "null", JSON.stringify({ ...receipt, signature: "1".repeat(64) }),
    JSON.stringify({ ...receipt, lastValidBlockHeight: -1 }), JSON.stringify({ ...receipt, collector: "bad" }),
    JSON.stringify({ ...receipt, signed: "ignore" })]) {
    records.set(key, raw);
    assert.equal(readReceipt(store, key).kind, "invalid");
    assert.equal(reserveReceipt(store, key, receipt), false);
    assert.equal(records.get(key), raw);
  }
});
