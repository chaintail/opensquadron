import test from "node:test";
import assert from "node:assert/strict";
import { MessageV0, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { GENESIS_HASH, requestVerifiedSignature } from "./cluster.ts";
import { defaultSettings } from "./settings.ts";
import { bindTransactionGuard, checkTransactionGuard, walletBatchHandoff, walletHandoff } from "./transactionGuard.ts";

const settings = defaultSettings({ serverUrl: "https://gateway.example" });
const transaction = () => new VersionedTransaction(new MessageV0({
  header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
  staticAccountKeys: [PublicKey.default], recentBlockhash: PublicKey.default.toBase58(),
  compiledInstructions: [], addressTableLookups: [],
}));

for (const mode of ["unbound", "current", "revoked", "throws", "bytes"] as const) {
  test("the wallet handoff checks " + mode + " after the last endpoint response", async () => {
    const tx = transaction();
    let reads = 0, prompts = 0;
    let active = true;
    if (mode !== "unbound") {
      assert.equal(bindTransactionGuard(tx, () => {
        if (mode === "throws") throw new Error("Session ended");
        return active;
      }), tx);
      bindTransactionGuard(tx, () => true);
    }
    const wallet = walletHandoff(tx, async original => {
      assert.equal(original, tx);
      assert.equal(reads, 2);
      prompts++;
      return "accepted";
    });
    const request = requestVerifiedSignature(settings, () => true, wallet, async (_url, init) => {
      if (++reads === 2) {
        if (mode === "revoked") active = false;
        if (mode === "bytes") tx.signatures[0]![0] = 1;
      }
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: GENESIS_HASH[settings.network] });
    });
    const allowed = mode === "unbound" || mode === "current";
    if (allowed) assert.equal(await request, "accepted");
    else await assert.rejects(request, /Session ended|changed or ended/);
    assert.equal(reads, 2);
    assert.equal(prompts, allowed ? 1 : 0);
  });
}

test("a batch cannot swap a bound transaction for an identical unbound copy", async () => {
  const tx = bindTransactionGuard(transaction(), () => false);
  assert.throws(() => checkTransactionGuard(tx));
  const batch = [tx];
  let prompts = 0;
  const handoff = walletBatchHandoff(batch, async () => { prompts++; });
  batch[0] = transaction();
  assert.throws(handoff, /changed/);
  batch[0] = tx;
  assert.throws(handoff, /ended/);
  assert.equal(prompts, 0);
});
