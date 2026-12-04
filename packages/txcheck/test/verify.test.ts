import { test } from "node:test";
import assert from "node:assert/strict";
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import type { PreparedTx } from "@opensquadron/contracts";
import { verifyPrepared } from "../src/index.ts";
import type { TxRefusalCode } from "../src/index.ts";
import {
  EXECUTE_REMAINING,
  INDEX,
  MULTISIG,
  VAULT,
  approve,
  build,
  bytesOf,
  configCreate,
  createKey,
  cuLimit,
  cuPrice,
  execute,
  innerTransfer,
  member,
  multisig,
  oracle,
  other,
  preludeIx,
  preludeProgram,
  proposalCreate,
  recipient,
  vaultCreate,
  withBytes,
} from "./support/build.ts";

const K = member.toBase58();

function ok(p: PreparedTx, signer = K) {
  const r = verifyPrepared(p, signer, { expect: { multisig: MULTISIG.toBase58() } });
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.refusal));
  return r.tx;
}
function refused(p: PreparedTx, code: TxRefusalCode, signer = K) {
  const r = verifyPrepared(p, signer);
  assert.equal(r.ok ? "accepted" : r.refusal.code, code, r.ok ? "" : JSON.stringify(r.refusal));
}

// ---- accepted ----

test("accepts create, proposal and approval in one v0 transaction", () => {
  const tx = ok(build({ purpose: "proposal.create", instructions: [cuLimit(300_000), vaultCreate(member), proposalCreate(member), approve(member)], computeUnitLimit: 300_000 }));
  assert.deepEqual(tx.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create", "proposal_approve"]);
  assert.equal(tx.squads[0]?.innerMessage?.accountKeys[0], VAULT.toBase58());
});

test("accepts a legacy approval, a rejection and a cancel through v2", () => {
  ok(build({ purpose: "proposal.vote", instructions: [approve(member)], legacy: true }));
  ok(build({ purpose: "proposal.vote", instructions: [multisig.instructions.proposalReject({ multisigPda: MULTISIG, transactionIndex: INDEX, member, memo: "no" })] }));
  ok(build({ purpose: "proposal.vote", instructions: [multisig.instructions.proposalCancelV2({ multisigPda: MULTISIG, transactionIndex: INDEX, member })] }));
});

test("accepts approve and execute together, and an execute with a signer-free prelude", () => {
  ok(build({ purpose: "proposal.vote", instructions: [approve(member), execute(member, EXECUTE_REMAINING)] }));
  const tx = ok(build({ purpose: "proposal.execute", instructions: [cuLimit(600_000), cuPrice(1000), preludeIx(), execute(member, EXECUTE_REMAINING)], computeUnitLimit: 600_000, preludePrograms: [preludeProgram] }));
  assert.equal(tx.prelude.length, 1);
  assert.equal(tx.computeBudget.priorityFeeLamports, "600");
});

test("accepts an execute that loads its inner accounts from a lookup table", () => {
  const table = new AddressLookupTableAccount({
    key: Keypair.fromSeed(new Uint8Array(32).fill(40)).publicKey,
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [recipient, oracle] },
  });
  const remaining = [{ pubkey: table.key, isSigner: false, isWritable: false }, ...EXECUTE_REMAINING];
  const tx = ok(build({ purpose: "proposal.execute", instructions: [execute(member, remaining)], lookups: [table] }));
  assert.equal(tx.message.lookups.length, 1);
});

test("accepts a config proposal, a squadron creation with its create key, buffer steps and a close", () => {
  ok(build({ purpose: "proposal.create", instructions: [configCreate(member), proposalCreate(member)] }));
  const programConfig = multisig.getProgramConfigPda({})[0];
  const create = multisig.instructions.multisigCreateV2({
    treasury: other,
    creator: member,
    multisigPda: MULTISIG,
    configAuthority: null,
    threshold: 1,
    members: [{ key: member, permissions: multisig.types.Permissions.all() }],
    timeLock: 900,
    createKey,
    rentCollector: VAULT,
  });
  assert.equal(create.keys[0]?.pubkey.toBase58(), programConfig.toBase58());
  const tx = ok(build({ purpose: "squadron.create", instructions: [create], transactionIndex: null }));
  assert.deepEqual(tx.signers, [K, createKey.toBase58()]);

  const bufferPda = bufferAddress(3);
  const chunk = new Uint8Array(40).fill(1);
  const createBuf = multisig.generated.createTransactionBufferCreateInstruction(
    { multisig: MULTISIG, transactionBuffer: bufferPda, creator: member, rentPayer: member },
    { args: { bufferIndex: 3, vaultIndex: 0, finalBufferHash: new Array(32).fill(0), finalBufferSize: 80, buffer: chunk } },
  );
  ok(build({ purpose: "buffer.step", instructions: [createBuf], transactionIndex: null }));
  const extendBuf = multisig.generated.createTransactionBufferExtendInstruction({ multisig: MULTISIG, transactionBuffer: bufferPda, creator: member }, { args: { buffer: chunk } });
  ok(build({ purpose: "buffer.step", instructions: [extendBuf], transactionIndex: null }));

  ok(build({ purpose: "accounts.close", instructions: [multisig.instructions.vaultTransactionAccountsClose({ multisigPda: MULTISIG, rentCollector: VAULT, transactionIndex: INDEX })] }));
});

/** Buffer PDA from the seeds in the Squads source, derived with web3.js. */
function bufferAddress(index: number): PublicKey {
  const enc = new TextEncoder();
  return PublicKey.findProgramAddressSync(
    [enc.encode("multisig"), MULTISIG.toBytes(), enc.encode("transaction_buffer"), member.toBytes(), Uint8Array.of(index)],
    multisig.PROGRAM_ID,
  )[0];
}

// ---- bytes ----

test("refuses trailing bytes, non-canonical lengths, oversize and bad base64", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const b = bytesOf(p);
  refused(withBytes(p, Uint8Array.from([...b, 0])), "trailingBytes");
  // signature count 1 written in two bytes
  refused(withBytes(p, Uint8Array.from([0x81, 0x00, ...b.subarray(1)])), "notCanonical");
  refused(withBytes(p, new Uint8Array(1233)), "tooLarge");
  refused({ ...p, txB64: p.txB64.replace(/=*$/, "") + "@" }, "malformed");
  refused(withBytes(p, b.subarray(0, b.length - 3)), "malformed");
});

// ---- keys ----

test("refuses a fee payer other than the connected key", () => {
  refused(build({ purpose: "proposal.vote", instructions: [approve(member)], payer: other }), "wrongFeePayer");
  refused({ ...build({ purpose: "proposal.vote", instructions: [approve(member)] }), feePayer: other.toBase58() }, "wrongFeePayer");
});

test("refuses a second signer outside squadron creation, and undeclared signers", () => {
  const twoSigners = build({ purpose: "proposal.vote", instructions: [approve(member), approve(other)] });
  refused(twoSigners, "unexpectedSigner");
  refused({ ...build({ purpose: "proposal.vote", instructions: [approve(member)] }), requiredSigners: [other.toBase58()] }, "declarationMismatch");
});

test("refuses a pre-signed slot for the connected key", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const b = bytesOf(p);
  b[1] = 7;
  refused(withBytes(p, b), "unexpectedSignature");
});

// ---- allow-list ----

test("refuses an extra instruction", () => {
  const steal = SystemProgram.transfer({ fromPubkey: member, toPubkey: other, lamports: 1 });
  refused(build({ purpose: "proposal.vote", instructions: [approve(member), steal] }), "instructionNotAllowed");
});

test("refuses Squads instructions outside the purpose, repeated or out of order", () => {
  refused(build({ purpose: "proposal.vote", instructions: [vaultCreate(member)] }), "squadsInstructionNotAllowed");
  const cancelV1 = multisig.instructions.proposalCancel({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  refused(build({ purpose: "proposal.vote", instructions: [cancelV1] }), "squadsInstructionNotAllowed");
  refused(build({ purpose: "proposal.create", instructions: [proposalCreate(member), vaultCreate(member)] }), "squadsInstructionOrder");
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member), approve(member)] }), "squadsInstructionOrder");
  refused(build({ purpose: "proposal.execute", instructions: [cuLimit(1000)] }), "squadsInstructionOrder");
  const unknown = new TransactionInstruction({ programId: multisig.PROGRAM_ID, keys: [], data: Buffer.alloc(8, 1) });
  refused(build({ purpose: "proposal.vote", instructions: [unknown] }), "unknownSquadsInstruction");
});

test("refuses a transaction whose declared Squads list differs from its bytes", () => {
  const p = build({ purpose: "proposal.create", instructions: [vaultCreate(member), proposalCreate(member)] });
  refused({ ...p, squadsInstructions: ["vault_transaction_create"] }, "declarationMismatch");
});

test("refuses compute budget mismatches and an excessive priority fee", () => {
  refused(build({ purpose: "proposal.vote", instructions: [cuLimit(200_000), approve(member)], computeUnitLimit: 100_000 }), "computeBudgetMismatch");
  refused(build({ purpose: "proposal.vote", instructions: [cuLimit(200_000), cuLimit(200_000), approve(member)], computeUnitLimit: 200_000 }), "computeBudgetMismatch");
  refused(build({ purpose: "proposal.vote", instructions: [cuLimit(1_400_000), cuPrice(10_000_000n), approve(member)], computeUnitLimit: 1_400_000 }), "priorityFeeTooHigh");
  // without a limit instruction the fee is charged on the worst case
  refused(build({ purpose: "proposal.vote", instructions: [cuPrice(100_000_000n), approve(member)] }), "priorityFeeTooHigh");
});

test("refuses a prelude outside an execute, after it, or naming the signer", () => {
  refused(build({ purpose: "proposal.vote", instructions: [preludeIx(), approve(member)], preludePrograms: [preludeProgram] }), "preludeNotAllowed");
  refused(build({ purpose: "proposal.execute", instructions: [execute(member, EXECUTE_REMAINING), preludeIx()], preludePrograms: [preludeProgram] }), "preludeNotAllowed");
  refused(build({ purpose: "proposal.execute", instructions: [preludeIx([oracle, member]), execute(member, EXECUTE_REMAINING)], preludePrograms: [preludeProgram] }), "preludeTouchesSigner");
  refused(build({ purpose: "proposal.execute", instructions: [execute(member, EXECUTE_REMAINING)], preludePrograms: [SystemProgram.programId] }), "declarationMismatch");
});

test("refuses lookup tables outside an execute", () => {
  const table = new AddressLookupTableAccount({
    key: Keypair.fromSeed(new Uint8Array(32).fill(41)).publicKey,
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [MULTISIG] },
  });
  refused(build({ purpose: "proposal.vote", instructions: [approve(member)], lookups: [table] }), "lookupTableNotAllowed");
});

// ---- Squads accounts ----

test("refuses a wrong PDA", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member, INDEX + 1n)] });
  refused(p, "wrongPda");
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member, { index: INDEX + 1n })] }), "wrongPda");
});

test("refuses another multisig, another index, and another member", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const r = verifyPrepared(p, K, { expect: { multisig: other.toBase58() } });
  assert.equal(r.ok ? "accepted" : r.refusal.code, "wrongMultisig");
  refused({ ...p, multisig: VAULT.toBase58() }, "wrongMultisig");
  const r2 = verifyPrepared(p, K, { expect: { transactionIndex: "8" } });
  assert.equal(r2.ok ? "accepted" : r2.refusal.code, "wrongTransactionIndex");
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member), proposalCreate(member, INDEX + 1n)] }), "wrongTransactionIndex");
  // the member account is someone else, who is not a signer; the connected key only pays
  const ix = approve(member);
  ix.keys[1] = { pubkey: other, isSigner: false, isWritable: true };
  refused(build({ purpose: "proposal.vote", instructions: [ix] }), "wrongMember");
});

test("refuses an execute that hands the signer to the proposed instructions", () => {
  refused(build({ purpose: "proposal.execute", instructions: [execute(member, [...EXECUTE_REMAINING, { pubkey: member, isSigner: false, isWritable: true }])] }), "signerInRemainingAccounts");
});

test("refuses a vault message that needs a signature from outside the vault", () => {
  const msg = innerTransfer(member);
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member, { message: msg }), proposalCreate(member)] }), "innerSignerNotVault");
});

test("refuses a squadron created with a config authority", () => {
  const create = multisig.instructions.multisigCreateV2({
    treasury: other,
    creator: member,
    multisigPda: MULTISIG,
    configAuthority: other,
    threshold: 1,
    members: [{ key: member, permissions: multisig.types.Permissions.all() }],
    timeLock: 0,
    createKey,
    rentCollector: null,
  });
  refused(build({ purpose: "squadron.create", instructions: [create], transactionIndex: null }), "controlledMultisig");
});

test("refuses instruction data with bytes after its arguments", () => {
  const ix = approve(member);
  ix.data = Buffer.concat([ix.data, Buffer.from([0])]);
  refused(build({ purpose: "proposal.vote", instructions: [ix] }), "instructionDataMalformed");
});

test("never throws, whatever the input", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const r = verifyPrepared({ ...p, purpose: "nonsense" as never }, K);
  assert.equal(r.ok ? "accepted" : r.refusal.code, "declarationMismatch");
  const r2 = verifyPrepared(p, "not-a-key");
  assert.equal(r2.ok ? "accepted" : r2.refusal.code, "wrongFeePayer");
});
