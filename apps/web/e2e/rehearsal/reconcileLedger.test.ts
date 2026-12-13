import assert from "node:assert/strict";
import test from "node:test";
import { VersionedTransaction } from "@solana/web3.js";
import { SolanaRpc } from "@opensquadron/solana";
import { TOKEN, USDC } from "@opensquadron/testkit";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { LocalHistory } from "./localHistory.ts";
import { inspectMember, reconciliation } from "./reconcileLedger.ts";
import { encodeBase58 } from "../support/wallet.ts";

for (const funded of [true, false]) test("paired recorder captures real CPI with " + (funded ? "existing" : "new") + " account", async () => {
  const history = new LocalHistory();
  const chain = await startRehearsalChain(history);
  try {
    const round = reconciliation(chain, history, funded);
    let current = "";
    for (const step of ["created", "voted", "approved", "executed"] as const) {
      if (step === "executed") chain.advanceClock({ secs: 65n, slots: 165n });
      const signer = step === "created" || step === "voted" ? chain.voter1 : chain.voter2;
      const expected = step === "created" ? round.run.ledger.expected :
        await round.expected(step === "executed" ? "execute" : "approve", signer.publicKey);
      const tx = new VersionedTransaction(expected);
      const wire = () => Buffer.from(tx.serialize()).toString("base64");
      inspectMember(wire(), expected, false);
      tx.sign([signer]);
      current = inspectMember(wire(), expected, true);
      assert.equal(current, encodeBase58(tx.signatures[0]!));
      const endpoint = new URL(chain.endpoints[0]);
      assert.equal(endpoint.hostname, "127.0.0.1");
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", credentials: "omit", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "sendTransaction", params: [wire(), { encoding: "base64" }] }),
      });
      const body = await response.json();
      assert(!body.error, body.error?.message);
      assert.equal(body.result, current);
      round.check(step);
    }
    assert(await round.evidence(current) > 0);
    assert.equal(new Set(history.signatures()).size, 4);
    const account = round.run.destination.toBase58();
    const rpc = new SolanaRpc([...chain.endpoints], { retries: 0, batchSize: 1, projectionReads: false });
    const references = () => rpc.getSignaturesForAddressVerified(account, { commitment: "finalized", limit: 3 });
    const found = await references();
    assert(found.read.match && found.signatures.length === 1 && found.signatures[0]?.signature === current);
    const inspect = (signature: string) => rpc.getTransactionVerified(signature, {
      commitment: "finalized", includeStaticHeader: true,
      balanceFor: { kind: "token", address: account, owner: round.run.owner,
        mint: USDC.toBase58(), program: TOKEN.toBase58(), decimals: 6 },
    });
    const original = await inspect(current);
    assert(original.read.match);
    assert.deepEqual(original.balance, funded ? { kind: "observed", beforeRaw: "2654320", afterRaw: "3654321" }
      : { kind: "unavailable", reason: "token-before" });
    assert.deepEqual((await inspect(history.signatures()[2]!)).balance, { kind: "unavailable", reason: "unrelated" });
    history.fault = "duplicate";
    await assert.rejects(references);
    history.fault = "lag";
    assert.equal((await inspect(current)).transaction, null);
    for (const mode of ["missing", "failed", "disagree"] as const) {
      if (mode === "disagree" && !funded) continue;
      history.fault = mode;
      const result = await inspect(current);
      assert.deepEqual(result.balance, { kind: "unavailable", reason: mode === "disagree" ? "different" : mode });
    }
    delete history.fault;
    assert.deepEqual((await inspect(current)).balance, original.balance);
    round.check("executed");
  } finally {
    await chain.close();
  }
});
