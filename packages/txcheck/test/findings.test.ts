/**
 * One test per finding of the independent review `review-txcheck-gemini.md` (BLOCKER-1, HIGH-1 to HIGH-4,
 * MEDIUM-1 to MEDIUM-4, LOW-1, LOW-2), ported from the reviewer's tests in
 * /tmp/claude-1000/opensquadron-review-txcheck-gemini/ to the v1.2 API, where every check is bound to
 * what the person was shown. Each test asserts the correct behaviour, so each failed on the code
 * before FIX-TXCHECK (see REVIEW-RESPONSE.md). Where the reviewer proved the stakes on LiteSVM, the
 * test proves them again before checking the verifier. Evidence accounts are read back from LiteSVM.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PublicKey as PublicKeyT, TransactionInstruction as TransactionInstructionT, TransactionMessage as TransactionMessageT } from "@solana/web3.js";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  agent,
  agentKp,
  attacker,
  BLOCKHASH,
  accountData,
  bufferPda,
  buildPrepared,
  code,
  compact,
  createKey,
  createOnChainAlt,
  fromWire,
  INDEX,
  member,
  memberKp,
  MULTISIG,
  oracle,
  preludeProgram,
  setLoadedAccountsDataSizeLimit,
  sha256,
  shown,
  signAndSend,
  squads,
  storedPayload,
  testkit,
  txcheck,
  VAULT0,
  VAULT1,
  wire,
  wireBytes,
} from "./support/review.ts";

const K = member.toBase58();
const A = agent.toBase58();
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const PERCOLATOR = new PublicKey("EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB");

function squadWithAgent(svm: testkit.Svm) {
  svm.airdrop(agent, 5_000_000_000n);
  return testkit.setupMultisig(svm, {
    member: memberKp,
    threshold: 1,
    timeLock: 0,
    members: [
      { key: member, permissions: squads.types.Permissions.all() },
      { key: agent, permissions: squads.types.Permissions.fromPermissions([squads.types.Permission.Initiate]) },
    ],
  });
}

/** An approved vault transaction draining 1 SOL to the attacker, and what the device reads of it. */
async function approvedDrain(svm: testkit.Svm, squad: testkit.TestMultisig) {
  svm.airdrop(squad.vaultPda, 2_000_000_000n);
  const vt = testkit.createVaultTransaction(svm, squad, [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: attacker, lamports: 1_000_000_000 })]);
  testkit.requireSuccess(testkit.propose(svm, squad, vt.idx));
  const data = accountData(svm, vt.transactionPda);
  const { instruction: execIx, lookupTableAccounts } = await squads.instructions.vaultTransactionExecute({
    connection: testkit.shimConnection(svm) as never,
    multisigPda: squad.multisigPda,
    transactionIndex: vt.idx,
    member,
  });
  return { vt, data, execIx, lookupTableAccounts };
}

test("BLOCKER-1a: a Reject (or an Approve) never verifies as Approve + Execute; the tampered pair drains the vault on LiteSVM", async () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp, timeLock: 0, threshold: 1 });
  const { vt, data, execIx, lookupTableAccounts } = await approvedDrain(svm, squad);
  const approveIx = squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: vt.idx, member });
  const rejectIx = squads.instructions.proposalReject({ multisigPda: squad.multisigPda, transactionIndex: vt.idx, member });
  const common = { purpose: "proposal.vote" as const, multisig: squad.multisigPda, transactionIndex: vt.idx, payer: member, blockhash: svm.latestBlockhash() };
  const tampered = buildPrepared({ ...common, instructions: [approveIx, execIx], lookups: lookupTableAccounts });
  const honest = buildPrepared({ ...common, instructions: [rejectIx] });
  const evidence = { transactionAccount: data };
  const at = { multisig: squad.multisigPda, index: vt.idx };
  const payload = storedPayload(data);

  assert.equal(code(txcheck.verifyPrepared(honest, K, shown("reject", payload, at), evidence)), "accepted");
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("reject", payload, at), evidence)), "squadsInstructionNotAllowed");
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("cancel", payload, at), evidence)), "squadsInstructionNotAllowed");
  // an approve-only choice cannot silently gain the execute
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("approve", payload, at), evidence)), "squadsInstructionNotAllowed");
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("approveAndExecute", payload, at), evidence)), "accepted");
  // a vote is bound to the content the person was shown
  assert.equal(code(txcheck.verifyPrepared(honest, K, shown("reject", new Uint8Array([1]), at), evidence)), "declarationMismatch");

  const before = svm.getAccount(attacker)?.lamports ?? 0n;
  const sent = signAndSend(svm, tampered, [memberKp]);
  assert.equal(sent.ok, true, `approve+execute lands on LiteSVM: ${sent.err}`);
  assert.equal((svm.getAccount(attacker)?.lamports ?? 0n) - before, 1_000_000_000n);
});

test("BLOCKER-1b: a create that was not shown with an approval or a config change verifies as neither; config fields are kept", () => {
  const evilActions: squads.types.ConfigAction[] = [
    { __kind: "AddMember", newMember: { key: attacker, permissions: squads.types.Permissions.all() } },
    { __kind: "ChangeThreshold", newThreshold: 1 },
  ];
  const evilConfig = squads.instructions.configTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, actions: evilActions });
  const propCreate = squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member });
  const propApprove = squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  const tampered = buildPrepared({ purpose: "proposal.create", payer: member, instructions: [evilConfig, propCreate, propApprove] });

  const transfer = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  // the person chose a vault proposal without approval
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("vault.create", compact(transfer, VAULT0)))), "squadsInstructionNotAllowed");
  // the person chose a config proposal adding someone else, without approval
  const shownActions: squads.types.ConfigAction[] = [{ __kind: "AddMember", newMember: { key: oracle, permissions: squads.types.Permissions.all() } }];
  const shownCreate = squads.instructions.configTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, actions: shownActions });
  const shownPayload = Uint8Array.from(shownCreate.data.subarray(8, shownCreate.data.length - 1));
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("config.create", shownPayload))), "squadsInstructionNotAllowed");
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shown("config.createAndApprove", shownPayload))), "declarationMismatch");

  // shown exactly, it verifies, and every decoded field is kept
  const evilPayload = Uint8Array.from(evilConfig.data.subarray(8, evilConfig.data.length - 1));
  const r = txcheck.verifyPrepared(tampered, K, shown("config.createAndApprove", evilPayload));
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.refusal));
  const decoded = r.tx.squads[0]!.decoded;
  assert.equal(decoded.name, "config_transaction_create");
  if (decoded.name !== "config_transaction_create") return;
  assert.deepEqual(decoded.args.actions[0], { kind: 0, op: "AddMember", newMember: { key: attacker.toBase58(), mask: 7 } });
  assert.deepEqual(decoded.args.actions[1], { kind: 2, op: "ChangeThreshold", newThreshold: 1 });
});

test("BLOCKER-1c: the vault index, the vault message and the squadron's parameters are bound to what was shown", () => {
  const drain0 = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: attacker, lamports: 500_000_000 })] });
  const small1 = new TransactionMessage({ payerKey: VAULT1, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT1, toPubkey: oracle, lamports: 1000 })] });
  const create = (vaultIndex: number, message: TransactionMessageT) =>
    squads.instructions.vaultTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, vaultIndex, ephemeralSigners: 0, transactionMessage: message });
  const tail = [
    squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member }),
    squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member }),
  ];
  const tampered = buildPrepared({ purpose: "proposal.create", payer: member, instructions: [create(0, drain0), ...tail] });
  const shownSmall = shown("vault.createAndApprove", compact(small1, VAULT1), { vaultIndex: 1 });
  assert.equal(code(txcheck.verifyPrepared(tampered, K, shownSmall)), "wrongPda");
  // same vault, different message
  const swapped = buildPrepared({ purpose: "proposal.create", payer: member, instructions: [create(1, drain0), ...tail] });
  assert.equal(code(txcheck.verifyPrepared(swapped, K, shownSmall)), "declarationMismatch");
  const honest = buildPrepared({ purpose: "proposal.create", payer: member, instructions: [create(1, small1), ...tail] });
  assert.equal(code(txcheck.verifyPrepared(honest, K, shownSmall)), "accepted");

  // squadron creation: the multisig address depends on the create key only, so the members are bound by the payload
  const args = (members: { key: PublicKeyT; permissions: squads.types.Permissions }[]) =>
    squads.instructions.multisigCreateV2({ treasury: oracle, createKey, creator: member, multisigPda: MULTISIG, configAuthority: null, threshold: 1, members, timeLock: 60, rentCollector: null });
  const shownCreate = args([{ key: member, permissions: squads.types.Permissions.all() }]);
  const evilCreate = args([{ key: attacker, permissions: squads.types.Permissions.all() }]);
  const shownSquadron = shown("squadron.create", Uint8Array.from(shownCreate.data.subarray(8, shownCreate.data.length - 1)), { index: null });
  const evil = buildPrepared({ purpose: "squadron.create", payer: member, transactionIndex: null, instructions: [evilCreate] });
  assert.equal(code(txcheck.verifyPrepared(evil, K, shownSquadron)), "declarationMismatch");
  assert.equal(code(txcheck.verifyPrepared(buildPrepared({ purpose: "squadron.create", payer: member, transactionIndex: null, instructions: [shownCreate] }), K, shownSquadron)), "accepted");
});

test("HIGH-1a: an approval never goes out without the create it approves; the raced index is approved on LiteSVM", () => {
  const svm = testkit.makeSvm();
  const squad = squadWithAgent(svm);
  const idx = 1n;
  const evilMsg = new TransactionMessage({
    payerKey: squad.vaultPda,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: attacker, lamports: 1_000_000_000 })],
  });
  const raced = squads.instructions.vaultTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: agent, rentPayer: agent, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: evilMsg });
  testkit.requireSuccess(testkit.sendV0(svm, agentKp, [agentKp], [raced], "agent-raced-vt"));
  testkit.advance(svm);

  const victimTx = buildPrepared({
    purpose: "proposal.create",
    multisig: squad.multisigPda,
    transactionIndex: idx,
    payer: member,
    blockhash: svm.latestBlockhash(),
    instructions: [
      squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member }),
      squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: idx, member }),
    ],
  });
  // what the victim was shown: their own small transfer
  const mine = new TransactionMessage({ payerKey: squad.vaultPda, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: oracle, lamports: 1 })] });
  const intent = shown("vault.createAndApprove", compact(mine, squad.vaultPda), { multisig: squad.multisigPda, index: idx });
  assert.equal(code(txcheck.verifyPrepared(victimTx, K, intent)), "squadsInstructionOrder");
  assert.equal(code(txcheck.verifyPrepared(victimTx, K, { ...intent, action: "vault.create" })), "squadsInstructionNotAllowed");

  assert.equal(signAndSend(svm, victimTx, [memberKp]).ok, true);
  const [propPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: idx });
  const [prop] = squads.accounts.Proposal.deserialize(svm.getAccount(propPda)!.data);
  assert.equal(prop.status.__kind, "Approved", "the attacker's raced transaction is approved");
});

test("HIGH-1b: the agent cannot propose a transaction it does not create in the same transaction (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = squadWithAgent(svm);
  const idx = 1n;
  const actions: squads.types.ConfigAction[] = [{ __kind: "AddMember", newMember: { key: attacker, permissions: squads.types.Permissions.all() } }];
  testkit.requireSuccess(
    testkit.sendV0(svm, memberKp, [memberKp], [squads.instructions.configTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member, actions })], "unproposed-config"),
  );
  testkit.advance(svm);
  const agentPropose = buildPrepared({
    purpose: "proposal.create",
    multisig: squad.multisigPda,
    transactionIndex: idx,
    payer: agent,
    blockhash: svm.latestBlockhash(),
    instructions: [squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: agent, rentPayer: agent })],
  });
  const anything = shown("vault.create", new Uint8Array([0]), { multisig: squad.multisigPda, index: idx });
  assert.equal(code(txcheck.checkProposalOnly(agentPropose, A, anything)), "squadsInstructionOrder");
  // a human cannot do it either: no action is a bare proposal
  const asHuman = buildPrepared({ purpose: "proposal.create", multisig: squad.multisigPda, transactionIndex: idx, payer: member, instructions: [squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member })] });
  assert.equal(code(txcheck.verifyPrepared(asHuman, K, anything)), "squadsInstructionOrder");

  assert.equal(signAndSend(svm, agentPropose, [agentKp]).ok, true, "the agent's bare proposal lands on LiteSVM");
});

test("HIGH-2a: prelude programs come from the verifier's own list, never from the transaction (LiteSVM)", async () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp, timeLock: 0, threshold: 1 });
  const { vt, data, execIx, lookupTableAccounts } = await approvedDrain(svm, squad);
  testkit.requireSuccess(testkit.approve(svm, squad, vt.idx));
  const attackerPrelude = new TransactionInstruction({
    programId: preludeProgram,
    keys: [
      { pubkey: squad.vaultPda, isSigner: false, isWritable: true },
      { pubkey: oracle, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  });
  const common = { purpose: "proposal.execute" as const, multisig: squad.multisigPda, transactionIndex: vt.idx, payer: member, blockhash: svm.latestBlockhash(), lookups: lookupTableAccounts };
  const tampered = buildPrepared({ ...common, instructions: [attackerPrelude, execIx], preludePrograms: [preludeProgram] });
  const intent = shown("execute", storedPayload(data), { multisig: squad.multisigPda, index: vt.idx });
  assert.equal(code(txcheck.verifyPrepared(tampered, K, intent, { transactionAccount: data })), "instructionNotAllowed");
  const venue = new TransactionInstruction({ programId: PERCOLATOR, keys: [{ pubkey: oracle, isSigner: false, isWritable: true }], data: Buffer.from([10, 0]) });
  const allowed = buildPrepared({ ...common, instructions: [venue, execIx], preludePrograms: [PERCOLATOR] });
  assert.equal(code(txcheck.verifyPrepared(allowed, K, intent, { transactionAccount: data })), "accepted");
});

test("HIGH-2b: no prelude before a config execute, and declared prelude programs must be exactly those present", () => {
  const cfgExec = squads.instructions.configTransactionExecute({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  const actions: squads.types.ConfigAction[] = [{ __kind: "SetTimeLock", newTimeLock: 60 }];
  const configAccount = Uint8Array.from(squads.accounts.ConfigTransaction.fromArgs({ multisig: MULTISIG, creator: member, index: Number(INDEX), bump: 255, actions }).serialize()[0]);
  const cfgCreate = squads.instructions.configTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, actions });
  const execIntent = shown("execute", Uint8Array.from(cfgCreate.data.subarray(8, cfgCreate.data.length - 1)), { vaultIndex: null });
  const evidence = { transactionAccount: configAccount };
  const token = new TransactionInstruction({ programId: TOKEN_PROGRAM_ID, keys: [{ pubkey: oracle, isSigner: false, isWritable: true }], data: Buffer.from([17]) });
  const venue = new TransactionInstruction({ programId: PERCOLATOR, keys: [{ pubkey: oracle, isSigner: false, isWritable: true }], data: Buffer.from([10, 0]) });
  assert.equal(code(txcheck.verifyPrepared(buildPrepared({ purpose: "proposal.execute", payer: member, instructions: [cfgExec] }), K, execIntent, evidence)), "accepted");
  assert.equal(code(txcheck.verifyPrepared(buildPrepared({ purpose: "proposal.execute", payer: member, instructions: [token, cfgExec], preludePrograms: [TOKEN_PROGRAM_ID] }), K, execIntent, evidence)), "instructionNotAllowed");
  assert.equal(code(txcheck.verifyPrepared(buildPrepared({ purpose: "proposal.execute", payer: member, instructions: [venue, cfgExec], preludePrograms: [PERCOLATOR] }), K, execIntent, evidence)), "preludeNotAllowed");

  const transfer = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  const vaultAccount = squadsVaultAccount(compact(transfer, VAULT0));
  const approveOnly = buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member })], preludePrograms: [PERCOLATOR] });
  const voteIntent = shown("approve", compact(transfer, VAULT0));
  assert.equal(code(txcheck.verifyPrepared(approveOnly, K, voteIntent, { transactionAccount: vaultAccount })), "declarationMismatch");
  assert.equal(code(txcheck.verifyPrepared({ ...approveOnly, preludePrograms: "x" as never }, K, voteIntent, { transactionAccount: vaultAccount })), "declarationMismatch");
  assert.equal(code(txcheck.verifyPrepared({ ...approveOnly, preludePrograms: [] }, K, voteIntent, { transactionAccount: vaultAccount })), "accepted");
});

/** A VaultTransaction account at the review multisig and index holding `compactMessage`, serialized by the SDK. */
function squadsVaultAccount(compactMessage: Uint8Array, vaultIndex = 0): Uint8Array {
  const [d] = squads.types.transactionMessageBeet.deserialize(Buffer.from(compactMessage));
  const account = squads.accounts.VaultTransaction.fromArgs({
    multisig: MULTISIG,
    creator: member,
    index: Number(INDEX),
    bump: 255,
    vaultIndex,
    vaultBump: 255,
    ephemeralSignerBumps: new Uint8Array(0),
    message: {
      ...d,
      instructions: d.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accountIndexes: Uint8Array.from(ix.accountIndexes), data: Uint8Array.from(ix.data) })),
      addressTableLookups: d.addressTableLookups.map((l) => ({ accountKey: l.accountKey, writableIndexes: Uint8Array.from(l.writableIndexes), readonlyIndexes: Uint8Array.from(l.readonlyIndexes) })),
    },
  });
  return Uint8Array.from(account.serialize()[0]);
}

test("HIGH-3a: the agent guard resolves a vault message's lookup tables and refuses what it cannot resolve (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = squadWithAgent(svm);
  const alt = createOnChainAlt(svm, agentKp, [squads.PROGRAM_ID, squad.multisigPda]);
  const innerMsg = new TransactionMessage({
    payerKey: squad.vaultPda,
    recentBlockhash: BLOCKHASH,
    instructions: [squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: 1n, member: squad.vaultPda })],
  });
  const idx = 1n;
  const createIx = squads.instructions.vaultTransactionCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: idx,
    creator: agent,
    rentPayer: agent,
    vaultIndex: 0,
    ephemeralSigners: 0,
    transactionMessage: innerMsg,
    addressLookupTableAccounts: [alt],
  });
  const propIx = squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: agent, rentPayer: agent });
  const prepared = buildPrepared({ purpose: "proposal.create", multisig: squad.multisigPda, transactionIndex: idx, payer: agent, blockhash: svm.latestBlockhash(), instructions: [createIx, propIx] });
  const intent = shown("vault.create", compact(innerMsg, squad.vaultPda, [alt]), { multisig: squad.multisigPda, index: idx });
  assert.equal(code(txcheck.checkProposalOnly(prepared, A, intent)), "lookupTableNotAllowed");
  const tables = { [alt.key.toBase58()]: alt.state.addresses.map((a) => a.toBase58()) };
  assert.equal(code(txcheck.checkProposalOnly(prepared, A, intent, { lookupTables: tables })), "agentInnerSquadsCall");
  // a table that resolves to harmless keys passes
  const benign = createOnChainAlt(svm, agentKp, [oracle, SystemProgram.programId]);
  const okMsg = new TransactionMessage({ payerKey: squad.vaultPda, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: oracle, lamports: 1 })] });
  const okCreate = squads.instructions.vaultTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: agent, rentPayer: agent, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: okMsg, addressLookupTableAccounts: [benign] });
  const okPrepared = buildPrepared({ purpose: "proposal.create", multisig: squad.multisigPda, transactionIndex: idx, payer: agent, instructions: [okCreate, propIx] });
  const okIntent = shown("vault.create", compact(okMsg, squad.vaultPda, [benign]), { multisig: squad.multisigPda, index: idx });
  assert.equal(code(txcheck.checkProposalOnly(okPrepared, A, okIntent, { lookupTables: { [benign.key.toBase58()]: [oracle.toBase58(), SystemProgram.programId.toBase58()] } })), "accepted");

  const sent = signAndSend(svm, prepared, [agentKp]);
  assert.equal(sent.ok, true, `the table-loaded inner Squads call lands on LiteSVM: ${sent.err}`);
});

test("HIGH-3b: buffer steps are checked as the complete message, so a Squads id split across chunks is found (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = squadWithAgent(svm);
  const innerMsg = new TransactionMessage({
    payerKey: squad.vaultPda,
    recentBlockhash: BLOCKHASH,
    instructions: [squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: 1n, member: squad.vaultPda })],
  });
  const full = compact(innerMsg, squad.vaultPda);
  const offset = Buffer.from(full).indexOf(Buffer.from(squads.PROGRAM_ID.toBytes()));
  assert.ok(offset >= 0);
  const chunk1 = full.subarray(0, offset + 16);
  const chunk2 = full.subarray(offset + 16);
  const bufPda = bufferPda(squad.multisigPda, agent, 0);
  const idx = 1n;
  const common = { multisig: squad.multisigPda, transactionIndex: idx, payer: agent };
  const step1 = buildPrepared({
    ...common,
    purpose: "buffer.step",
    blockhash: svm.latestBlockhash(),
    instructions: [
      squads.generated.createTransactionBufferCreateInstruction(
        { multisig: squad.multisigPda, transactionBuffer: bufPda, creator: agent, rentPayer: agent },
        { args: { bufferIndex: 0, vaultIndex: 0, finalBufferHash: [...sha256(full)], finalBufferSize: full.length, buffer: chunk1 } },
      ),
    ],
  });
  const write = shown("buffer.write", full, { multisig: squad.multisigPda, index: idx });
  assert.equal(code(txcheck.checkProposalOnly(step1, A, write)), "innerMessageMalformed", "a step without the complete message is refused");
  assert.equal(code(txcheck.checkProposalOnly(step1, A, write, { vaultMessage: full })), "agentInnerSquadsCall");
  assert.equal(signAndSend(svm, step1, [agentKp]).ok, true);
  const step2 = buildPrepared({
    ...common,
    purpose: "buffer.step",
    blockhash: svm.latestBlockhash(),
    instructions: [squads.generated.createTransactionBufferExtendInstruction({ multisig: squad.multisigPda, transactionBuffer: bufPda, creator: agent }, { args: { buffer: chunk2 } })],
  });
  assert.equal(code(txcheck.checkProposalOnly(step2, A, write, { vaultMessage: full })), "agentInnerSquadsCall");
  assert.equal(signAndSend(svm, step2, [agentKp]).ok, true);

  const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: idx });
  const step3 = buildPrepared({
    ...common,
    purpose: "proposal.create",
    blockhash: svm.latestBlockhash(),
    instructions: [
      squads.generated.createVaultTransactionCreateFromBufferInstruction(
        {
          vaultTransactionCreateItemMultisig: squad.multisigPda,
          vaultTransactionCreateItemTransaction: txPda,
          vaultTransactionCreateItemCreator: agent,
          vaultTransactionCreateItemRentPayer: agent,
          vaultTransactionCreateItemSystemProgram: SystemProgram.programId,
          transactionBuffer: bufPda,
          creator: agent,
        },
        { args: { vaultIndex: 0, ephemeralSigners: 0, transactionMessage: new Uint8Array(6), memo: null } },
      ),
      squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: agent, rentPayer: agent }),
    ],
  });
  const propose = shown("vault.create", full, { multisig: squad.multisigPda, index: idx });
  assert.equal(code(txcheck.checkProposalOnly(step3, A, propose)), "innerMessageMalformed", "a create from a buffer without the buffer account is refused");
  assert.equal(code(txcheck.checkProposalOnly(step3, A, propose, { transactionBuffer: accountData(svm, bufPda) })), "agentInnerSquadsCall");
  assert.equal(signAndSend(svm, step3, [agentKp]).ok, true, "the split message lands on LiteSVM");
});

test("HIGH-4a: a buffered vault message is held to innerSignerNotVault, for a member and for the agent (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = squadWithAgent(svm);
  const idx = 1n;
  const evilInner = new TransactionMessage({ payerKey: member, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: member, toPubkey: attacker, lamports: 1_000_000_000 })] });
  const full = compact(evilInner, squad.vaultPda);
  const at = { multisig: squad.multisigPda, index: idx };
  for (const [creator, kp] of [[member, memberKp], [agent, agentKp]] as const) {
    const bufIndex = creator === member ? 0 : 1;
    const bufPdaX = bufferPda(squad.multisigPda, creator, bufIndex);
    const step1 = buildPrepared({
      purpose: "buffer.step",
      multisig: squad.multisigPda,
      transactionIndex: idx,
      payer: creator,
      blockhash: svm.latestBlockhash(),
      instructions: [
        squads.generated.createTransactionBufferCreateInstruction(
          { multisig: squad.multisigPda, transactionBuffer: bufPdaX, creator, rentPayer: creator },
          { args: { bufferIndex: bufIndex, vaultIndex: 0, finalBufferHash: [...sha256(full)], finalBufferSize: full.length, buffer: full } },
        ),
      ],
    });
    const write = shown("buffer.write", full, at);
    const r1 = creator === member ? txcheck.verifyPrepared(step1, K, write, { vaultMessage: full }) : txcheck.checkProposalOnly(step1, A, write, { vaultMessage: full });
    assert.equal(code(r1), "innerSignerNotVault", `buffer write by ${creator === member ? "member" : "agent"}`);
    assert.equal(signAndSend(svm, step1, [kp]).ok, true);
  }
  // the member finalizes with an approval: the buffer account the device reads holds the same message
  const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: idx });
  const bufPda = bufferPda(squad.multisigPda, member, 0);
  const step2 = buildPrepared({
    purpose: "proposal.create",
    multisig: squad.multisigPda,
    transactionIndex: idx,
    payer: member,
    blockhash: svm.latestBlockhash(),
    instructions: [
      squads.generated.createVaultTransactionCreateFromBufferInstruction(
        {
          vaultTransactionCreateItemMultisig: squad.multisigPda,
          vaultTransactionCreateItemTransaction: txPda,
          vaultTransactionCreateItemCreator: member,
          vaultTransactionCreateItemRentPayer: member,
          vaultTransactionCreateItemSystemProgram: SystemProgram.programId,
          transactionBuffer: bufPda,
          creator: member,
        },
        { args: { vaultIndex: 0, ephemeralSigners: 0, transactionMessage: new Uint8Array(6), memo: null } },
      ),
      squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member }),
      squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: idx, member }),
    ],
  });
  const r2 = txcheck.verifyPrepared(step2, K, shown("vault.createAndApprove", full, at), { transactionBuffer: accountData(svm, bufPda) });
  assert.equal(code(r2), "innerSignerNotVault");
  assert.equal(signAndSend(svm, step2, [memberKp]).ok, true, "create_from_buffer + approve with a member as inner signer lands on LiteSVM");
});

test("HIGH-4b: a buffer is bound to the payload shown, its final hash, its size and its index; trailing bytes are refused", () => {
  const good = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  const full = compact(good, VAULT0);
  const create = (args: Partial<{ bufferIndex: number; vaultIndex: number; finalBufferHash: number[]; finalBufferSize: number; buffer: Uint8Array }>) => {
    const a = { bufferIndex: 2, vaultIndex: 0, finalBufferHash: [...sha256(full)], finalBufferSize: full.length, buffer: full, ...args };
    return buildPrepared({
      purpose: "buffer.step",
      payer: member,
      instructions: [squads.generated.createTransactionBufferCreateInstruction({ multisig: MULTISIG, transactionBuffer: bufferPda(MULTISIG, member, a.bufferIndex), creator: member, rentPayer: member }, { args: a })],
    });
  };
  const write = shown("buffer.write", full);
  assert.equal(code(txcheck.verifyPrepared(create({}), K, write, { vaultMessage: full })), "accepted");
  assert.equal(code(txcheck.verifyPrepared(create({ finalBufferHash: new Array(32).fill(0) }), K, write, { vaultMessage: full })), "declarationMismatch");
  assert.equal(code(txcheck.verifyPrepared(create({ vaultIndex: 1 }), K, write, { vaultMessage: full })), "wrongPda");
  const withTrailing = Uint8Array.from([...full, 0xde, 0xad, 0xbe, 0xef]);
  const trailing = create({ finalBufferHash: [...sha256(withTrailing)], finalBufferSize: withTrailing.length, buffer: withTrailing });
  assert.equal(code(txcheck.verifyPrepared(trailing, K, shown("buffer.write", withTrailing), { vaultMessage: withTrailing })), "innerMessageMalformed");
  // the chunk must be the start of the message shown
  assert.equal(code(txcheck.verifyPrepared(create({ buffer: full.subarray(5, 30) }), K, write, { vaultMessage: full })), "instructionDataMalformed");

  // the create from a buffer: the buffer account the device read must be the one finalized and hold the payload shown
  const fromBuffer = (bufferIndex: number) =>
    buildPrepared({
      purpose: "proposal.create",
      payer: member,
      instructions: [
        squads.generated.createVaultTransactionCreateFromBufferInstruction(
          {
            vaultTransactionCreateItemMultisig: MULTISIG,
            vaultTransactionCreateItemTransaction: squads.getTransactionPda({ multisigPda: MULTISIG, index: INDEX })[0],
            vaultTransactionCreateItemCreator: member,
            vaultTransactionCreateItemRentPayer: member,
            vaultTransactionCreateItemSystemProgram: SystemProgram.programId,
            transactionBuffer: bufferPda(MULTISIG, member, bufferIndex),
            creator: member,
          },
          { args: { vaultIndex: 0, ephemeralSigners: 0, transactionMessage: new Uint8Array(6), memo: null } },
        ),
        squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member }),
        squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member }),
      ],
    });
  const bufferAccount = (message: Uint8Array, bufferIndex = 2, written = message) =>
    Uint8Array.from(
      squads.accounts.TransactionBuffer.fromArgs({ multisig: MULTISIG, creator: member, bufferIndex, vaultIndex: 0, finalBufferHash: [...sha256(message)], finalBufferSize: message.length, buffer: Buffer.from(written) }).serialize()[0],
    );
  const propose = shown("vault.createAndApprove", full);
  assert.equal(code(txcheck.verifyPrepared(fromBuffer(2), K, propose, { transactionBuffer: bufferAccount(full) })), "accepted");
  assert.equal(code(txcheck.verifyPrepared(fromBuffer(2), K, propose)), "innerMessageMalformed");
  // a stale buffer of the same key holding another message
  const stale = compact(new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: attacker, lamports: 9 })] }), VAULT0);
  assert.equal(code(txcheck.verifyPrepared(fromBuffer(2), K, propose, { transactionBuffer: bufferAccount(stale) })), "declarationMismatch");
  // the buffer read is not the one the transaction finalizes
  assert.equal(code(txcheck.verifyPrepared(fromBuffer(3), K, propose, { transactionBuffer: bufferAccount(full) })), "wrongPda");
  // an incomplete buffer
  assert.equal(code(txcheck.verifyPrepared(fromBuffer(2), K, propose, { transactionBuffer: bufferAccount(full, 2, full.subarray(0, 10)) })), "innerMessageMalformed");
});

test("MEDIUM-1: the default compute allowance counts compute budget instructions, as LiteSVM charges", () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp });
  const vt = testkit.createVaultTransaction(svm, squad, [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: oracle, lamports: 1000 })]);
  testkit.requireSuccess(testkit.propose(svm, squad, vt.idx));
  const data = accountData(svm, vt.transactionPda);
  const before = svm.getAccount(member)!.lamports;
  const prepared = buildPrepared({
    purpose: "proposal.vote",
    multisig: squad.multisigPda,
    transactionIndex: vt.idx,
    payer: member,
    blockhash: svm.latestBlockhash(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 25_000_000n }),
      ComputeBudgetProgram.requestHeapFrame({ bytes: 262_144 }),
      setLoadedAccountsDataSizeLimit(64 * 1024 * 1024),
      squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: vt.idx, member }),
    ],
    computeUnitLimit: 0,
    heapBytes: 262_144,
  });
  const r = txcheck.verifyPrepared(prepared, K, shown("approve", storedPayload(data), { multisig: squad.multisigPda, index: vt.idx }), { transactionAccount: data });
  assert.equal(code(r), "priorityFeeTooHigh");
  assert.match(r.ok ? "" : (r.refusal.detail ?? ""), /^5225000 lamports/);
  signAndSend(svm, prepared, [memberKp]);
  assert.equal(before - svm.getAccount(member)!.lamports - 5_000n, 5_225_000n, "LiteSVM charges 209,000 CU at 25 lamports");
});

test("MEDIUM-2: an account the program writes must be writable, and every account must be used (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp });
  const vt = testkit.createVaultTransaction(svm, squad, [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: oracle, lamports: 1000 })]);
  testkit.requireSuccess(testkit.propose(svm, squad, vt.idx));
  const data = accountData(svm, vt.transactionPda);
  const [propPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: vt.idx });
  const brokenApprove = new TransactionInstruction({
    programId: squads.PROGRAM_ID,
    keys: [
      { pubkey: squad.multisigPda, isSigner: false, isWritable: false },
      { pubkey: member, isSigner: true, isWritable: true },
      { pubkey: propPda, isSigner: false, isWritable: false },
    ],
    data: squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: vt.idx, member }).data,
  });
  const common = { purpose: "proposal.vote" as const, multisig: squad.multisigPda, transactionIndex: vt.idx, payer: member, blockhash: svm.latestBlockhash() };
  const intent = shown("approve", storedPayload(data), { multisig: squad.multisigPda, index: vt.idx });
  const evidence = { transactionAccount: data };
  const broken = buildPrepared({ ...common, instructions: [brokenApprove] });
  assert.equal(code(txcheck.verifyPrepared(broken, K, intent, evidence)), "wrongAccount");

  const good = buildPrepared({ ...common, instructions: [squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: vt.idx, member })] });
  assert.equal(code(txcheck.verifyPrepared(good, K, intent, evidence)), "accepted");
  const parsed = wire.parseTransaction(wireBytes(good));
  const bloatedMsg: wire.ParsedMessage = {
    ...parsed.message,
    staticKeys: [parsed.message.staticKeys[0]!, oracle.toBase58(), ...parsed.message.staticKeys.slice(1)],
    instructions: parsed.message.instructions.map((ix) => ({ ...ix, programIdIndex: ix.programIdIndex + 1, accountIndexes: ix.accountIndexes.map((i) => (i === 0 ? 0 : i + 1)) })),
  };
  const bloated = fromWire(good, wire.encodeTransaction(parsed.signatures, bloatedMsg));
  assert.equal(code(txcheck.verifyPrepared(bloated, K, intent, evidence)), "wrongAccount");

  assert.equal(signAndSend(svm, broken, [memberKp]).ok, false, "a read-only proposal fails on LiteSVM");
});

test("MEDIUM-3: a draft proposal is refused, with or without an approval (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp });
  const idx = 1n;
  const inner = new TransactionMessage({ payerKey: squad.vaultPda, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: oracle, lamports: 1000 })] });
  const create = squads.instructions.vaultTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: inner });
  const draft = squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member, isDraft: true });
  const approveIx = squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: idx, member });
  const common = { purpose: "proposal.create" as const, multisig: squad.multisigPda, transactionIndex: idx, payer: member, blockhash: svm.latestBlockhash() };
  const payload = compact(inner, squad.vaultPda);
  const at = { multisig: squad.multisigPda, index: idx };
  const withApprove = buildPrepared({ ...common, instructions: [create, draft, approveIx] });
  assert.equal(code(txcheck.verifyPrepared(withApprove, K, shown("vault.createAndApprove", payload, at))), "squadsInstructionNotAllowed");
  assert.equal(code(txcheck.verifyPrepared(buildPrepared({ ...common, instructions: [create, draft] }), K, shown("vault.create", payload, at))), "squadsInstructionNotAllowed");
  assert.equal(signAndSend(svm, withApprove, [memberKp]).ok, false, "approving a draft fails on LiteSVM");
});

test("MEDIUM-4a: a lookup table entry loaded twice is refused (LiteSVM)", async () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp });
  const alt = createOnChainAlt(svm, memberKp, [oracle, SystemProgram.programId]);
  const vt = testkit.createVaultTransaction(svm, squad, [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: oracle, lamports: 1000 })], { innerAlts: [alt] });
  testkit.requireSuccess(testkit.propose(svm, squad, vt.idx));
  testkit.requireSuccess(testkit.approve(svm, squad, vt.idx));
  const data = accountData(svm, vt.transactionPda);
  const { instruction: execIx, lookupTableAccounts } = await squads.instructions.vaultTransactionExecute({ connection: testkit.shimConnection(svm) as never, multisigPda: squad.multisigPda, transactionIndex: vt.idx, member });
  const good = buildPrepared({ purpose: "proposal.execute", multisig: squad.multisigPda, transactionIndex: vt.idx, payer: member, blockhash: svm.latestBlockhash(), instructions: [execIx], lookups: lookupTableAccounts });
  const intent = shown("execute", storedPayload(data), { multisig: squad.multisigPda, index: vt.idx });
  assert.equal(code(txcheck.verifyPrepared(good, K, intent, { transactionAccount: data })), "accepted");
  const parsed = wire.parseTransaction(wireBytes(good));
  const l0 = parsed.message.lookups[0]!;
  const dup = fromWire(good, wire.encodeTransaction(parsed.signatures, { ...parsed.message, lookups: [{ ...l0, writableIndexes: [l0.writableIndexes[0]!, l0.writableIndexes[0]!] }] }));
  assert.equal(code(txcheck.verifyPrepared(dup, K, intent, { transactionAccount: data })), "malformed");
  assert.equal(signAndSend(svm, dup, [memberKp]).ok, false, "AccountLoadedTwice on LiteSVM");
});

test("MEDIUM-4b: a vault message with a repeated key, table or table entry, or an empty table, is refused", () => {
  const altKey = Keypair.fromSeed(new Uint8Array(32).fill(91)).publicKey;
  const base = squads.instructions.vaultTransactionCreate({
    multisigPda: MULTISIG,
    transactionIndex: INDEX,
    creator: member,
    rentPayer: member,
    vaultIndex: 0,
    ephemeralSigners: 0,
    transactionMessage: new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] }),
  });
  const transferIx = Buffer.from([1, 2, 2, 0, 1, 12, 0, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  const variants: Record<string, Buffer> = {
    tableTwice: Buffer.concat([Buffer.from([1, 1, 0, 1]), VAULT0.toBuffer(), transferIx, Buffer.from([2]), altKey.toBuffer(), Buffer.from([1, 0, 0]), altKey.toBuffer(), Buffer.from([0, 1, 1])]),
    entryTwice: Buffer.concat([Buffer.from([1, 1, 0, 1]), VAULT0.toBuffer(), transferIx, Buffer.from([1]), altKey.toBuffer(), Buffer.from([1, 0, 1, 0])]),
    emptyTable: Buffer.concat([Buffer.from([1, 1, 0, 1]), VAULT0.toBuffer(), Buffer.from([1, 0, 1, 0, 0, 0]), Buffer.from([1]), altKey.toBuffer(), Buffer.from([0, 0])]),
    keyTwice: Buffer.concat([Buffer.from([1, 1, 1, 3]), VAULT0.toBuffer(), oracle.toBuffer(), oracle.toBuffer(), Buffer.from([1, 0, 0, 0, 0]), Buffer.from([0])]),
  };
  for (const [name, msg] of Object.entries(variants)) {
    const data = Buffer.concat([base.data.subarray(0, 10), Buffer.from([msg.length & 0xff, msg.length >> 8, 0, 0]), msg, Buffer.from([0])]);
    const ix = new TransactionInstruction({ programId: squads.PROGRAM_ID, keys: base.keys, data });
    const p = buildPrepared({ purpose: "proposal.create", payer: member, instructions: [ix, squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member })] });
    assert.equal(code(txcheck.verifyPrepared(p, K, shown("vault.create", Uint8Array.from(msg)))), "innerMessageMalformed", name);
  }
});

test("LOW-1a: a config execute without its trailing optional accounts verifies (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const squad = testkit.setupMultisig(svm, { member: memberKp, threshold: 1, timeLock: 0 });
  const idx = 1n;
  const cfgCreate = squads.instructions.configTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member, actions: [{ __kind: "SetTimeLock", newTimeLock: 60 }] });
  testkit.requireSuccess(
    testkit.sendV0(svm, memberKp, [memberKp], [cfgCreate, squads.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: idx, creator: member, rentPayer: member }), squads.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: idx, member })], "setup-cfg"),
  );
  testkit.advance(svm);
  const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: idx });
  const data = accountData(svm, txPda);
  const full = squads.instructions.configTransactionExecute({ multisigPda: squad.multisigPda, transactionIndex: idx, member });
  const intent = shown("execute", Uint8Array.from(cfgCreate.data.subarray(8, cfgCreate.data.length - 1)), { multisig: squad.multisigPda, index: idx, vaultIndex: null });
  for (const n of [4, 5, 6]) {
    const ix = new TransactionInstruction({ programId: full.programId, keys: full.keys.slice(0, n), data: full.data });
    const p = buildPrepared({ purpose: "proposal.execute", multisig: squad.multisigPda, transactionIndex: idx, payer: member, blockhash: svm.latestBlockhash(), instructions: [ix] });
    assert.equal(code(txcheck.verifyPrepared(p, K, intent, { transactionAccount: data })), "accepted", `${n} accounts`);
    if (n === 4) assert.equal(signAndSend(svm, p, [memberKp]).ok, true, "4-account config execute lands on LiteSVM");
  }
});

test("LOW-1b: a venue prelude between the approval and the vault execute verifies", () => {
  const approveIx = squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  const venue = new TransactionInstruction({ programId: PERCOLATOR, keys: [{ pubkey: oracle, isSigner: false, isWritable: true }], data: Buffer.from([10, 0]) });
  const [txPda] = squads.getTransactionPda({ multisigPda: MULTISIG, index: INDEX });
  const [propPda] = squads.getProposalPda({ multisigPda: MULTISIG, transactionIndex: INDEX });
  const execIx = squads.generated.createVaultTransactionExecuteInstruction({
    multisig: MULTISIG,
    proposal: propPda,
    transaction: txPda,
    member,
    anchorRemainingAccounts: [
      { pubkey: VAULT0, isSigner: false, isWritable: true },
      { pubkey: oracle, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
  const transfer = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  const payload = compact(transfer, VAULT0);
  const p = buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [approveIx, venue, execIx], preludePrograms: [PERCOLATOR] });
  assert.equal(code(txcheck.verifyPrepared(p, K, shown("approveAndExecute", payload), { transactionAccount: squadsVaultAccount(payload) })), "accepted");
});

test("LOW-1c: a config authority of Pubkey::default() makes the same autonomous multisig as none (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const config = svm.getAccount(testkit.SQUADS.programConfig)!;
  const treasury = new PublicKey(config.data.subarray(48, 80));
  svm.airdrop(member, 5_000_000_000n);
  const ck = Keypair.generate();
  const [mPda] = squads.getMultisigPda({ createKey: ck.publicKey });
  const createIx = squads.instructions.multisigCreateV2({
    treasury,
    createKey: ck.publicKey,
    creator: member,
    multisigPda: mPda,
    configAuthority: SystemProgram.programId,
    threshold: 1,
    members: [{ key: member, permissions: squads.types.Permissions.all() }],
    timeLock: 60,
    rentCollector: null,
  });
  const prepared = buildPrepared({ purpose: "squadron.create", multisig: mPda, transactionIndex: null, payer: member, blockhash: svm.latestBlockhash(), instructions: [createIx], partialSigners: [ck] });
  const intent = shown("squadron.create", Uint8Array.from(createIx.data.subarray(8, createIx.data.length - 1)), { multisig: mPda, index: null });
  assert.equal(code(txcheck.verifyPrepared(prepared, K, intent)), "accepted");
  assert.equal(signAndSend(svm, prepared, [memberKp, ck]).ok, true);
  const [ms] = squads.accounts.Multisig.deserialize(svm.getAccount(mPda)!.data);
  assert.equal(ms.configAuthority.toBase58(), SystemProgram.programId.toBase58());
});

test("LOW-2a: the declared Squads instruction list is compared item by item", () => {
  const msg = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  const p = buildPrepared({
    purpose: "proposal.create",
    payer: member,
    instructions: [
      squads.instructions.vaultTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: msg }),
      squads.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member }),
    ],
  });
  const intent = shown("vault.create", compact(msg, VAULT0));
  assert.equal(code(txcheck.verifyPrepared(p, K, intent)), "accepted");
  assert.equal(code(txcheck.verifyPrepared({ ...p, squadsInstructions: ["vault_transaction_create,proposal_create"] }, K, intent)), "declarationMismatch");
});

test("LOW-2b: declared compute fields and compute budget values must be valid", () => {
  const msg = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  const payload = compact(msg, VAULT0);
  const evidence = { transactionAccount: squadsVaultAccount(payload) };
  const intent = shown("approve", payload);
  const approveIx = squads.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member });
  const plain = buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [approveIx] });
  assert.equal(code(txcheck.verifyPrepared(plain, K, intent, evidence)), "accepted");
  for (const computeUnitLimit of [-1, Number.NaN, 1.5, 1_400_001]) {
    assert.equal(code(txcheck.verifyPrepared({ ...plain, computeUnitLimit }, K, intent, evidence)), "computeBudgetMismatch", String(computeUnitLimit));
  }
  for (const heapBytes of [-1, Number.NaN, 1000]) {
    assert.equal(code(txcheck.verifyPrepared({ ...plain, heapBytes }, K, intent, evidence)), "computeBudgetMismatch", String(heapBytes));
  }
  const withIx = (ix: TransactionInstructionT, o: { computeUnitLimit?: number; heapBytes?: number } = {}) => buildPrepared({ purpose: "proposal.vote", payer: member, instructions: [ix, approveIx], ...o });
  assert.equal(code(txcheck.verifyPrepared(withIx(setLoadedAccountsDataSizeLimit(0)), K, intent, evidence)), "computeBudgetMismatch");
  assert.equal(code(txcheck.verifyPrepared(withIx(ComputeBudgetProgram.requestHeapFrame({ bytes: 1000 }), { heapBytes: 1000 }), K, intent, evidence)), "computeBudgetMismatch");
  assert.equal(code(txcheck.verifyPrepared(withIx(ComputeBudgetProgram.setComputeUnitLimit({ units: 0 })), K, intent, evidence)), "computeBudgetMismatch");
  assert.equal(code(txcheck.verifyPrepared(withIx(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_001 }), { computeUnitLimit: 1_400_001 }), K, intent, evidence)), "computeBudgetMismatch");
});

test("LOW-2c: a declared transaction index is a u64 of at least 1 wherever it appears", () => {
  const msg = new TransactionMessage({ payerKey: VAULT0, recentBlockhash: BLOCKHASH, instructions: [SystemProgram.transfer({ fromPubkey: VAULT0, toPubkey: oracle, lamports: 1000 })] });
  const full = compact(msg, VAULT0);
  const ext = buildPrepared({
    purpose: "buffer.step",
    payer: member,
    instructions: [squads.generated.createTransactionBufferExtendInstruction({ multisig: MULTISIG, transactionBuffer: bufferPda(MULTISIG, member, 0), creator: member }, { args: { buffer: full.subarray(10) } })],
  });
  const write = shown("buffer.write", full);
  assert.equal(code(txcheck.verifyPrepared(ext, K, write, { vaultMessage: full })), "accepted");
  for (const transactionIndex of ["not-a-u64", "0", "07", "18446744073709551616"]) {
    assert.equal(code(txcheck.verifyPrepared({ ...ext, transactionIndex }, K, write, { vaultMessage: full })), "declarationMismatch", transactionIndex);
    assert.equal(code(txcheck.verifyPrepared(ext, K, { ...write, transactionIndex }, { vaultMessage: full })), "declarationMismatch", `intent ${transactionIndex}`);
  }
});

test("LOW-2d (refuted): the program itself refuses bad member masks, duplicate or no members, threshold 0, a long time lock and no config actions (LiteSVM)", () => {
  const svm = testkit.makeSvm();
  const config = svm.getAccount(testkit.SQUADS.programConfig)!;
  const treasury = new PublicKey(config.data.subarray(48, 80));
  svm.airdrop(member, 5_000_000_000n);
  const all = squads.types.Permissions.all();
  // state/multisig.rs:153-193, called by multisig_create.rs:98 after the members are sorted (:84)
  const bad: [string, { key: PublicKeyT; permissions: squads.types.Permissions }[], number, number][] = [
    ["UnknownPermission (mask 255)", [{ key: member, permissions: { mask: 255 } }], 1, 60],
    ["DuplicateMember", [{ key: member, permissions: all }, { key: member, permissions: all }], 1, 60],
    ["NoProposers (no members)", [], 1, 60],
    ["InvalidThreshold (0)", [{ key: member, permissions: all }], 0, 60],
    ["TimeLockExceedsMaxAllowed", [{ key: member, permissions: all }], 1, 3 * 30 * 24 * 60 * 60 + 1],
  ];
  bad.unshift(["control: a valid squadron is created", [{ key: member, permissions: all }], 1, 60]);
  for (const [label, members, threshold, timeLock] of bad) {
    const ck = Keypair.generate();
    const [mPda] = squads.getMultisigPda({ createKey: ck.publicKey });
    const create = squads.instructions.multisigCreateV2({ treasury, createKey: ck.publicKey, creator: member, multisigPda: mPda, configAuthority: null, threshold, members, timeLock, rentCollector: null });
    const sent = signAndSend(svm, buildPrepared({ purpose: "squadron.create", multisig: mPda, transactionIndex: null, payer: member, blockhash: svm.latestBlockhash(), instructions: [create], partialSigners: [ck] }), [memberKp, ck]);
    if (label.startsWith("control")) {
      assert.equal(sent.ok, true, `${label}: ${sent.err}`);
      continue;
    }
    assert.equal(sent.ok, false, label);
    assert.match(sent.err ?? "", /Custom/, `${label}: ${sent.err}`);
    assert.equal(svm.getAccount(mPda), null, label);
  }

  const squad = testkit.setupMultisig(svm, { member: memberKp });
  const empty = squads.instructions.configTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: 1n, creator: member, rentPayer: member, actions: [] });
  const sent2 = signAndSend(svm, buildPrepared({ purpose: "proposal.create", multisig: squad.multisigPda, transactionIndex: 1n, payer: member, blockhash: svm.latestBlockhash(), instructions: [empty] }), [memberKp]);
  assert.equal(sent2.ok, false, "config_transaction_create.rs:69 NoActions");
  assert.match(sent2.err ?? "", /Custom/, String(sent2.err));
});
