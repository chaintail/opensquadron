import { test, type TestContext } from "node:test";
import { settings, providers } from "../fixtures/network.ts";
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
    settings,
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

test("a saved receipt is public only, cannot be overwritten, and resumes without a second broadcast", async t => {
  const store = mockStorage(t);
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
  assert.equal(await checkReceipt({ rpc: () => rpc }, entry, { settings }), "confirmed");
  assert.equal(rpc.sent.length, 1);
  for (const patch of [{ signature: "wrong" }, { index: "25" }, { lastValidBlockHeight: 201 }, { step: "close" as const }, { venue: "phoenix" as const }]) {
    assert.equal(clearReceipt(key, { ...entry, ...patch }), false);
    assert.ok(rawReceipt(key));
  }
  store.blocked = true;
  assert.equal(clearReceipt(key, entry), false);
  store.blocked = false;
  assert.ok(rawReceipt(key));
  assert.equal(clearReceipt(key, entry), true);
  assert.equal(rawReceipt(key), null);
});

function mockStorage(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = {
    raw: null as string | null, blocked: false, full: false,
    getItem() { if (store.blocked) throw new Error(); return store.raw; },
    setItem(_key: string, value: string) { if (!store.full) store.raw = value; },
    removeItem() { if (!store.blocked) store.raw = null; },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return store;
}

const saved: Receipt = { signature: "1".repeat(63) + "2", venue: "phoenix", step: "open", index: "4", lastValidBlockHeight: 8 };

test("a pending Phoenix return excludes another proposal and survives navigation", async t => {
  mockStorage(t);
  const key = receiptKey("squad");
  const entry: Receipt = { ...saved, step: "return" };
  saveReceipt(key, entry);
  const raw = rawReceipt(key);
  assert.deepEqual(parseReceipt(raw, key), entry);
  assert.equal(parseReceipt(raw, receiptKey("squad", true)), null);
  for (const patch of [{ index: "0" }, { venue: "jupiter" }, { signedB64: "not persisted" }]) {
    assert.equal(parseReceipt(JSON.stringify({ ...entry, ...patch }), key), null);
  }
  await assert.rejects(withReceiptLock(key, async () => assert.fail("duplicate proposal")));
  assert.equal(clearReceipt(key, saved), false);
  assert.deepEqual(parseReceipt(rawReceipt(key), key), entry);
  assert.equal(clearReceipt(key, entry), true);
  assert.equal(rawReceipt(key), null);
});

test("broken, inaccessible or conflicting receipts block signing, even in another tab", async t => {
  const store = mockStorage(t);
  const key = receiptKey("squad");
  let calls = 0;
  const begin = () => withReceiptLock(key, async () => { calls++; });
  store.blocked = true;
  await assert.rejects(begin(), /site storage/);
  store.blocked = false;
  for (const raw of ["", "{", JSON.stringify({ ...saved, step: "register", index: "0" }),
    JSON.stringify({ ...saved, signedB64: "invalid" }), JSON.stringify({ ...saved, signature: "1".repeat(64) })]) {
    store.raw = raw;
    await assert.rejects(begin(), /unreadable/);
    assert.throws(() => saveReceipt(key, saved));
    assert.equal(store.raw, raw);
  }
  store.raw = null;
  store.full = true;
  assert.throws(() => saveReceipt(key, saved), /storage/);
  store.full = false;
  saveReceipt(key, saved);
  await assert.rejects(withReceiptLock(key, async () => { calls++; }, { ...saved, index: "3" }), /changed/);
  await withReceiptLock(key, async () => {
    await assert.rejects(begin(), /in progress/);
    store.raw = JSON.stringify({ ...saved, step: "close" });
    assert.equal(clearReceipt(key, saved), false);
  }, saved);
  assert.equal(calls, 0);
});

test("status refuses the wrong network, unavailable providers and a stale wallet before exposing the signature", async () => {
  let calls = 0;
  const source = { rpc: () => { calls++; throw new Error(); } };
  providers.unavailable = true;
  await assert.rejects(checkReceipt(source, saved, { settings }), /verify the network/);
  providers.unavailable = false;
  providers.wrongAt = 1;
  await assert.rejects(checkReceipt(source, saved, { settings }), /different network/);
  await assert.rejects(checkReceipt(source, saved, { settings: { ...settings, network: "devnet" } }), /Mainnet/);
  await assert.rejects(checkReceipt(source, saved, { settings, current: () => false }), /wallet or network changed/);
  assert.equal(calls, 0);
});

test("a changed wallet or another signature during lookup cannot settle a failure", async () => {
  const { rpc } = await fixture();
  let active = true;
  let mismatch = false;
  const source = { rpc: () => ({
    ...rpc, getSignatureStatuses: async () => {
      if (!mismatch) active = false;
      return [{ signature: mismatch ? "wrong" : saved.signature, slot: 5, confirmationStatus: "confirmed" as const, err: "failed" }];
    },
  }) };
  await assert.rejects(checkReceipt(source, saved, { settings, current: () => active }), /wallet or network changed/);
  active = true;
  mismatch = true;
  await assert.rejects(checkReceipt(source, saved, { settings }), /verify the signature/);
  assert.equal(rpc.sent.length, 0);
});

test("a provider change after wallet return blocks receipt reservation and broadcast", async () => {
  const { submit, rpc, state } = await fixture();
  providers.wrongAt = 1;
  await assert.rejects(submitHedgeProposal(submit), /different network/);
  assert.deepEqual([state.signs, state.receipts, rpc.sent.length], [1, 0, 0]);
});
