import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { RECIPIENT, TREASURER } from "./check/constants.ts";
import { createBank } from "./dev/bank.ts";
import { planTransfer, prepareCreate, toTransaction, verifiedReply, verifiedSubmission } from "./engine.ts";
import { forgetSubmission, readSubmission, rememberSubmission, submissionKey } from "./pending.ts";
import { readSubmission as readReceipt, submissionKey as receiptKey } from "./receipt.ts";

const key = submissionKey("Mainnet", TREASURER);

test("the read-only receipt path shares Send's parser and only checks the requested storage key", () => {
  assert.equal(readReceipt, readSubmission);
  assert.equal(receiptKey, submissionKey);
  const record = { signature: "1".repeat(63) + "2", index: "18446744073709551615", lastValidBlockHeight: 1 };
  const reads: string[] = [];
  const store = (value: string | null) => ({
    getItem(k: string) { reads.push(k); return value; },
    setItem() { assert.fail("reader must not store"); },
    removeItem() { assert.fail("reader must not remove"); },
  });
  const legacy = store(JSON.stringify(record));
  assert.deepEqual(readReceipt(key, { current: store(null), legacy }), { kind: "pending", receipt: record });
  assert.deepEqual(reads, [key, key]);
  reads.length = 0;
  assert.deepEqual(readReceipt(key, { current: store("invalid"), legacy }), { kind: "invalid" });
  assert.deepEqual(reads, [key]);
});

function memory() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

async function payment() {
  const signer = Keypair.generate();
  const payer = signer.publicKey.toBase58();
  const bank = createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 2, timeLock: 0, members: [{ key: payer, mask: 7 }, { key: TREASURER, mask: 7 }],
    rentCollector: null, vaultLamports: 1_000_000_000n, tokens: [],
  });
  const input = { multisig: bank.multisig, vaultIndex: 0, creator: payer, asset: { mint: "SOL", decimals: 9 },
    amount: "0.05", recipient: RECIPIENT, memo: "" };
  const planned = await planTransfer(bank.rpc, input);
  const made = await prepareCreate(bank.rpc, input, planned, false);
  assert.ok(made.ok);
  const tx = toTransaction(made.value.prepared);
  tx.sign([signer]);
  return { payer, tx, value: made.value };
}

test("capture one signed packet, verify the payer, reject corruption and preserve the immutable bytes", async () => {
  const { payer, tx, value } = await payment();
  const original = tx.serialize();
  const serialize = tx.serialize.bind(tx);
  let reads = 0;
  tx.serialize = () => { reads++; return serialize(); };
  const entry = verifiedReply(value, payer, tx);
  assert.ok(entry);
  assert.equal(reads, 1);
  assert.equal(verifiedReply(value, TREASURER, tx), null);
  tx.signatures[0]![0] = tx.signatures[0]![0]! ^ 1;
  assert.equal(verifiedReply(value, payer, tx), null);
  assert.equal(verifiedSubmission(entry), true);
  assert.deepEqual(Buffer.from(entry.signedB64, "base64"), Buffer.from(original));
  assert.equal(verifiedSubmission({ ...entry, signedB64: value.prepared.txB64 }), false);
  assert.equal(verifiedSubmission({ ...entry, signature: "1".repeat(64) }), false);
});

test("a verified proposal reserves a public receipt once, even with competing writes or old status checks", async () => {
  const { payer, tx, value } = await payment();
  const entry = verifiedReply(value, payer, tx)!;
  const stores = { current: memory(), legacy: memory() };
  assert.equal(rememberSubmission(key, { ...entry, signature: "1".repeat(64) }, stores), false);
  assert.deepEqual(readSubmission(key, stores), { kind: "empty" });
  assert.equal(rememberSubmission(key, entry, stores), true);
  assert.equal(rememberSubmission(key, entry, stores), false);
  const text = stores.current.getItem(key)!;
  assert.deepEqual(JSON.parse(text), { signature: entry.signature, index: "1", lastValidBlockHeight: value.prepared.lastValidBlockHeight });
  forgetSubmission(key, "unrelated", stores);
  assert.equal(stores.current.getItem(key), text);
  forgetSubmission(key, entry.signature, stores);
  assert.equal(readSubmission(key, stores).kind, "empty");
  stores.legacy.setItem(key, text);
  assert.equal(readSubmission(key, stores).kind, "pending");
  assert.equal(rememberSubmission(key, entry, stores), false);
  forgetSubmission(key, entry.signature, stores);
  assert.equal(readSubmission(key, stores).kind, "empty");
});

test("bad records and failed writes cannot authorize a second signature or a handoff", async () => {
  const { payer, tx, value } = await payment();
  const entry = verifiedReply(value, payer, tx)!;
  const current = memory();
  const valid = { index: "1", signature: entry.signature, lastValidBlockHeight: 1 };
  for (const record of ["{", "", "x".repeat(513), ...[
    { ...valid, index: "0" }, { ...valid, signature: "1".repeat(64) }, { ...valid, signature: "a" },
    { ...valid, lastValidBlockHeight: 0 }, { ...valid, unsigned: "hidden" },
  ].map(v => JSON.stringify(v))]) {
    current.setItem(key, record);
    assert.equal(readSubmission(key, { current }).kind, "invalid");
    assert.equal(rememberSubmission(key, entry, { current }), false);
    assert.equal(current.getItem(key), record);
  }
  current.removeItem(key);
  assert.equal(readSubmission(key, null).kind, "unavailable");
  assert.equal(rememberSubmission(key, entry, null), false);
  for (const setItem of [() => {}, () => { throw new Error("Quota exceeded"); }]) {
    assert.equal(rememberSubmission(key, entry, { current: { ...current, setItem } }), false);
  }
});
