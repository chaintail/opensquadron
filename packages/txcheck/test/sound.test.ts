/**
 * The areas the review `review-txcheck-gemini.md` checked and found sound, ported from the reviewer's
 * `sound.review.test.ts` to the v1.2 API (API change only: every call names the intent shown and, for
 * a vote or an execute, the transaction account read; a buffer step names the complete message).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TransactionInstruction as TransactionInstructionT } from "@solana/web3.js";
import {
  AddressLookupTableAccount,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  agent,
  attacker,
  BLOCKHASH,
  buildPrepared,
  code,
  compact,
  createKey,
  createKp,
  fromWire,
  INDEX,
  member,
  MULTISIG,
  oracle,
  shown,
  squads,
  txcheck,
  VAULT0,
  wire,
  wireBytes,
} from "./support/review.ts";

const K = member.toBase58();
const A = agent.toBase58();
const TRANSFER = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
const PAYLOAD = compact(TRANSFER, VAULT0);

/** A VaultTransaction account at the review multisig holding the transfer, at any u64 index. */
function transferAccount(index: bigint = INDEX): Uint8Array {
  const [d] = squads.types.transactionMessageBeet.deserialize(Buffer.from(PAYLOAD));
  const account = squads.accounts.VaultTransaction.fromArgs({
    multisig: MULTISIG,
    creator: member,
    index: 0,
    bump: 255,
    vaultIndex: 0,
    vaultBump: 255,
    ephemeralSignerBumps: new Uint8Array(0),
    message: {
      ...d,
      instructions: d.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accountIndexes: Uint8Array.from(ix.accountIndexes), data: Uint8Array.from(ix.data) })),
      addressTableLookups: [],
    },
  });
  const bytes = Uint8Array.from(account.serialize()[0]);
  // the index follows the discriminator, the multisig and the creator
  new DataView(bytes.buffer).setBigUint64(8 + 32 + 32, index, true);
  return bytes;
}
const SHOWN = { transactionAccount: transferAccount() };

test("sound: an outer durable nonce instruction is refused, also when its program is declared as a prelude", () => {
  const nonceIx = SystemProgram.nonceAdvance({ noncePubkey: oracle, authorizedPubkey: member });
  const approveIx = squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  const plain = buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [nonceIx, approveIx] });
  assert.equal(code(txcheck.verifyPrepared(plain, K, shown("approve", PAYLOAD), SHOWN)), "instructionNotAllowed");
  const asPrelude = buildPrepared({ purpose: "proposal.execute", payer: member, instructions: [nonceIx, approveIx], preludePrograms: [SystemProgram.programId] });
  assert.equal(code(txcheck.verifyPrepared(asPrelude, K, shown("execute", PAYLOAD), SHOWN)), "instructionNotAllowed");
  const agentNonce = buildPrepared({ purpose: "proposal.create", payer: agent, instructions: [nonceIx] });
  assert.equal(code(txcheck.checkProposalOnly(agentNonce, A, shown("vault.create", PAYLOAD))), "agentInstructionForbidden");
});

test("sound: an outer v0 program id loaded through a lookup table is refused as malformed", () => {
  const table = new AddressLookupTableAccount({
    key: Keypair.fromSeed(new Uint8Array(32).fill(70)).publicKey,
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [oracle, squads.PROGRAM_ID] },
  });
  const [txPda] = squads.getTransactionPda({ multisigPda: MULTISIG, index: INDEX });
  const [propPda] = squads.getProposalPda({ multisigPda: MULTISIG, transactionIndex: INDEX });
  const execIx = squads.generated.createVaultTransactionExecuteInstruction({
    multisig: MULTISIG,
    proposal: propPda,
    transaction: txPda,
    member,
    anchorRemainingAccounts: [
      { pubkey: table.key, isSigner: false, isWritable: false },
      { pubkey: VAULT0, isSigner: false, isWritable: true },
      { pubkey: oracle, isSigner: false, isWritable: true },
    ],
  });
  const good = buildPrepared({ purpose: "proposal.execute", payer: member, instructions: [execIx], lookups: [table] });
  const parsed = wire.parseTransaction(wireBytes(good));
  const badMsg: wire.ParsedMessage = { ...parsed.message, instructions: [{ ...parsed.message.instructions[0]!, programIdIndex: parsed.message.staticKeys.length }] };
  const bad = fromWire(good, wire.encodeTransaction(parsed.signatures, badMsg));
  assert.equal(code(txcheck.verifyPrepared(bad, K, shown("execute", PAYLOAD), SHOWN)), "malformed");
});

test("sound: trailing bytes after the wire, and inside an inline vault message, are refused", () => {
  const approve = buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member })] });
  assert.equal(code(txcheck.verifyPrepared(fromWire(approve, Uint8Array.from([...wireBytes(approve), 0])), K, shown("approve", PAYLOAD), SHOWN)), "trailingBytes");

  const baseIx = squads.instructions.vaultTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: TRANSFER });
  const padded = Uint8Array.from([...PAYLOAD, 0x00]);
  const badData = Buffer.concat([baseIx.data.subarray(0, 10), Buffer.from([padded.length & 0xff, (padded.length >> 8) & 0xff, 0, 0]), padded, Buffer.from([0])]);
  const paddedIx = new TransactionInstruction({ programId: squads.PROGRAM_ID, keys: baseIx.keys, data: badData });
  const propose = squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member });
  const r = txcheck.verifyPrepared(buildPrepared({ purpose: "proposal.create", payer: member, instructions: [paddedIx, propose] }), K, shown("vault.create", padded));
  assert.equal(code(r), "innerMessageMalformed");
});

test("sound: a duplicate static key is refused", () => {
  const good = buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member })] });
  const parsed = wire.parseTransaction(wireBytes(good));
  const dupStatic: wire.ParsedMessage = {
    ...parsed.message,
    header: { ...parsed.message.header, numReadonlyUnsignedAccounts: parsed.message.header.numReadonlyUnsignedAccounts + 1 },
    staticKeys: [...parsed.message.staticKeys, parsed.message.staticKeys[parsed.message.staticKeys.length - 1]!],
  };
  assert.equal(code(txcheck.verifyPrepared(fromWire(good, wire.encodeTransaction(parsed.signatures, dupStatic)), K, shown("approve", PAYLOAD), SHOWN)), "malformed");
});

test("sound: an ephemeral signer of the right transaction passes an inline create; one of another transaction does not", () => {
  const [txPda] = squads.getTransactionPda({ multisigPda: MULTISIG, index: INDEX });
  const [eph0] = squads.getEphemeralSignerPda({ transactionPda: txPda, ephemeralSignerIndex: 0 });
  const [wrongTxPda] = squads.getTransactionPda({ multisigPda: MULTISIG, index: INDEX + 1n });
  const [wrongEph0] = squads.getEphemeralSignerPda({ transactionPda: wrongTxPda, ephemeralSignerIndex: 0 });
  const propose = squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member });
  const withSigner = (eph: typeof eph0) => {
    const msg = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.createAccount({ fromPubkey: VAULT0, newAccountPubkey: eph, lamports: 1_000_000, space: 64, programId: oracle })] });
    const create = squads.instructions.vaultTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, vaultIndex: 0, ephemeralSigners: 1, transactionMessage: msg });
    return { p: buildPrepared({ purpose: "proposal.create", payer: member, instructions: [create, propose] }), intent: shown("vault.create", compact(msg, VAULT0)) };
  };
  const good = withSigner(eph0);
  assert.equal(code(txcheck.verifyPrepared(good.p, K, good.intent)), "accepted");
  const bad = withSigner(wrongEph0);
  assert.equal(code(txcheck.verifyPrepared(bad.p, K, bad.intent)), "innerSignerNotVault");
});

test("sound: squadron.create accepts the create key's signature and refuses a pre-signed creator slot", () => {
  const createIx = squads.instructions.multisigCreateV2({
    treasury: oracle,
    createKey,
    creator: member,
    multisigPda: MULTISIG,
    configAuthority: null,
    threshold: 1,
    members: [{ key: member, permissions: squads.types.Permissions.all() }],
    timeLock: 60,
    rentCollector: VAULT0,
  });
  const partialSigned = buildPrepared({ purpose: "squadron.create", payer: member, transactionIndex: null, instructions: [createIx], partialSigners: [createKp] });
  const intent = shown("squadron.create", Uint8Array.from(createIx.data.subarray(8, createIx.data.length - 1)), { index: null });
  assert.equal(code(txcheck.verifyPrepared(partialSigned, K, intent)), "accepted");
  const b = wireBytes(partialSigned);
  b[1] = 1;
  assert.equal(code(txcheck.verifyPrepared(fromWire(partialSigned, b), K, intent)), "unexpectedSignature");
});

test("sound: agent instructions that vote, execute, spend, configure, batch, or call another program are refused", () => {
  const cases: [string, TransactionInstructionT, string][] = [
    ["approve", squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent }), "agentVoteForbidden"],
    ["reject", squads.instructions.proposalReject({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent }), "agentVoteForbidden"],
    ["cancel_v1", squads.instructions.proposalCancel({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent }), "agentVoteForbidden"],
    ["cancel_v2", squads.instructions.proposalCancelV2({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent }), "agentVoteForbidden"],
    ["config_exec", squads.instructions.configTransactionExecute({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent }), "agentExecuteForbidden"],
    [
      "spending_limit_use",
      squads.generated.createSpendingLimitUseInstruction(
        { multisig: MULTISIG, member: agent, spendingLimit: oracle, vault: VAULT0, destination: attacker, systemProgram: SystemProgram.programId },
        { args: { amount: 1, decimals: 9, memo: null } },
      ),
      "agentExecuteForbidden",
    ],
    ["batch_execute", squads.generated.createBatchExecuteTransactionInstruction({ multisig: MULTISIG, member: agent, proposal: oracle, batch: oracle, transaction: oracle }), "agentExecuteForbidden"],
    [
      "multisig_add_member",
      squads.instructions.multisigAddMember({ multisigPda: MULTISIG, configAuthority: agent, rentPayer: agent, newMember: { key: attacker, permissions: squads.types.Permissions.all() } }),
      "agentConfigForbidden",
    ],
    ["multisig_set_config_authority", squads.instructions.multisigSetConfigAuthority({ multisigPda: MULTISIG, configAuthority: agent, newConfigAuthority: attacker }), "agentConfigForbidden"],
    ["proposal_activate", squads.instructions.proposalActivate({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent }), "agentInstructionForbidden"],
    ["batch_create", squads.instructions.batchCreate({ multisigPda: MULTISIG, creator: agent, rentPayer: agent, batchIndex: INDEX, vaultIndex: 0 }), "agentInstructionForbidden"],
    ["cpi_proxy_program", new TransactionInstruction({ programId: oracle, keys: [{ pubkey: agent, isSigner: true, isWritable: true }], data: Buffer.from([1]) }), "agentInstructionForbidden"],
  ];
  for (const [label, ix, expected] of cases) {
    const p = buildPrepared({ purpose: "proposal.create", payer: agent, instructions: [ix] });
    assert.equal(code(txcheck.checkProposalOnly(p, A, shown("vault.create", PAYLOAD))), expected, label);
  }
});

test("sound: large u64 transaction indexes (2^53+1 and 2^64-1) pass and 2^64 is refused", () => {
  for (const idx of [9007199254740993n, 18446744073709551615n]) {
    const p = buildPrepared({ purpose: "proposal.vote", payer: member, transactionIndex: idx, instructions: [squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: idx, member })] });
    assert.equal(code(txcheck.verifyPrepared(p, K, shown("approve", PAYLOAD, { index: idx }), { transactionAccount: transferAccount(idx) })), "accepted", idx.toString());
  }
  const p = buildPrepared({ purpose: "proposal.vote", payer: member, transactionIndex: 1n, instructions: [squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: 1n, member })] });
  const one = { transactionAccount: transferAccount(1n) };
  assert.equal(code(txcheck.verifyPrepared({ ...p, transactionIndex: "18446744073709551616" }, K, shown("approve", PAYLOAD, { index: 1n }), one)), "declarationMismatch");
  assert.equal(code(txcheck.verifyPrepared(p, K, { ...shown("approve", PAYLOAD, { index: 1n }), transactionIndex: "18446744073709551616" }, one)), "declarationMismatch");
});

test("sound: a 1232-byte transaction is accepted, 1233 bytes are refused, and so are unpadded base64 and an overlong length", () => {
  // a vault message with a 1000-byte instruction, written in a chunk sized to fill the packet
  const big = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [new TransactionInstruction({ programId: oracle, keys: [], data: Buffer.alloc(1000, 7) })] });
  const full = compact(big, VAULT0);
  const bufPda = txcheck.transactionBufferPda(MULTISIG.toBase58(), K, 0);
  const ix = squads.generated.createTransactionBufferExtendInstruction(
    { multisig: MULTISIG, transactionBuffer: new PublicKey(bufPda), creator: member },
    { args: { buffer: full.subarray(10, 10 + 981) } },
  );
  const exact = buildPrepared({ purpose: "buffer.step", payer: member, instructions: [ix] });
  assert.equal(wireBytes(exact).length, 1232);
  const write = shown("buffer.write", full);
  assert.equal(code(txcheck.verifyPrepared(exact, K, write, { vaultMessage: full })), "accepted");
  assert.equal(code(txcheck.verifyPrepared(fromWire(exact, Uint8Array.from([...wireBytes(exact), 0])), K, write, { vaultMessage: full })), "tooLarge");
  const unpadded = { ...exact, txB64: exact.txB64.replace(/=+$/, "") };
  if (unpadded.txB64 !== exact.txB64) assert.equal(txcheck.verifyPrepared(unpadded, K, write, { vaultMessage: full }).ok, false);
  const b = wireBytes(exact);
  assert.equal(txcheck.verifyPrepared(fromWire(exact, Uint8Array.from([0x81, 0x00, ...b.subarray(1)])), K, write, { vaultMessage: full }).ok, false);
});
