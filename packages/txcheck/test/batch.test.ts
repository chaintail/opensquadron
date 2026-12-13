import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ComputeBudgetProgram, SystemProgram, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { SIGN_ACTION_PURPOSES, type PreparedTx, type SignIntent } from "@opensquadron/contracts";
import {
  checkProposalOnly, decodeBatchStopAccount, decodeTransactionAccount, isBatchAccount, isTxRefusedError,
  verifyPrepared, type TxRefusalCode,
} from "../src/index.ts";
import {
  INDEX, MULTISIG, approve, build, bytesOf, cuLimit, cuPrice, execute, intent, member, multisig, other,
  proposalCreate, recipient, sha, vaultCreate, vaultTxAccount,
} from "./support/build.ts";

const key = member.toBase58();
type Vote = "reject" | "cancel";
type Header = { index?: bigint; vault?: number; size?: number; executed?: number; creator?: PublicKey; squad?: PublicKey };

function header({ index = INDEX, vault = 0, size = 2, executed = 0, creator = other, squad = MULTISIG }: Header = {}) {
  const [, bump] = multisig.getTransactionPda({ multisigPda: squad, index });
  const [, vaultBump] = multisig.getVaultPda({ multisigPda: squad, index: vault });
  const bytes = multisig.accounts.Batch.fromArgs({
    multisig: squad, creator, index: 0, bump, vaultIndex: vault, vaultBump, size, executedTransactionIndex: executed,
  }).serialize()[0];
  // Load an exact u64 into the SDK bignum without a JS number round trip.
  bytes.writeBigUInt64LE(index, 72);
  const [account] = multisig.accounts.Batch.deserialize(bytes);
  const [encoded] = account.serialize();
  assert.deepEqual(encoded, bytes);
  return encoded;
}

function vote(action: Vote, transactionIndex = INDEX, memo?: string) {
  const make = action === "reject" ? multisig.instructions.proposalReject : multisig.instructions.proposalCancelV2;
  return make({ multisigPda: MULTISIG, member, transactionIndex, ...(memo === undefined ? {} : { memo }) });
}

function packet(instructions: TransactionInstruction[], computeUnitLimit = 0) {
  return build({ purpose: "proposal.vote", instructions, computeUnitLimit });
}

function refused(p: PreparedTx, shown: SignIntent, transactionAccount: Uint8Array | undefined, code: TxRefusalCode) {
  const result = verifyPrepared(p, key, shown, transactionAccount ? { transactionAccount } : {});
  assert.equal(result.ok ? "accepted" : result.refusal.code, code, result.ok ? "accepted" : JSON.stringify(result.refusal));
}

test("the recorded Batch decodes separately with an exact u64, progress and detached 91-byte payload", () => {
  const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/accounts.json")), "utf8")) as {
    cases: Array<{ name: string; input: { dataHex: string }; expected: { multisig: string; creator: string } }>;
  };
  const row = vectors.cases.find(v => v.name === "batch")!;
  const bytes = Buffer.from(row.input.dataHex, "hex");
  assert.equal(isBatchAccount(bytes), true);
  assert.equal(isBatchAccount(bytes.subarray(0, 8)), true);
  assert.equal(isBatchAccount(bytes.subarray(0, 7)), false);
  assert.equal(isBatchAccount(vaultTxAccount()), false);
  assert.throws(() => decodeTransactionAccount(bytes), isTxRefusedError);
  const batch = decodeBatchStopAccount(bytes);
  assert.deepEqual(batch, {
    kind: "batch", multisig: row.expected.multisig, creator: row.expected.creator, index: 9007199254740993n,
    vaultIndex: 0, size: 2, executed: 1, payload: new Uint8Array(bytes),
  });
  bytes.fill(0);
  assert.equal(Buffer.from(batch.payload).toString("hex"), row.input.dataHex);
});

test("batch decoding rejects wrong lengths, discriminator, zero index, invalid progress and noncanonical bumps", () => {
  const bytes = header();
  for (const data of [bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)]), header({ index: 0n }),
    header({ executed: 3 }), header({ squad: other }), header({ creator: SystemProgram.programId })]) {
    assert.throws(() => decodeBatchStopAccount(data), isTxRefusedError);
  }
  for (const offset of [0, 80, 82]) {
    const changed = Buffer.from(bytes);
    changed[offset] = changed[offset]! ^ 1;
    assert.throws(() => decodeBatchStopAccount(changed), isTxRefusedError);
  }
});

for (const action of ["reject", "cancel"] as const) {
  test("SDK " + action + " is bound to one unsigned member vote and the complete Batch, never to an agent", () => {
    for (const legacy of [true, false]) {
      const index = legacy ? INDEX : 0xffffffffffffffffn;
      const vaultIndex = legacy ? 0 : 255;
      const size = 0xffffffff;
      const executed = action === "reject" ? 0 : size - 1;
      const transactionAccount = header({ index, vault: vaultIndex, size, executed });
      const account = decodeBatchStopAccount(transactionAccount);
      assert.equal(account.index, index);
      assert.equal(account.size, size);
      assert.equal(account.executed, executed);
      const ix = vote(action, index);
      const p = build({ purpose: "proposal.vote", legacy, transactionIndex: index, computeUnitLimit: legacy ? 0 : 10_000,
        instructions: legacy ? [ix] : [cuLimit(10_000), cuPrice(25_000n), ix] });
      const shown = intent(action, account.payload, { index, vaultIndex });
      assert.equal(shown.payloadHash, sha(transactionAccount));
      const result = verifyPrepared(p, key, shown, { transactionAccount });
      assert.ok(result.ok, result.ok ? "" : JSON.stringify(result.refusal));
      assert.equal(result.tx.action, action);
      assert.deepEqual(result.tx.bytes, bytesOf(p));
      assert.equal(result.tx.feePayer, key);
      assert.deepEqual(result.tx.signers, [key]);
      assert.deepEqual(result.tx.squads.map(s => s.name), [action === "reject" ? "proposal_reject" : "proposal_cancel_v2"]);
      assert.deepEqual(result.tx.squads[0]!.remaining, []);
      assert.equal(result.tx.computeBudget.priorityFeeLamports, legacy ? "0" : "250");
      const agent = checkProposalOnly(p, key, shown, { transactionAccount });
      assert.equal(agent.ok ? "accepted" : agent.refusal.code, "agentVoteForbidden");
    }
  });

  test("Batch " + action + " refuses empty, complete or changed reviewed state and missing proof", () => {
    const p = packet([vote(action)]);
    const original = header();
    const shown = intent(action, original);
    refused(p, shown, undefined, "declarationMismatch");
    for (const data of [header({ size: 0 }), header({ executed: 2 })]) {
      assert.equal(decodeBatchStopAccount(data).size, decodeBatchStopAccount(data).executed);
      refused(p, intent(action, data), data, "declarationMismatch");
    }
    for (const data of [header({ size: 3 }), header({ executed: 1 }), header({ creator: recipient })]) {
      refused(p, shown, data, "declarationMismatch");
    }
    refused(p, { ...shown, payloadHash: sha(original.subarray(8)) }, original, "declarationMismatch");
    refused(p, { ...shown, vaultIndex: null }, original, "wrongPda");
    refused(p, shown, header({ vault: 1 }), "wrongPda");
    refused(p, shown, header({ index: 8n }), "wrongTransactionIndex");
    refused(p, shown, header({ squad: multisig.getMultisigPda({ createKey: other })[0] }), "wrongMultisig");
    refused(p, { ...shown, transactionIndex: "07" }, original, "declarationMismatch");
    refused(packet([vote(action, 8n)]), shown, original, "wrongPda");
    const damaged = Buffer.from(original);
    damaged[80] = damaged[80]! ^ 1;
    refused(p, intent(action, damaged), damaged, "wrongPda");
    if (action === "reject") {
      const started = header({ executed: 1 });
      refused(p, intent(action, started), started, "declarationMismatch");
    }
  });

  test("Batch " + action + " rejects another signer, memo, program, meta, extra action or changed compute budget", () => {
    const data = header();
    const shown = intent(action, data);
    const ix = vote(action);
    refused(build({ payer: other, purpose: "proposal.vote", instructions: [ix] }), shown, data, "wrongFeePayer");
    refused(packet([vote(action, INDEX, "extra")]), shown, data, "instructionDataMalformed");
    const changed = (mutate: (ix: TransactionInstruction) => void) => {
      const altered = vote(action);
      mutate(altered);
      return packet([altered]);
    };
    refused(changed(i => { i.programId = other; }), shown, data, "instructionNotAllowed");
    refused(changed(i => { i.keys[0]!.isWritable = true; }), shown, data, "wrongAccount");
    refused(changed(i => { i.keys[2]!.isWritable = false; }), shown, data, "wrongAccount");
    refused(changed(i => { i.keys[1]!.pubkey = other; }), shown, data, "unexpectedSigner");
    refused(changed(i => { i.keys[1] = { pubkey: other, isSigner: false, isWritable: true }; }), shown, data, "wrongMember");
    refused(changed(i => { i.keys.push({ pubkey: other, isSigner: false, isWritable: false }); }), shown, data, "wrongAccount");
    if (action === "cancel") {
      refused(changed(i => { i.keys[3]!.isWritable = true; }), shown, data, "wrongAccount");
      refused(changed(i => { i.keys[3]!.pubkey = other; }), shown, data, "wrongAccount");
    }
    refused(packet([vote(action === "reject" ? "cancel" : "reject")]), shown, data, "squadsInstructionNotAllowed");
    refused(packet([ix, ix]), shown, data, "squadsInstructionOrder");
    refused(packet([ix, approve(member)]), shown, data, "squadsInstructionNotAllowed");
    refused(packet([ix, execute(member, [])]), shown, data, "squadsInstructionNotAllowed");
    refused(packet([ix, SystemProgram.transfer({ fromPubkey: member, toPubkey: other, lamports: 1 })]), shown, data, "instructionNotAllowed");
    for (const instructions of [
      [ix, cuLimit(10_000), cuPrice(0)], [cuPrice(0), cuLimit(10_000), ix],
      [cuLimit(10_000), cuPrice(0), ComputeBudgetProgram.requestHeapFrame({ bytes: 32_768 }), ix],
    ]) refused(packet(instructions, 10_000), shown, data, "computeBudgetMismatch");
    refused(packet([cuLimit(10_000), cuPrice(1_000_000_000n), ix], 10_000), shown, data, "priorityFeeTooHigh");
  });
}

test("Batch evidence refuses all positive actions, closing, creating a replacement and the deprecated cancel instruction", () => {
  const data = header();
  for (const action of ["approve", "approveAndExecute", "execute", "close", "vault.create"] as const) {
    const instructions = action === "vault.create" ? [vaultCreate(member), proposalCreate(member)] : [approve(member)];
    const p = build({ purpose: SIGN_ACTION_PURPOSES[action], instructions });
    refused(p, intent(action, data), data, "squadsInstructionNotAllowed");
  }
  const deprecated = multisig.instructions.proposalCancel({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  refused(packet([deprecated]), intent("cancel", data), data, "squadsInstructionNotAllowed");
});
