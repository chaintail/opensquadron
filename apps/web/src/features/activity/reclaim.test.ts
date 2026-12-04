import assert from "node:assert/strict";
import { test } from "node:test";
import { VersionedTransaction } from "@solana/web3.js";
import { verifyPrepared } from "@opensquadron/txcheck";
import { FIXTURE_OBSERVED_AT } from "../../data/fixture/index.ts";
import { LocalChain } from "../sign/fixture/chain.ts";
import type { LocalScenario } from "../sign/fixture/chain.ts";
import { relocatedData } from "../sign/fixture/world.ts";
import { ClosingRpc } from "./fixture/closing.ts";
import { checkBeforeWallet, createReclaimPort, intentOf, payerSigned, sameMessage } from "./reclaim.ts";
import type { ReclaimRead } from "./reclaim.ts";

const PAYER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function setup(scenario: LocalScenario = {}) {
  const data = relocatedData();
  const chain = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: FIXTURE_OBSERVED_AT, scenario: () => scenario });
  const rpc = new ClosingRpc(chain, data.snapshot.multisig);
  const port = createReclaimPort({ rpc, decode: (tx, tables, ctx) => chain.decode(tx, tables, ctx).actions });
  return { data, chain, rpc, port, multisig: data.snapshot.multisig };
}

function signed(txB64: string): string {
  const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
  tx.signatures[0] = new Uint8Array(64).fill(7);
  return Buffer.from(tx.serialize()).toString("base64");
}

async function readOf(port: ReturnType<typeof setup>["port"], multisig: string, index: string): Promise<ReclaimRead> {
  const r = await port.read(multisig, index);
  assert.equal(r.kind, "read");
  return r as ReclaimRead;
}

test("an executed proposal closes: read from both endpoints, built here, accepted by verifyPrepared with what was shown", async () => {
  const { port, multisig, data } = setup();
  const r = await readOf(port, multisig, "4");
  assert.equal(r.status, "executed");
  assert.equal(r.blocked, null);
  assert.equal(r.collector, data.snapshot.rentCollector);
  assert.equal(r.vaultIndex, 0);
  assert.deepEqual(r.actions, data.proposals.find((p) => p.index === "4")!.actions);
  const prepared = await port.prepare(r, PAYER);
  assert.equal(prepared.purpose, "accounts.close");
  const ok = checkBeforeWallet(prepared, PAYER, r);
  assert.equal(ok.ok, true);
});

test("the intent is made from the route and the device read, never from the prepared transaction", async () => {
  const { port, multisig } = setup();
  const r = await readOf(port, multisig, "4");
  const intent = intentOf(r);
  assert.deepEqual({ ...intent, payloadHash: "" }, { action: "close", multisig, vaultIndex: 0, transactionIndex: "4", payloadHash: "" });
  assert.match(intent.payloadHash, /^[0-9a-f]{64}$/);
  const prepared = await port.prepare(r, PAYER);
  // Another proposal's payload in the intent, another index, another vault, another payer: each is refused.
  const options = { transactionAccount: r.transactionAccount };
  assert.equal(verifyPrepared(prepared, PAYER, { ...intent, payloadHash: "0".repeat(64) }, options).ok, false);
  assert.equal(verifyPrepared(prepared, PAYER, { ...intent, transactionIndex: "3" }, options).ok, false);
  assert.equal(verifyPrepared(prepared, "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj", intent, options).ok, false);
  // Without the account the device read, the check refuses rather than trusting the transaction.
  assert.equal(verifyPrepared(prepared, PAYER, intent).ok, false);
});

test("rejected and cancelled proposals close; an approved vault proposal and an open one do not", async () => {
  const { port, multisig } = setup();
  assert.equal((await readOf(port, multisig, "3")).blocked, null);
  assert.equal((await readOf(port, multisig, "2")).blocked, null);
  assert.equal((await readOf(port, multisig, "5")).blocked, "approved");
  assert.equal((await readOf(port, multisig, "6")).blocked, "open");
});

test("a close the chain received leaves nothing to reclaim", async () => {
  const { port, multisig } = setup();
  const r = await readOf(port, multisig, "4");
  const prepared = await port.prepare(r, PAYER);
  const sent = await port.send(signed(prepared.txB64));
  assert.equal((await port.confirm(sent, prepared.lastValidBlockHeight)).err, null);
  assert.deepEqual(await port.read(multisig, "4"), { kind: "gone" });
  // The other proposals are untouched.
  assert.equal((await readOf(port, multisig, "3")).status, "rejected");
});

test("every closable fixture proposal builds and passes verifyPrepared, whatever its canonical bump", async () => {
  const { port, multisig } = setup();
  for (const index of ["2", "3", "4"]) {
    const r = await readOf(port, multisig, index);
    const prepared = await port.prepare(r, PAYER);
    assert.equal(checkBeforeWallet(prepared, PAYER, r).ok, true, `proposal ${index}`);
  }
});

test("endpoints that disagree stop the read", async () => {
  const { port, multisig } = setup({ mismatch: true });
  const r = await port.read(multisig, "4");
  assert.equal(r.kind, "mismatch");
});

test("a wallet that changed the message or left the payer's slot empty is caught", async () => {
  const { port, multisig } = setup();
  const r = await readOf(port, multisig, "4");
  const prepared = await port.prepare(r, PAYER);
  const checked = Uint8Array.from(Buffer.from(prepared.txB64, "base64"));
  const good = Uint8Array.from(Buffer.from(signed(prepared.txB64), "base64"));
  assert.equal(sameMessage(checked, good), true);
  assert.equal(payerSigned(good), true);
  assert.equal(payerSigned(checked), false);
  const changed = new Uint8Array(good);
  changed[changed.length - 1] = (changed[changed.length - 1]! + 1) & 0xff;
  assert.equal(sameMessage(checked, changed), false);
});
