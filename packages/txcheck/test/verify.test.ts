import { test } from "node:test";
import assert from "node:assert/strict";
import { AddressLookupTableAccount, Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import type { PreparedTx, SignIntent, VerifyOptions } from "@opensquadron/contracts";
import { verifyPrepared } from "../src/index.ts";
import type { TxRefusalCode } from "../src/index.ts";
import {
  EXECUTE_REMAINING,
  INDEX,
  MULTISIG,
  PERCOLATOR,
  VAULT,
  approve,
  argsWithoutMemo,
  bufferCreate,
  bufferExtend,
  build,
  bytesOf,
  configCreate,
  configPayload,
  createKey,
  cuLimit,
  cuPrice,
  execute,
  innerTransfer,
  intent,
  member,
  messageBytes,
  multisig,
  oracle,
  other,
  preludeIx,
  preludeProgram,
  proposalCreate,
  recipient,
  vaultCreate,
  vaultTxAccount,
  venuePrelude,
  withBytes,
} from "./support/build.ts";

const K = member.toBase58();
/** The vault transaction at the test index, as the device read it: a transfer from vault 0. */
const TX = { transactionAccount: vaultTxAccount() };
const PAYLOAD = messageBytes();
const vote = (action: "approve" | "reject" | "cancel" | "approveAndExecute" | "execute" | "close") => intent(action, PAYLOAD);

function ok(p: PreparedTx, i: SignIntent, options: VerifyOptions = {}, signer = K) {
  const r = verifyPrepared(p, signer, i, options);
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.refusal));
  return r.tx;
}
function refused(p: PreparedTx, i: SignIntent, code: TxRefusalCode, options: VerifyOptions = {}, signer = K) {
  const r = verifyPrepared(p, signer, i, options);
  assert.equal(r.ok ? "accepted" : r.refusal.code, code, r.ok ? "" : JSON.stringify(r.refusal));
}

// ---- accepted ----

test("accepts create, proposal and approval in one v0 transaction", () => {
  const p = build({ purpose: "proposal.create", instructions: [cuLimit(300_000), vaultCreate(member), proposalCreate(member), approve(member)], computeUnitLimit: 300_000 });
  const tx = ok(p, intent("vault.createAndApprove", PAYLOAD));
  assert.equal(tx.action, "vault.createAndApprove");
  assert.deepEqual(tx.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create", "proposal_approve"]);
  assert.equal(tx.squads[0]?.innerMessage?.accountKeys[0], VAULT.toBase58());
});

test("accepts a legacy approval, a rejection and a cancel through v2", () => {
  ok(build({ purpose: "proposal.vote", instructions: [approve(member)], legacy: true }), vote("approve"), TX);
  ok(build({ purpose: "proposal.vote", instructions: [multisig.instructions.proposalReject({ multisigPda: MULTISIG, transactionIndex: INDEX, member, memo: "no" })] }), vote("reject"), TX);
  ok(build({ purpose: "proposal.vote", instructions: [multisig.instructions.proposalCancelV2({ multisigPda: MULTISIG, transactionIndex: INDEX, member })] }), vote("cancel"), TX);
});

test("accepts approve and execute together, and an execute with a signer-free venue prelude", () => {
  ok(build({ purpose: "proposal.vote", instructions: [approve(member), execute(member, EXECUTE_REMAINING)] }), vote("approveAndExecute"), TX);
  // API change: the prelude program now comes from the verifier's allow-list (Percolator), not from the transaction
  const p = build({ purpose: "proposal.execute", instructions: [cuLimit(600_000), cuPrice(1000), venuePrelude(), execute(member, EXECUTE_REMAINING)], computeUnitLimit: 600_000, preludePrograms: [PERCOLATOR] });
  const tx = ok(p, vote("execute"), TX);
  assert.equal(tx.prelude.length, 1);
  assert.equal(tx.computeBudget.priorityFeeLamports, "600");
});

test("accepts an execute that loads its inner accounts from a lookup table", () => {
  const table = new AddressLookupTableAccount({
    key: Keypair.fromSeed(new Uint8Array(32).fill(40)).publicKey,
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [recipient, oracle] },
  });
  const remaining = [{ pubkey: table.key, isSigner: false, isWritable: false }, ...EXECUTE_REMAINING];
  const tx = ok(build({ purpose: "proposal.execute", instructions: [execute(member, remaining)], lookups: [table] }), vote("execute"), TX);
  assert.equal(tx.message.lookups.length, 1);
});

test("accepts a config proposal, a squadron creation with its create key, buffer steps and a close", () => {
  ok(build({ purpose: "proposal.create", instructions: [configCreate(member), proposalCreate(member)] }), intent("config.create", configPayload()));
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
  const tx = ok(build({ purpose: "squadron.create", instructions: [create], transactionIndex: null }), intent("squadron.create", argsWithoutMemo(create)));
  assert.deepEqual(tx.signers, [K, createKey.toBase58()]);

  // API change: buffer steps carry a real message, name the index it will be created at, and are checked
  // against the complete message the device built
  const full = messageBytes();
  const write = intent("buffer.write", full);
  ok(build({ purpose: "buffer.step", instructions: [bufferCreate(member, full, full.subarray(0, 40), { bufferIndex: 3 })] }), write, { vaultMessage: full });
  ok(build({ purpose: "buffer.step", instructions: [bufferExtend(member, full.subarray(40), 3)] }), write, { vaultMessage: full });

  const close = multisig.instructions.vaultTransactionAccountsClose({ multisigPda: MULTISIG, rentCollector: VAULT, transactionIndex: INDEX });
  ok(build({ purpose: "accounts.close", instructions: [close] }), vote("close"), TX);
});

// ---- bytes ----

test("refuses trailing bytes, non-canonical lengths, oversize and bad base64", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const b = bytesOf(p);
  const i = vote("approve");
  refused(withBytes(p, Uint8Array.from([...b, 0])), i, "trailingBytes", TX);
  // signature count 1 written in two bytes
  refused(withBytes(p, Uint8Array.from([0x81, 0x00, ...b.subarray(1)])), i, "notCanonical", TX);
  refused(withBytes(p, new Uint8Array(1233)), i, "tooLarge", TX);
  refused({ ...p, txB64: p.txB64.replace(/=*$/, "") + "@" }, i, "malformed", TX);
  refused(withBytes(p, b.subarray(0, b.length - 3)), i, "malformed", TX);
});

// ---- keys ----

test("refuses a fee payer other than the connected key", () => {
  refused(build({ purpose: "proposal.vote", instructions: [approve(member)], payer: other }), vote("approve"), "wrongFeePayer", TX);
  refused({ ...build({ purpose: "proposal.vote", instructions: [approve(member)] }), feePayer: other.toBase58() }, vote("approve"), "wrongFeePayer", TX);
});

test("refuses a second signer outside squadron creation, and undeclared signers", () => {
  const twoSigners = build({ purpose: "proposal.vote", instructions: [approve(member), approve(other)] });
  refused(twoSigners, vote("approve"), "unexpectedSigner", TX);
  refused({ ...build({ purpose: "proposal.vote", instructions: [approve(member)] }), requiredSigners: [other.toBase58()] }, vote("approve"), "declarationMismatch", TX);
});

test("refuses a pre-signed slot for the connected key", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const b = bytesOf(p);
  b[1] = 7;
  refused(withBytes(p, b), vote("approve"), "unexpectedSignature", TX);
});

// ---- allow-list ----

test("refuses an extra instruction", () => {
  const steal = SystemProgram.transfer({ fromPubkey: member, toPubkey: other, lamports: 1 });
  refused(build({ purpose: "proposal.vote", instructions: [approve(member), steal] }), vote("approve"), "instructionNotAllowed", TX);
});

test("refuses Squads instructions outside the action, repeated or out of order", () => {
  refused(build({ purpose: "proposal.vote", instructions: [vaultCreate(member)] }), vote("approve"), "squadsInstructionNotAllowed", TX);
  const cancelV1 = multisig.instructions.proposalCancel({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  refused(build({ purpose: "proposal.vote", instructions: [cancelV1] }), vote("cancel"), "squadsInstructionNotAllowed", TX);
  refused(build({ purpose: "proposal.create", instructions: [proposalCreate(member), vaultCreate(member)] }), intent("vault.create", PAYLOAD), "squadsInstructionOrder");
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member), approve(member)] }), intent("vault.createAndApprove", PAYLOAD), "squadsInstructionOrder");
  refused(build({ purpose: "proposal.execute", instructions: [cuLimit(1000)], computeUnitLimit: 1000 }), vote("execute"), "squadsInstructionOrder", TX);
  const unknown = new TransactionInstruction({ programId: multisig.PROGRAM_ID, keys: [], data: Buffer.alloc(8, 1) });
  refused(build({ purpose: "proposal.vote", instructions: [unknown] }), vote("approve"), "unknownSquadsInstruction", TX);
});

test("refuses a transaction whose declared Squads list differs from its bytes", () => {
  const p = build({ purpose: "proposal.create", instructions: [vaultCreate(member), proposalCreate(member)] });
  refused({ ...p, squadsInstructions: ["vault_transaction_create"] }, intent("vault.create", PAYLOAD), "declarationMismatch");
});

test("refuses compute budget mismatches and an excessive priority fee", () => {
  const i = vote("approve");
  refused(build({ purpose: "proposal.vote", instructions: [cuLimit(200_000), approve(member)], computeUnitLimit: 100_000 }), i, "computeBudgetMismatch", TX);
  refused(build({ purpose: "proposal.vote", instructions: [cuLimit(200_000), cuLimit(200_000), approve(member)], computeUnitLimit: 200_000 }), i, "computeBudgetMismatch", TX);
  refused(build({ purpose: "proposal.vote", instructions: [cuLimit(1_400_000), cuPrice(10_000_000n), approve(member)], computeUnitLimit: 1_400_000 }), i, "priorityFeeTooHigh", TX);
  // without a limit instruction the fee is charged on the worst case
  refused(build({ purpose: "proposal.vote", instructions: [cuPrice(100_000_000n), approve(member)] }), i, "priorityFeeTooHigh", TX);
});

test("refuses a prelude outside a vault execute, after it, naming the signer, or from a program off the allow-list", () => {
  const i = vote("execute");
  refused(build({ purpose: "proposal.vote", instructions: [venuePrelude(), approve(member)], preludePrograms: [PERCOLATOR] }), vote("approve"), "preludeNotAllowed", TX);
  refused(build({ purpose: "proposal.execute", instructions: [execute(member, EXECUTE_REMAINING), venuePrelude()], preludePrograms: [PERCOLATOR] }), i, "preludeNotAllowed", TX);
  refused(build({ purpose: "proposal.execute", instructions: [venuePrelude([oracle, member]), execute(member, EXECUTE_REMAINING)], preludePrograms: [PERCOLATOR] }), i, "preludeTouchesSigner", TX);
  refused(build({ purpose: "proposal.execute", instructions: [execute(member, EXECUTE_REMAINING)], preludePrograms: [SystemProgram.programId] }), i, "declarationMismatch", TX);
  // a program the transaction declares for itself is not on the verifier's list
  refused(build({ purpose: "proposal.execute", instructions: [preludeIx(), execute(member, EXECUTE_REMAINING)], preludePrograms: [preludeProgram] }), i, "instructionNotAllowed", TX);
});

test("refuses lookup tables outside an execute", () => {
  const table = new AddressLookupTableAccount({
    key: Keypair.fromSeed(new Uint8Array(32).fill(41)).publicKey,
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [MULTISIG] },
  });
  refused(build({ purpose: "proposal.vote", instructions: [approve(member)], lookups: [table] }), vote("approve"), "lookupTableNotAllowed", TX);
});

// ---- Squads accounts ----

test("refuses a wrong PDA", () => {
  refused(build({ purpose: "proposal.vote", instructions: [approve(member, INDEX + 1n)] }), vote("approve"), "wrongPda", TX);
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member, { index: INDEX + 1n }), proposalCreate(member)] }), intent("vault.create", PAYLOAD), "wrongPda");
});

test("refuses another multisig, another index, and another member", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  refused(p, intent("approve", PAYLOAD, { multisig: other }), "wrongMultisig", TX);
  refused({ ...p, multisig: VAULT.toBase58() }, vote("approve"), "wrongMultisig", TX);
  refused(p, intent("approve", PAYLOAD, { index: 8n }), "wrongTransactionIndex", TX);
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member), proposalCreate(member, INDEX + 1n)] }), intent("vault.create", PAYLOAD), "wrongTransactionIndex");
  // the member account is someone else, who is not a signer; the connected key only pays
  const ix = approve(member);
  ix.keys[1] = { pubkey: other, isSigner: false, isWritable: true };
  refused(build({ purpose: "proposal.vote", instructions: [ix] }), vote("approve"), "wrongMember", TX);
});

test("refuses an execute that hands the signer to the proposed instructions", () => {
  refused(build({ purpose: "proposal.execute", instructions: [execute(member, [...EXECUTE_REMAINING, { pubkey: member, isSigner: false, isWritable: true }])] }), vote("execute"), "signerInRemainingAccounts", TX);
});

test("refuses a vault message that needs a signature from outside the vault", () => {
  const msg = innerTransfer(member);
  refused(build({ purpose: "proposal.create", instructions: [vaultCreate(member, { message: msg }), proposalCreate(member)] }), intent("vault.create", messageBytes(msg)), "innerSignerNotVault");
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
  refused(build({ purpose: "squadron.create", instructions: [create], transactionIndex: null }), intent("squadron.create", argsWithoutMemo(create)), "controlledMultisig");
});

test("refuses instruction data with bytes after its arguments", () => {
  const ix = approve(member);
  ix.data = Buffer.concat([ix.data, Buffer.from([0])]);
  refused(build({ purpose: "proposal.vote", instructions: [ix] }), vote("approve"), "instructionDataMalformed", TX);
});

test("never throws, whatever the input", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const r = verifyPrepared({ ...p, purpose: "nonsense" as never }, K, vote("approve"), TX);
  assert.equal(r.ok ? "accepted" : r.refusal.code, "declarationMismatch");
  const r2 = verifyPrepared(p, "not-a-key", vote("approve"), TX);
  assert.equal(r2.ok ? "accepted" : r2.refusal.code, "wrongFeePayer");
  for (const bad of [undefined, null, {}, { ...vote("approve"), action: "steal" }, { ...vote("approve"), payloadHash: "00" }] as unknown as SignIntent[]) {
    const r3 = verifyPrepared(p, K, bad, TX);
    assert.equal(r3.ok ? "accepted" : r3.refusal.code, "declarationMismatch");
  }
  const r4 = verifyPrepared(undefined as unknown as PreparedTx, K, vote("approve"), TX);
  assert.equal(r4.ok, false);
});

test("the intent is required: the v1.1 call shape is refused", () => {
  const p = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  const old = (verifyPrepared as unknown as (p: PreparedTx, k: string, o: unknown) => ReturnType<typeof verifyPrepared>)(p, K, { expect: { multisig: MULTISIG.toBase58() } });
  assert.equal(old.ok ? "accepted" : old.refusal.code, "declarationMismatch");
  assert.equal(verifyPrepared(p, K, vote("approve"), {}).ok, false, "a vote without the transaction account that was shown");
});
