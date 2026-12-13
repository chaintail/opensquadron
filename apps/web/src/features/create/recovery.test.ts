import "../../data/live/runtime.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { createBank } from "./dev/chain.ts";
import { prepareCreation, toBase64, toTransaction } from "./engine.ts";
import { createArgs, defaultForm, newRow } from "./model.ts";
import { clearReceipt, loadReceipt, reconcile, recoveryKey, saveReceipt, validLabel } from "./recovery.ts";
import type { CreationReceipt } from "./recovery.ts";
import { signatureOf } from "./send.ts";

const MEMBER = "Gn6LJHaxqYXaW61VYQpARuJ8zUA5JBYXsdmcVmZQpmV3";

async function fixture() {
  const signer = Keypair.generate();
  const creator = signer.publicKey.toBase58();
  const bank = createBank({ creator, fee: 50_000n, confirmDelayMs: 0 });
  const form = { ...defaultForm(), rows: [{ ...newRow(1), key: MEMBER }] };
  const made = await prepareCreation(bank.rpc, createArgs(form, creator)!);
  assert.ok(made.ok);
  const { prepared, multisig } = made.value;
  const tx = toTransaction(prepared);
  tx.sign([signer]);
  const ticket: CreationReceipt = {
    creator, network: "devnet", multisig, label: "Co-op",
    createKey: prepared.requiredSigners[1]!, signature: signatureOf(tx)!,
    lastValidBlockHeight: prepared.lastValidBlockHeight, slot: 318_204_551,
  };
  const state = new Map<string, string>();
  const storage = {
    getItem: (key: string) => state.get(key) ?? null,
    setItem: (key: string, value: string) => { state.set(key, value); },
    removeItem: (key: string) => { state.delete(key); },
  };
  return { bank, ticket, storage, signed: toBase64(tx) };
}

test("only a public receipt is saved and the correct wallet and network can reopen it", async () => {
  const { ticket, storage, signed } = await fixture();
  assert.ok(saveReceipt({ ...ticket, signed } as CreationReceipt, storage));
  assert.deepEqual(loadReceipt(ticket, storage), ticket);
  assert.equal(storage.getItem(recoveryKey(ticket))?.includes(signed), false);
  assert.equal(loadReceipt({ creator: MEMBER, network: ticket.network }, storage), null);
  assert.equal(loadReceipt({ creator: ticket.creator, network: "mainnet-beta" }, storage), null);
  assert.equal(saveReceipt(ticket, storage), false);
  assert.equal(clearReceipt({ ...ticket, signature: "not-the-transaction" }, storage), false);
  assert.equal(clearReceipt(ticket, storage), true);
  assert.equal(loadReceipt(ticket, storage), null);
});

test("a broken or foreign record cannot be mistaken for no pending creation", async () => {
  const { ticket, storage } = await fixture();
  for (const change of [{ createKey: MEMBER }, { signature: "" }, { lastValidBlockHeight: -1 },
    { multisig: MEMBER }, { network: "mainnet-beta" }, { slot: 1.5 }, { label: 123 }, { creator: MEMBER }]) {
    storage.setItem(recoveryKey(ticket), JSON.stringify({ ...ticket, ...change }));
    assert.equal(loadReceipt(ticket, storage), "invalid");
    assert.equal(saveReceipt(ticket, storage), false);
  }
  assert.equal(validLabel("name\u202e"), false);
  assert.equal(validLabel("a".repeat(41)), false);
  const blocked = { ...storage, getItem: () => { throw new Error(); } };
  assert.equal(loadReceipt(ticket, blocked), "blocked");
  assert.equal(saveReceipt(ticket, blocked), false);
  storage.removeItem(recoveryKey(ticket));
  assert.equal(saveReceipt(ticket, { ...storage, setItem: () => { throw new Error(); } }), false);
});

test("a status check verifies the derived account and never rebroadcasts, even after an interruption", async () => {
  const { bank, ticket, signed } = await fixture();
  const { rpc, endpoints } = bank;
  const controller = new AbortController();
  const started = reconcile(ticket, { rpc, endpoints, signal: controller.signal }, signed);
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort();
  const first = await started;
  assert.ok(first.kind === "undecided" || first.kind === "confirmed");
  assert.equal(bank.sent.length, 1);
  for (let i = 0; i < 2; i++) {
    const restored = await reconcile(ticket, { rpc, endpoints, timeoutMs: 2000 });
    assert.equal(restored.kind, "confirmed");
    assert.equal(restored.sends, 0);
  }
  assert.equal(bank.sent.length, 1);
  const unrelated = await reconcile({ ...ticket, multisig: MEMBER }, { rpc, endpoints });
  assert.equal(unrelated.kind, "undecided");
  const foreign = await reconcile({ ...ticket, creator: Keypair.generate().publicKey.toBase58() }, { rpc, endpoints });
  assert.equal(foreign.kind, "undecided");
  const ambiguous = await reconcile(ticket, { rpc: { ...rpc, readVerified: async () => { throw new Error(); } }, endpoints });
  assert.equal(ambiguous.kind, "undecided");
});

test("expiry only frees a draft after both providers also verify that the address is absent", async () => {
  const { bank: { rpc, endpoints, sent }, ticket } = await fixture();
  const checkBlockhashExpiry = async () => ({
    state: "expired" as const, blockHeight: 1_000_000_008, heights: [1_000_000_008, 1_000_000_009] as [number, number],
    slots: [318_204_551, 318_204_551] as [number, number], endpoints: ["bank:one", "bank:two"] as [string, string],
  });
  assert.equal((await reconcile(ticket, { rpc, endpoints, checkBlockhashExpiry })).kind, "expired");
  const unavailable = { ...rpc, readVerified: async () => { throw new Error(); } };
  assert.equal((await reconcile(ticket, { rpc: unavailable, endpoints, checkBlockhashExpiry })).kind, "undecided");
  const laterExpiry = async () => ({ ...await checkBlockhashExpiry(), slots: [318_204_552, 318_204_552] as [number, number] });
  assert.equal((await reconcile(ticket, { rpc, endpoints, checkBlockhashExpiry: laterExpiry })).kind, "undecided");
  assert.equal(sent.length, 0);
});
