import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { utils } from "@sqds/multisig";
import { associatedTokenAddress } from "@opensquadron/solana";
import { decodeVaultMessage } from "@opensquadron/txcheck";
import legacyDirect from "../../../../../tools/gates/s1/receipts/swap-ix-direct.json" with { type: "json" };
import legacyShared from "../../../../../tools/gates/s1/receipts/swap-ix-routed.json" with { type: "json" };
import { poolState } from "../swap/e2e/pools.ts";
import type { VaultMessage } from "@opensquadron/txcheck";
import { JUPITER_AGGREGATOR_PROGRAM_ID, USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { RECIPIENT } from "../send/check/constants.ts";
import type { SheetAction } from "./engine.ts";
import { amountOf, blockFor, summaryOf } from "./model.ts";
import { checkBeforeWallet } from "./intent.ts";
import { createSignFlowController, PendingStore } from "./flow.ts";
import { storedWorld, paymentMessage } from "./e2e/storedWorld.ts";

async function stored(routed = false, reverse = false, approved = false) {
  const member = Keypair.generate();
  const f = await storedWorld(member.publicKey.toBase58(), routed, reverse, approved);
  const { multisig, key, engine } = f;
  const stats = { calls: 0, checks: 0, allow: true };
  function flow(action: SheetAction, whenSigning: (tx: VersionedTransaction) => void = () => {}, store = new PendingStore()) {
    return createSignFlowController({
      engine, multisig, index: "1", action, signer: key, store, onPhase: () => {}, behindRecheckDelaysMs: [], postLandingDelaysMs: [],
      validateSwap: async () => { stats.checks++; return stats.allow; },
      signTransaction: async tx => {
        stats.calls++;
        whenSigning(tx);
        tx.sign([member]);
        return tx;
      },
    });
  }
  return { ...f, stats, flow };
}

for (const [routed, reverse, action] of [
  [false, false, "approve"], [false, true, "approveAndExecute"], [true, false, "execute"],
] as const) test("V2 signs only the reviewed " + action + " packet including vault simulation", async () => {
  const f = await stored(routed, reverse, action === "execute");
  const before = f.state.inner;
  const read = await f.read();
  assert.equal(read.actions.length, 1);
  assert.equal(read.swap?.action.kind, "swap");
  assert.equal(read.swap.action.sell.mint, f.input.sell.mint);
  assert.equal(read.swap.action.buy.mint, f.input.buy.mint);
  assert.equal(read.swap.action.sellAmount, reverse ? "0.01" : "2");
  assert.equal(read.swap.action.route, routed ? "Jupiter via Byreal → Raydium CLMM" : "Jupiter via 1DEX");
  const prepared = await f.engine.prepare(action, read, f.key);
  assert.equal(prepared.heapBytes, action === "approve" ? undefined : 262_144);
  assert.deepEqual(prepared.preludePrograms, []);
  assert.ok(checkBeforeWallet(prepared, f.key, {
    action, multisig: f.multisig, index: "1", vaultIndex: 0, payload: read.payload,
  }, read.transactionAccount).ok);
  const flow = f.flow(action);
  await flow.start();
  assert.equal(flow.phase().p, "ready");
  await flow.confirm();
  assert.equal(flow.phase().p, "done");
  assert.deepEqual(f.stats, { checks: 2, calls: 1, allow: true });
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.inner - before, 4);
  assert.equal(f.state.sent, 0);
  flow.dispose();
});

function appendTransfer(message: VaultMessage) {
  const copy = structuredClone(message);
  copy.instructions.push({
    programIdIndex: copy.accountKeys.indexOf("11111111111111111111111111111111"),
    accountIndexes: [0, 1], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
  });
  return copy;
}

test("whole message refuses a piggyback transfer, extra signer, extra key, altered fee and wrong WSOL close", async () => {
  const f = await stored();
  const m = f.message;
  const spare = structuredClone(m);
  spare.accountKeys.push(RECIPIENT);
  const fee = structuredClone(m);
  const swap = fee.instructions.find(ix => m.accountKeys[ix.programIdIndex] === JUPITER_AGGREGATOR_PROGRAM_ID)!;
  swap.data[26] = 1;
  const close = structuredClone(m);
  close.instructions.at(-1)!.accountIndexes[1] = 1;
  for (const [msg, bumps] of [[appendTransfer(m), []], [m, [1]], [spare, []], [fee, []], [close, []]] as const) {
    f.setMessage(msg, [...bumps]);
    const read = await f.read();
    assert.equal(read.swap, undefined);
    assert.equal(read.actions[0]?.kind, "unknown");
    assert.equal(blockFor("approve", read, f.key, Date.now())?.kind, "unknown");
    assert.equal(blockFor("approveAndExecute", read, f.key, Date.now())?.kind, "unknown");
    assert.equal(blockFor("execute", { ...read, status: "approved" }, f.key, Date.now())?.kind, "unknown");
    assert.equal(blockFor("reject", read, f.key, Date.now()), null);
    assert.equal(blockFor("cancel", { ...read, status: "approved" }, f.key, Date.now()), null);
  }
  const reject = f.flow("reject");
  await reject.start();
  await reject.confirm();
  assert.equal(reject.phase().p, "done");
  assert.equal(f.stats.checks, 0);
  assert.equal(f.sent.length, 1);
  reject.dispose();
});

for (const shared of [false, true]) test("legacy G-S1 " + (shared ? "shared" : "direct") + " route approves from stored bytes", async () => {
  const f = await stored(shared);
  const legacy = structuredClone(shared ? legacyShared : legacyDirect);
  if (shared) {
    // The V1 prefix includes one leading SPL program. Bind the recorded hops to local tick PDAs.
    const pools = poolState(legacy.swapInstruction.accounts.slice(1), true, false);
    for (const [address, value] of pools) f.pools.set(address, value);
  }
  const original = "72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J";
  const remap = new Map([
    [original, f.vault], [associatedTokenAddress(original, USDC_MINT), f.source],
    [associatedTokenAddress(original, WSOL_MINT), f.destination],
  ]);
  const instructions = [...legacy.setupInstructions, legacy.swapInstruction, legacy.cleanupInstruction].map(ix => new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map(k => ({ ...k, pubkey: new PublicKey(remap.get(k.pubkey) ?? k.pubkey) })),
    data: Buffer.from(ix.data, "base64"),
  }));
  const vaultPda = new PublicKey(f.vault);
  const message = new TransactionMessage({ payerKey: vaultPda, instructions, recentBlockhash: PublicKey.default.toBase58() });
  const payload = utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: shared ? f.tables : [], vaultPda });
  f.setMessage(decodeVaultMessage(Uint8Array.from(payload), 0));
  const quotes = f.state.quotes;
  const read = await f.read();
  assert.equal(read.swap?.action.sellAmount, "2");
  assert.equal(read.swap.action.buy.mint, "SOL");
  assert.equal(read.swap.action.minBuyAmount, shared ? "0.031968586" : "0.031952217");
  const flow = f.flow("approve");
  await flow.start();
  await flow.confirm();
  assert.equal(flow.phase().p, "done");
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.quotes, quotes);
  flow.dispose();
});

for (const change of ["balance", "policy", "pair", "fee", "wallet", "expired", "output", "closed", "addedTransfer", "failed simulation"] as const) {
  test("discard a delayed wallet response after " + change, async () => {
    const f = await stored();
    const flow = f.flow("approve", tx => {
      switch (change) {
        case "balance": f.state.moved = true; break;
        case "policy": f.stats.allow = false; break;
        case "pair": f.state.disagree = true; break;
        case "fee": { const fee = tx.message.compiledInstructions[1]!.data; fee[1] = fee[1]! ^ 1; break; }
        case "wallet": throw new Error("User rejected the request");
        case "expired": f.state.expired = true; break;
        case "output": f.state.low = true; break;
        case "closed": flow.dispose(); break;
        case "addedTransfer": f.setMessage(appendTransfer(f.message)); break;
        case "failed simulation": f.state.fail = true; break;
      }
    });
    await flow.start();
    await flow.confirm();
    assert.equal(f.stats.calls, 1);
    if (change !== "closed") assert.equal(flow.phase().p, "failed");
    assert.equal(f.sent.length, 0);
    flow.dispose();
  });
}

for (const reason of ["policy", "output", "mint", "program", "authority", "expired", "changed", "differentRpc"] as const) {
  test("pre-wallet swap refusal on " + reason, async () => {
    const f = await stored();
    const flow = f.flow("approve");
    await flow.start();
    assert.equal(flow.phase().p, "ready");
    switch (reason) {
      case "policy": f.stats.allow = false; break;
      case "output": f.state.low = true; break;
      case "mint": f.state.wrongMint = true; break;
      case "program": f.state.wrongProgram = true; break;
      case "authority": f.state.wrongToken = true; break;
      case "expired": f.state.expired = true; break;
      case "changed": f.state.moved = true; break;
      case "differentRpc": f.state.disagree = true; break;
    }
    await flow.confirm();
    assert.equal(f.stats.calls, 0);
    assert.equal(f.sent.length, 0);
    flow.dispose();
  });
}

test("a storage failure discards the unsent swap so a later retry cannot bypass re-review", async () => {
  const f = await stored();
  const store = new PendingStore();
  const save = store.set.bind(store);
  store.set = () => ({ status: "failed", reason: "full" });
  const flow = f.flow("approve", undefined, store);
  await flow.start();
  await flow.confirm();
  assert.equal(flow.phase().p, "blocked");
  assert.equal(f.stats.calls, 1);
  assert.equal(f.sent.length, 0);
  store.set = save;
  await flow.retry();
  assert.equal(flow.phase().p, "ready");
  assert.equal(f.stats.calls, 1);
  assert.equal(f.sent.length, 0);
  await flow.confirm();
  assert.equal(f.stats.calls, 2);
  assert.equal(f.sent.length, 1);
  flow.dispose();
});

for (const change of ["none", "before", "wallet"] as const) {
  test("two transfers bind the second recipient through local signing, change " + change, async () => {
    const f = await stored();
    const original = paymentMessage(f.vault);
    const updated = structuredClone(original);
    updated.accountKeys[2] = f.key;
    f.setMessage(original);
    const read = await f.read();
    assert.equal(read.actions.length, 2);
    assert.equal(summaryOf(read.actions), "Send to 2 addresses");
    assert.equal(amountOf(read.actions), "2.000000001 SOL");
    const flow = f.flow("approve", () => { if (change === "wallet") f.setMessage(updated); });
    try {
      await flow.start();
      assert.equal(flow.phase().p, "ready");
      if (change === "before") f.setMessage(updated);
      await flow.confirm();
      assert.equal(f.sent.length, change === "none" ? 1 : 0);
      assert.equal(f.stats.calls, change === "before" ? 0 : 1);
      assert.equal(flow.phase().p === "done", change === "none");
    } finally {
      flow.dispose();
    }
  });
}
