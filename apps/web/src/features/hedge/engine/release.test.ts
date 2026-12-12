import { test } from "node:test";
import assert from "node:assert/strict";
import { utils } from "@sqds/multisig";
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import type { InnerPlan, PerpQuote } from "@opensquadron/contracts";
import { phoenixTraderAddress, quote as phoenixQuote } from "@opensquadron/venue-phoenix";
import { makeTraderAccount, recordingMeta } from "@opensquadron/venue-phoenix/testing";
import { ledgerData, LEDGER } from "../ledger.ts";
import { phoenixChain } from "../fixtures/phoenixChain.ts";
import { createFixtureChain, fixtureQuote } from "./fixture.ts";
import { compileVaultMessage, prepareHedgeProposal, QUOTE_TTL, submitHedgeProposal, type SubmitInput } from "./build.ts";
import { checkReceipt, clearReceipt, parseReceipt, rawReceipt, receiptKey, saveReceipt, withReceiptLock, type Receipt } from "./receipt.ts";

function sdkBytes(plan: InnerPlan, vault: string) {
  const vaultPda = new PublicKey(vault);
  const message = new TransactionMessage({
    payerKey: vaultPda, recentBlockhash: PublicKey.default.toBase58(),
    instructions: plan.instructions.map(ix => new TransactionInstruction({
      programId: new PublicKey(ix.programId), keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
      data: Buffer.from(ix.dataB64, "base64"),
    })),
  });
  return Uint8Array.from(utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: [], vaultPda }));
}

async function fixture(kind: "jupiter" | "phoenix" | "deposit" = "jupiter") {
  const { snapshot, markets } = ledgerData();
  const member = Keypair.generate(), creator = member.publicKey.toBase58();
  snapshot.members[0] = { ...snapshot.members[0]!, key: creator, initiate: true, vote: false, execute: false };
  const now = recordingMeta.observedAt;
  const vault = snapshot.vaults[0]!.address;
  const rpc = kind === "jupiter" ? createFixtureChain(snapshot) : phoenixChain(snapshot, makeTraderAccount({
    address: phoenixTraderAddress(vault, 0, 0), authority: vault, collateralQuoteLots: kind === "deposit" ? 0n : 50_000_000n,
  }));
  const request = { side: "short", symbol: "SOL", notionalUsd: "6", collateralUsd: "10", maxSlippageBps: 50 } as const;
  const quote = kind === "jupiter" ? fixtureQuote(request, markets.find(m => m.venue === "jupiter")!, now) :
    await phoenixQuote({ rpc, now }, request);
  const state = { fresh: quote as PerpQuote, now, current: true, signs: 0, receipts: 0 };
  const build = { rpc, snapshot, quote, creator, now, refreshQuote: async () => state.fresh, heldSol: LEDGER.heldSol };
  const prepared = await prepareHedgeProposal(build);
  const submit: SubmitInput = {
    rpc, prepared, now: () => state.now, pollMs: 0, current: () => state.current,
    signTransaction: async tx => { state.signs++; tx.sign([member]); return tx; },
    onSigned: () => { state.receipts++; },
  };
  return { state, build, submit, snapshot, vault, prepared, rpc };
}

for (const kind of ["jupiter", "phoenix", "deposit"] as const) {
  test(kind + " matches Squads SDK and creates one proposal without approving", async () => {
    const { vault, prepared, submit, rpc, state } = await fixture(kind);
    const expected = sdkBytes(prepared.plan, vault);
    assert.deepEqual(compileVaultMessage(prepared.plan, vault), expected);
    const create = prepared.checked.squads[0]!.decoded;
    if (create.name !== "vault_transaction_create") return assert.fail();
    assert.deepEqual(Uint8Array.from(create.args.transactionMessage), expected);
    assert.deepEqual(prepared.checked.squads.map(ix => ix.name), ["vault_transaction_create", "proposal_create"]);
    assert.equal(prepared.step, kind === "deposit" ? "deposit" : "open");
    await submitHedgeProposal(submit);
    assert.deepEqual([state.signs, state.receipts, rpc.sent.length], [1, 1, 1]);
  });
}

for (const issue of ["expired quote", "future quote", "expired blockhash", "fee increase", "height changed", "permission revoked", "identity changed",
  "permission revoked in wallet", "identity changed in wallet", "price drift in wallet", "expired quote in wallet",
  "signature corruption", "message substitution", "plan mutated"] as const) {
  test(issue + " blocks the proposal", async () => {
    const { state, submit, prepared, snapshot, rpc } = await fixture();
    if (issue === "expired quote") state.now += QUOTE_TTL;
    if (issue === "future quote") state.fresh = { ...state.fresh, observedAt: state.now + 1 };
    if (issue === "expired blockhash") submit.broadcast = {
      endpoints: [rpc, rpc], checkBlockhashExpiry: async () => ({
        state: "expired", heights: [prepared.height + 1, prepared.height + 2], endpoints: ["https://fixture-a.invalid", "https://fixture-b.invalid"], blockHeight: prepared.height + 1, slots: [prepared.height + 10, prepared.height + 11],
      }),
    };
    if (issue === "fee increase") state.fresh = { ...state.fresh, feeUsd: "50" };
    if (issue === "height changed") prepared.prepared.lastValidBlockHeight++;
    if (issue === "permission revoked") snapshot.members[0]!.initiate = false;
    if (issue === "identity changed") state.current = false;
    if (issue === "plan mutated") prepared.plan.instructions[0]!.dataB64 = "AAAA";
    const sign = submit.signTransaction;
    submit.signTransaction = async tx => {
      if (issue === "permission revoked in wallet") snapshot.members[0]!.initiate = false;
      if (issue === "identity changed in wallet") state.current = false;
      if (issue === "price drift in wallet") state.fresh = { ...state.fresh, expectedPrice: "1" };
      if (issue === "expired quote in wallet") state.now += QUOTE_TTL;
      if (issue === "message substitution") tx.message.recentBlockhash = snapshot.multisig;
      const signed = await sign(tx);
      if (issue === "signature corruption") signed.signatures[0]!.fill(9);
      return signed;
    };
    await assert.rejects(submitHedgeProposal(submit));
    const reached = issue.includes("in wallet") || issue === "signature corruption" || issue === "message substitution";
    assert.deepEqual([state.signs, state.receipts, rpc.sent.length], [reached ? 1 : 0, 0, 0]);
  });
}

test("a projected balance cannot change the ratio or authorize excess collateral", async () => {
  const { build, state } = await fixture();
  await assert.rejects(prepareHedgeProposal({ ...build, heldSol: "5" }));
  await assert.rejects(prepareHedgeProposal({ ...build, ratioPct: 50 }), /hedge ratio/);
  const quote = { ...build.quote, request: { ...build.quote.request, collateralUsd: "500" } };
  await assert.rejects(prepareHedgeProposal({ ...build, quote }), /USDC/);
  assert.equal(state.signs, 0);
});

test("a linked USD target cannot exceed holdings even inside the price band at wallet return", async () => {
  const { state, build, submit, rpc } = await fixture();
  // A $6 short fits 1.9976 SOL at 3.01. A 0.33% decline fits the 50 bps band but
  // leaves $5.9928 of spot SOL. The fixed target may not use the ratio planner's tolerance.
  const market = ledgerData().markets.find(m => m.venue === "jupiter")!;
  const price = (value: string) => fixtureQuote(build.quote.request, {
    ...market, mark: { ...market.mark, value, observedAt: state.now, sourceAt: state.now },
  }, state.now);
  const quote = price("3.01"), down = price("3");
  await assert.rejects(prepareHedgeProposal({ ...build, quote: down }), /verified SOL holdings/);
  const prepared = await prepareHedgeProposal({ ...build, quote });
  state.fresh = quote;
  await assert.rejects(submitHedgeProposal({ ...submit, prepared, signTransaction: async tx => {
    const signed = await submit.signTransaction(tx);
    state.fresh = down;
    return signed;
  } }), /verified SOL holdings/);
  assert.deepEqual([state.signs, state.receipts, rpc.sent.length], [1, 0, 0]);
});

test("a saved receipt is public only, cannot be overwritten, and resumes without a second broadcast", async () => {
  const { submit, prepared, snapshot, rpc } = await fixture();
  const key = receiptKey(snapshot.multisig);
  const sent = await submitHedgeProposal(submit);
  const entry: Receipt = { ...sent, index: prepared.index, step: "open", venue: "jupiter", lastValidBlockHeight: prepared.height };
  assert.equal(parseReceipt("{"), null);
  assert.equal(parseReceipt(JSON.stringify({ ...entry, index: "-1" })), null);
  assert.equal(parseReceipt(JSON.stringify({ ...entry, signature: "bad" })), null);
  await withReceiptLock(key, async () => {
    await assert.rejects(withReceiptLock(key, async () => false));
    saveReceipt(key, Object.assign({}, entry, { signedB64: "private" }));
  });
  assert.throws(() => saveReceipt(key, entry));
  await assert.rejects(withReceiptLock(key, async () => false));
  assert.deepEqual(parseReceipt(rawReceipt(key)), entry);
  assert.doesNotMatch(rawReceipt(key)!, /private|signedB64/);
  assert.equal(await checkReceipt({ rpc: () => rpc }, entry, new AbortController().signal), "confirmed");
  assert.equal(rpc.sent.length, 1);
  clearReceipt(key, "wrong");
  assert.ok(rawReceipt(key));
  clearReceipt(key, entry.signature);
  assert.equal(rawReceipt(key), null);
});
