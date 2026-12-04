import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { decodeStoredMessage, describe } from "@opensquadron/decode";
import { associatedTokenAddress } from "@opensquadron/solana";
import { encodeVaultMessage, verifyPrepared } from "@opensquadron/txcheck";
import { createBank } from "./dev/bank.ts";
import { carriedTransfer, planTransfer, prepareCreate, SendStop, simulatePlanned, sameMessage, toTransaction } from "./engine.ts";
import type { TransferInput } from "./engine.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const usdc = { mint: USDC, symbol: "USDC", decimals: 6 } as const;
const sol = { mint: "SOL", symbol: "SOL", decimals: 9 } as const;
const creator = Keypair.generate().publicKey.toBase58();
const other = Keypair.generate().publicKey.toBase58();
const recipient = Keypair.generate().publicKey.toBase58();

function bank() {
  return createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 2,
    timeLock: 600,
    members: [{ key: creator, mask: 7 }, { key: other, mask: 6 }],
    rentCollector: null,
    vaultLamports: 7_000_000_000n,
    tokens: [{ mint: USDC, decimals: 6, raw: 12_230_000_000n }],
  });
}

const input = (b: ReturnType<typeof bank>, over: Partial<TransferInput>): TransferInput => ({
  multisig: b.multisig, vaultIndex: 0, creator, asset: usdc, amount: "25", recipient, memo: "", ...over,
});

/** The transfer a built proposal carries, decoded from the checked bytes. */
function carried(checked: { squads: { innerMessage?: Parameters<typeof encodeVaultMessage>[0] }[] }) {
  const inner = checked.squads[0]?.innerMessage;
  assert.ok(inner);
  return decodeStoredMessage(encodeVaultMessage(inner), { encoding: "compact" });
}

test("an SPL transfer to a new recipient: plan, simulate, build, check, decode", async () => {
  const b = bank();
  const i = input(b, { memo: "March payroll" });
  const planned = await planTransfer(b.rpc, i);
  assert.equal(planned.createsAccount, true);
  const sim = await simulatePlanned(b.rpc, planned, creator);
  assert.equal(sim.verdict, "confirmed", JSON.stringify(sim));
  const source = associatedTokenAddress(b.vault, USDC);
  assert.equal(sim.diffs.find((d) => d.account === source)?.after, "12205000000");

  const made = await prepareCreate(b.rpc, i, planned, false);
  assert.ok(made.ok, String("ok" in made && !made.ok ? ("refusal" in made ? made.refusal.code + " " + made.refusal.message : made.stop.message) : ""));
  const { checked, intent, prepared } = made.value;
  assert.equal(intent.action, "vault.create");
  assert.equal(intent.transactionIndex, "1");
  assert.equal(checked.feePayer, creator);

  const { actions, flags } = carried(checked);
  const transfer = actions.find((a) => a.kind === "transfer");
  // The decoder names no symbol: it never infers one from an address.
  assert.deepEqual(transfer, { kind: "transfer", asset: { mint: USDC, decimals: 6 }, from: source, to: associatedTokenAddress(recipient, USDC), amount: "25" });
  assert.deepEqual(flags, []);
  assert.equal(describe({ ...transfer!, asset: usdc, to: recipient }).title.startsWith("Send 25 USDC to "), true);
  assert.equal(sameMessage(prepared, toTransaction(prepared)), true);
  assert.deepEqual(carriedTransfer(checked, i, planned), transfer);
  assert.equal(carriedTransfer(checked, { ...i, amount: "26" }, planned), null);
  assert.equal(carriedTransfer(checked, { ...i, recipient: other }, { ...planned, destination: associatedTokenAddress(other, USDC) }), null);
});

test("an SPL transfer to an existing token account carries no account create", async () => {
  const b = bank();
  const first = input(b, {});
  const p1 = await planTransfer(b.rpc, first);
  assert.equal(p1.actions.some((a) => a.kind === "token.account.create"), true);
  // Seed the recipient's account by sending to the vault itself, which has one already.
  const p2 = await planTransfer(b.rpc, input(b, { recipient: b.vault }));
  assert.equal(p2.createsAccount, false);
  assert.deepEqual(p2.actions.map((a) => a.kind), ["transfer"]);
});

test("a SOL transfer and create-and-approve", async () => {
  const b = bank();
  const i = input(b, { asset: sol, amount: "1.5" });
  const planned = await planTransfer(b.rpc, i);
  const sim = await simulatePlanned(b.rpc, planned, creator);
  assert.equal(sim.verdict, "confirmed", JSON.stringify(sim));
  const made = await prepareCreate(b.rpc, i, planned, true);
  assert.ok(made.ok, String("ok" in made && !made.ok ? ("refusal" in made ? made.refusal.code + " " + made.refusal.message : made.stop.message) : ""));
  assert.equal(made.value.intent.action, "vault.createAndApprove");
  assert.deepEqual(made.value.prepared.squadsInstructions, ["vault_transaction_create", "proposal_create", "proposal_approve"]);
  const transfer = carried(made.value.checked).actions[0];
  assert.deepEqual(transfer, { kind: "transfer", asset: sol, from: b.vault, to: recipient, amount: "1.5" });
});

test("an amount above the balance simulates as unconfirmed, never confirmed", async () => {
  const b = bank();
  const planned = await planTransfer(b.rpc, input(b, { asset: sol, amount: "9" }));
  const sim = await simulatePlanned(b.rpc, planned, creator);
  assert.notEqual(sim.verdict, "confirmed");
});

test("a key that cannot initiate is stopped before anything is built", async () => {
  const b = bank();
  await assert.rejects(planTransfer(b.rpc, input(b, { creator: other })), (e: unknown) => e instanceof SendStop && e.code === "notMember");
});

test("the check refuses a transaction whose message is not the one shown", async () => {
  const b = bank();
  const i = input(b, {});
  const planned = await planTransfer(b.rpc, i);
  const made = await prepareCreate(b.rpc, i, planned, false);
  assert.ok(made.ok);
  const other = await planTransfer(b.rpc, input(b, { amount: "26" }));
  const refused = verifyPrepared(made.value.prepared, creator, { ...made.value.intent, payloadHash: other.payloadHash });
  assert.equal(refused.ok, false);
});
