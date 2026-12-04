import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';
import { makeSvm, setupMultisig, advance, requireSuccess } from '@opensquadron/testkit';
import {
  advancesNonceFirst,
  checkApprovedUnexecuted,
  checkDurableNonce,
  parseNonceAccount,
  parseWireTransaction,
  scanProposalSignatures,
} from '@opensquadron/squads';
import {
  NONCE_ACCOUNT_SPACE,
  NONCE_SEED,
  RIG,
  SYSTEM_PROGRAM_ID,
  assertSame,
  attributedDebits,
  buildApproveWithNonceInstructions,
  buildCancelProposalInstructions,
  buildCloseNonceInstructions,
  buildCreateNonceInstructions,
  buildCreateProposalInstructions,
  checkCap,
  compileV0Transaction,
  computeMaxPriorityFeeLamports,
  deriveNonceAddress,
  nativeInteger,
} from './core.mjs';

function sendSigned(svm, tx, signers) {
  tx.sign(signers);
  const bytes = tx.serialize();
  assert.ok(bytes.length <= 1232, `tx exceeds 1232 bytes: ${bytes.length}`);
  const result = svm.sendTransaction(tx);
  const failed = 'err' in result;
  assert.equal(failed, false, failed ? result.toString() : '');
  const sig = bs58.encode(tx.signatures[0]);
  return { sig, bytes, wireB64: Buffer.from(bytes).toString('base64'), units: result.computeUnitsConsumed() };
}

test('caps enforce exact 0.015 SOL and 0 USDC limits and priority fee cap', () => {
  checkCap({ sol: '14999999', usdc: '0' }, { sol: 1n, usdc: 0n });
  assert.throws(() => checkCap({ sol: '14999999', usdc: '0' }, { sol: 2n, usdc: 0n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: 0n, usdc: 1n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: -1n, usdc: 0n }), /Negative/);
  // Rent returned credits reduce cumulative net outflow.
  checkCap({ sol: '4500000', usdc: '0' }, { sol: 10_500_000n, usdc: 0n });
  assert.equal(computeMaxPriorityFeeLamports(150_000, 10_000), 1_500n);
  assert.equal(computeMaxPriorityFeeLamports(200_000, 100_000), 20_000n);
  assert.throws(
    () =>
      compileV0Transaction({
        payerKey: RIG,
        recentBlockhash: PublicKey.default.toBase58(),
        instructions: [],
        computeUnitLimit: 200_000,
        computeUnitPrice: 100_001,
      }),
    /PRIORITY_FEE_CAP/,
  );
  assert.throws(() => nativeInteger(Number.MAX_SAFE_INTEGER + 1), /Unsafe/);
});

test('endpoint mismatch is a Stop', () => {
  assertSame({ lamports: '10', data: 'AA==' }, { lamports: '10', data: 'AA==' });
  assert.throws(() => assertSame([null], [{ lamports: '10', data: 'AA==' }]), /ENDPOINT_MISMATCH/);
  assert.throws(() => assertSame([{ data: 'AA==' }], [{ data: 'AB==' }]), /ENDPOINT_MISMATCH/);
});

test('attributedDebits computes exact lamports and USDC debits from transaction metadata', () => {
  const rig = RIG.toBase58();
  const tx = {
    transaction: { message: { accountKeys: [rig, SYSTEM_PROGRAM_ID.toBase58()] } },
    meta: {
      preBalances: [350_000_000, 1],
      postBalances: [348_937_000, 1],
      preTokenBalances: [{ owner: rig, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '24980455' } }],
      postTokenBalances: [{ owner: rig, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '24980455' } }],
    },
  };
  assert.deepEqual(attributedDebits(tx, rig), { lamports: '1063000', usdcRaw: '0' });
});

test('LiteSVM end-to-end: create nonce, propose on R2-shaped multisig, approve with AdvanceNonce, detect H6, cancel, close nonce and return rent', async () => {
  const svm = makeSvm({ snapshot: 'jupiter' });
  const rigKey = Keypair.generate();
  const agentKey = Keypair.generate();
  const squad = setupMultisig(svm, {
    member: rigKey,
    threshold: 1,
    timeLock: 0,
    members: [
      { key: agentKey.publicKey, permissions: { mask: 1 } },
      { key: rigKey.publicKey, permissions: squads.types.Permissions.all() },
    ],
  });
  requireSuccess(squad.create);

  const noncePubkey = await deriveNonceAddress(rigKey.publicKey, NONCE_SEED);
  const nonceRent = svm.minimumBalanceForRentExemption(BigInt(NONCE_ACCOUNT_SPACE));

  // Step 1: Create deterministic nonce account owned by rigKey.
  const createNonce = compileV0Transaction({
    payerKey: rigKey.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: buildCreateNonceInstructions({
      payer: rigKey.publicKey,
      noncePubkey,
      seed: NONCE_SEED,
      lamports: nonceRent,
    }),
  });
  sendSigned(svm, createNonce.tx, [rigKey]);
  advance(svm);

  const nonceAccBefore = svm.getAccount(noncePubkey);
  assert.ok(nonceAccBefore, 'Nonce account must exist after creation');
  assert.equal(nonceAccBefore.data.length, NONCE_ACCOUNT_SPACE);
  assert.equal(nonceAccBefore.owner.toBase58(), SYSTEM_PROGRAM_ID.toBase58());
  const parsedBefore = parseNonceAccount({
    address: noncePubkey.toBase58(),
    owner: nonceAccBefore.owner.toBase58(),
    lamports: String(nonceAccBefore.lamports),
    executable: nonceAccBefore.executable,
    dataB64: Buffer.from(nonceAccBefore.data).toString('base64'),
    slot: Number(svm.getClock().slot),
  });
  assert.ok(parsedBefore);
  assert.equal(parsedBefore.authority, rigKey.publicKey.toBase58());
  assert.equal(parsedBefore.address, noncePubkey.toBase58());

  // Step 2: Create proposal #1 on the R2-shaped multisig (Active, not yet approved).
  const txIndex = 1n;
  const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: txIndex });
  const [proposalPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: txIndex });
  const createProp = compileV0Transaction({
    payerKey: rigKey.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: buildCreateProposalInstructions({
      multisig: squad.multisigPda,
      vault: squad.vaultPda,
      creator: rigKey.publicKey,
      transactionIndex: txIndex,
    }),
  });
  const createPropRes = sendSigned(svm, createProp.tx, [rigKey]);
  advance(svm);
  // Advance past several slots so the nonce blockhash differs from recent slot hashes.
  for (let i = 0; i < 3; i++) advance(svm);

  // Step 3: Approve proposal #1 with AdvanceNonceAccount at instruction 0 and blockhash = stored nonce.
  const approveNonce = compileV0Transaction({
    payerKey: rigKey.publicKey,
    recentBlockhash: parsedBefore.nonce,
    instructions: buildApproveWithNonceInstructions({
      multisig: squad.multisigPda,
      transactionIndex: txIndex,
      member: rigKey.publicKey,
      noncePubkey,
    }),
    nonceFirst: true,
  });
  const approveRes = sendSigned(svm, approveNonce.tx, [rigKey]);
  advance(svm);

  // Verify the nonce account advanced to a new blockhash value.
  const nonceAccAfter = svm.getAccount(noncePubkey);
  assert.ok(nonceAccAfter);
  const parsedAfter = parseNonceAccount({
    address: noncePubkey.toBase58(),
    owner: nonceAccAfter.owner.toBase58(),
    lamports: String(nonceAccAfter.lamports),
    executable: nonceAccAfter.executable,
    dataB64: Buffer.from(nonceAccAfter.data).toString('base64'),
    slot: Number(svm.getClock().slot),
  });
  assert.ok(parsedAfter);
  assert.notEqual(parsedAfter.nonce, parsedBefore.nonce, 'Durable nonce value must advance');

  // Verify proposal status is Approved.
  const propAccApproved = svm.getAccount(proposalPda);
  assert.ok(propAccApproved);
  const [decodedApproved] = squads.accounts.Proposal.deserialize(Buffer.from(propAccApproved.data));
  assert.equal(decodedApproved.status.__kind, 'Approved');
  assert.deepEqual(
    decodedApproved.approved.map((k) => k.toBase58()),
    [rigKey.publicKey.toBase58()],
  );

  // Verify @opensquadron/squads H6 detection fires on the real wire bytes.
  const parsedApproveWire = parseWireTransaction(approveRes.wireB64);
  assert.equal(parsedApproveWire.recentBlockhash, parsedBefore.nonce);
  assert.equal(advancesNonceFirst(parsedApproveWire), true);

  const parsedCreateWire = parseWireTransaction(createPropRes.wireB64);
  assert.equal(advancesNonceFirst(parsedCreateWire), false);

  const wireBySig = new Map([
    [approveRes.sig, parsedApproveWire],
    [createPropRes.sig, parsedCreateWire],
  ]);
  const history = {
    async signaturesFor(addr) {
      assert.equal(addr, proposalPda.toBase58());
      return [
        { signature: approveRes.sig, failed: false },
        { signature: createPropRes.sig, failed: false },
      ];
    },
    async transaction(sig) {
      return wireBySig.get(sig) ?? null;
    },
  };
  const proposalView = {
    multisig: squad.multisigPda.toBase58(),
    index: '1',
    kind: 'vault',
    status: 'approved',
    stale: false,
    statusAt: 1_796_400_000_000,
    threshold: 1,
    rejectCutoff: 1,
    approved: [rigKey.publicKey.toBase58()],
    rejected: [],
    cancelled: [],
    creator: rigKey.publicKey.toBase58(),
    actions: [],
    flags: [],
    read: { accounts: [], endpoints: ['local-a', 'local-b'], match: true },
    pdas: { transaction: txPda.toBase58(), proposal: proposalPda.toBase58() },
  };
  const scan = await scanProposalSignatures(history, [proposalView], { nonceValues: [parsedAfter.nonce] });
  assert.equal(scan.proposalsScanned, 1);
  assert.equal(scan.hits.length, 1);
  assert.deepEqual(scan.hits[0], {
    proposalIndex: '1',
    signature: approveRes.sig,
    reason: 'advanceNonceFirst',
  });

  const snapshot = {
    multisig: squad.multisigPda.toBase58(),
    createKey: rigKey.publicKey.toBase58(),
    configAuthority: null,
    threshold: 1,
    timeLockSec: 0,
    transactionIndex: '1',
    staleTransactionIndex: '0',
    rentCollector: squad.vaultPda.toBase58(),
    members: [
      { key: agentKey.publicKey.toBase58(), initiate: true, vote: false, execute: false, kind: 'agent' },
      { key: rigKey.publicKey.toBase58(), initiate: true, vote: true, execute: true, kind: 'human' },
    ],
    vaults: [{ index: 0, address: squad.vaultPda.toBase58() }],
    spendingLimits: [],
    slot: Number(svm.getClock().slot),
  };
  const h6 = checkDurableNonce(
    snapshot,
    [proposalView],
    { accounts: { found: [parsedAfter] }, signatures: scan },
    { now: 1_796_400_000_000, endpoint: 'local' },
  );
  assert.equal(h6.check, 'health.H6.durableNonce');
  assert.equal(h6.verdict, 'stop');
  assert.equal(h6.code, 'NONCE_USE');
  assert.equal(h6.inputs.memberNonceAccounts, '1');
  assert.equal(h6.inputs.signatureHits, `1:advanceNonceFirst:${approveRes.sig}`);

  // Step 4: Cancel proposal #1 via proposalCancelV2 so no Approved proposal lingers on R2.
  const cancelProp = compileV0Transaction({
    payerKey: rigKey.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: buildCancelProposalInstructions({
      multisig: squad.multisigPda,
      transactionIndex: txIndex,
      member: rigKey.publicKey,
    }),
  });
  sendSigned(svm, cancelProp.tx, [rigKey]);
  advance(svm);
  const propAccCancelled = svm.getAccount(proposalPda);
  assert.ok(propAccCancelled);
  const [decodedCancelled] = squads.accounts.Proposal.deserialize(Buffer.from(propAccCancelled.data));
  assert.equal(decodedCancelled.status.__kind, 'Cancelled');
  const h5 = checkApprovedUnexecuted(
    snapshot,
    [{ ...proposalView, status: 'cancelled' }],
    { now: 1_796_400_000_000, endpoint: 'local' },
  );
  assert.equal(h5.verdict, 'pass');

  // Step 5: Close nonce account and return 100% of rent to rigKey.
  const rigBeforeClose = svm.getAccount(rigKey.publicKey).lamports;
  const closeNonce = compileV0Transaction({
    payerKey: rigKey.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: buildCloseNonceInstructions({
      noncePubkey,
      authority: rigKey.publicKey,
      recipient: rigKey.publicKey,
      lamports: nonceAccAfter.lamports,
    }),
  });
  sendSigned(svm, closeNonce.tx, [rigKey]);
  advance(svm);
  assert.equal(svm.getAccount(noncePubkey), null, 'Nonce account must be closed after full withdrawal');
  const rigAfterClose = svm.getAccount(rigKey.publicKey).lamports;
  assert.ok(
    rigAfterClose > rigBeforeClose,
    `Rig balance should increase when nonce rent is returned (${rigBeforeClose} -> ${rigAfterClose})`,
  );
  const vaultAcc = svm.getAccount(squad.vaultPda);
  assert.equal(vaultAcc, null, 'Vault must hold 0 lamports');
});
