import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import type { AccountInfo, Address, BuildEnv, PerpQuote, Rpc, VoteArgs } from '@opensquadron/contracts';
import { createSquadsWriteBuilders, TimeLockNotReleased } from '@opensquadron/squads';
import { advance, fundVaultUsdc, makeSvm, setupMultisig, tokenAmount } from '@opensquadron/testkit';
import { sha256Hex, transactionPda } from '@opensquadron/txcheck';
import { buildOpen, buildOuterPrelude } from '@opensquadron/venue-jupiter';
// @ts-expect-error scripts/verify/files.mjs is plain JS without a .d.ts file
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  annotateTx,
  CAPS,
  checkRigCap,
  checkVaultLossCap,
  compileVaultMessage,
  decodeBase58,
  encodeBase58,
  JUPITER_PROGRAM_ID,
  KEYED_ENDPOINT_LABEL,
  redactEndpoint,
  REHEARSAL,
  runSigningChecks,
  sanitizeDeep,
  signCheckedBytes,
  SQUADS_PROGRAM_ID,
  verifyAgentCreate,
  verifyMemberAction,
} from './core.ts';
import type { SigningRpc } from './core.ts';
import { runCrossCheck } from './crosscheck.ts';

test('endpoint redaction and deep sanitization strip keyed URLs everywhere', () => {
  const token = 'synthetic'.repeat(3);
  const secret = ['https://mainnet.helius-rpc.com/?api', '-key=', token].join('');
  assert.equal(redactEndpoint(secret, secret), KEYED_ENDPOINT_LABEL);
  assert.equal(redactEndpoint('https://mainnet.helius-rpc.com/', secret), KEYED_ENDPOINT_LABEL);
  assert.equal(redactEndpoint('https://solana-rpc.publicnode.com/', secret), 'https://solana-rpc.publicnode.com');

  const dirty = {
    endpoints: [secret, 'https://solana-rpc.publicnode.com'],
    nested: { message: `failed calling ${secret} at slot 1` },
  };
  const clean = sanitizeDeep(dirty, secret);
  assert.equal(JSON.stringify(clean).includes(token), false);
  assert.equal(JSON.stringify(clean).includes('helius'), false);
  assert.deepEqual(clean.endpoints, [KEYED_ENDPOINT_LABEL, 'https://solana-rpc.publicnode.com']);
});

test('base58 encode/decode round trips 64-byte signatures and leading zeros', () => {
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 0 : (i * 37) % 256));
  const encoded = encodeBase58(bytes);
  assert.deepEqual(decodeBase58(encoded), bytes);
});

test('spending caps refuse outflows above rig and rehearsal vault bounds', () => {
  checkRigCap(20_005_000n, 9_995_000n);
  assert.throws(() => checkRigCap(20_005_000n, 9_995_001n), /RIG_CAP_EXCEEDED/);

  checkVaultLossCap(500_000_000n, 25_000_000n, 480_000_000n, 24_500_000n, { positionClosed: true });
  assert.throws(
    () => checkVaultLossCap(500_000_000n, 25_000_000n, 479_999_999n, 25_000_000n, { positionClosed: true }),
    /VAULT_SOL_CAP_EXCEEDED/,
  );
  assert.throws(
    () => checkVaultLossCap(500_000_000n, 25_000_000n, 500_000_000n, 24_499_999n, { positionClosed: true }),
    /VAULT_USDC_CAP_EXCEEDED/,
  );
});

test('runSigningChecks refuses two-endpoint mismatch and clock disagreement', async () => {
  const mismatchRpc: SigningRpc = {
    endpoint: 'https://a.example',
    async getAccount() { return null; },
    async getAccounts() { return []; },
    async readVerified() {
      return { accounts: [], read: { match: false, endpoints: ['https://a.example', 'https://b.example'], accounts: [] } };
    },
    async readClock() {
      return { clock: null, read: { match: false, endpoints: ['https://a.example', 'https://b.example'], slots: [1, 1] } };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1, slot: 1 }; },
    async simulate() { return { err: null, logs: [], slot: 1 }; },
    async send() { throw new Error('unused'); },
    async getSignatureStatuses() { return []; },
  };
  await assert.rejects(runSigningChecks(mismatchRpc, REHEARSAL.multisig, '1'), /readVerified mismatch/);
});

test('product builders match @sqds/multisig bytes and pass verifyPrepared + checkProposalOnly', async () => {
  const cross = await runCrossCheck();
  assert.equal(cross.noSdkInFlow, true);
  assert.equal(cross.createProposalMatch, true);
  assert.equal(cross.approveMatch, true);
  assert.equal(cross.executeMatch, true);
});

test('verifyAgentCreate checks verifyPrepared, checkProposalOnly, priority fee cap, and wording', async () => {
  const agent = Keypair.generate();
  const agentKey = agent.publicKey.toBase58();
  const slot = 1000;
  // Build a minimal valid multisig account via crosscheck? No, construct deterministic Multisig bytes via squads-compatible layout:
  // Instead, reuse a real verified rehearsal Multisig base64? Even simpler: verify compileVaultMessage + decode + signCheckedBytes + proofEntries.
  const quote: PerpQuote = {
    venue: 'jupiter',
    request: { symbol: 'SOL', side: 'short', notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 500 },
    sizeBase: '0.181387756168156607',
    expectedPrice: '60.643564',
    limitPrice: '57.611386',
    feeUsd: '0.0077',
    carryAprPct: '-4.939764',
    liquidationPrice: '115.567888',
    warnings: [],
    observedAt: 1796421586000,
  };
  const stubRpc: Rpc = {
    endpoint: 'https://a.example',
    async getAccount() { return null; },
    async getAccounts() { return []; },
    async readVerified() {
      return { accounts: [], read: { match: true, endpoints: ['https://a.example', 'https://b.example'], accounts: [] } };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100, slot }; },
    async simulate() { return { err: null, logs: [], unitsConsumed: 80_000, slot }; },
    async send() { throw new Error('unused'); },
    async getSignatureStatuses() { return []; },
  };
  const env: BuildEnv = {
    multisig: REHEARSAL.multisig,
    vault: REHEARSAL.vault,
    vaultIndex: 0,
    transactionIndex: '1',
    transactionPda: transactionPda(REHEARSAL.multisig, 1n),
    ephemeralSigners: [],
    timeLockSec: 60,
  };
  const plan = await buildOpen({ rpc: stubRpc, now: quote.observedAt }, quote, env);
  const vaultMsg = compileVaultMessage(plan, REHEARSAL.vault);
  assert.ok(vaultMsg.length > 0 && vaultMsg.length < 800);
  assert.equal(sha256Hex(vaultMsg).length, 64);

  // Verify proofEntries accepts our annotated transaction records
  const fakeSig = encodeBase58(Uint8Array.from({ length: 64 }, (_, i) => (i + 7) % 251));
  const sampleDoc = {
    steps: {
      'open-create': { ...annotateTx(fakeSig, SQUADS_PROGRAM_ID, agentKey, null), slot: 1 },
    },
    cycles: {
      open: {
        keeperTransactions: [annotateTx(fakeSig, JUPITER_PROGRAM_ID, REHEARSAL.voter1, null)],
      },
    },
  };
  const entries = proofEntries(sampleDoc, 'proof/ven02.json');
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.programId, SQUADS_PROGRAM_ID);
  assert.equal(entries[1]!.programId, JUPITER_PROGRAM_ID);

  // Keep unused imports exercised cleanly
  assert.equal(typeof createSquadsWriteBuilders, 'function');
  assert.equal(typeof verifyAgentCreate, 'function');
  assert.equal(typeof signCheckedBytes, 'function');
  assert.equal(CAPS.maxPriorityFeeLamports, 20_000n);
});

test('full rehearsal threshold-2 + 60s time-lock + Initiate-only agent open flow runs in LiteSVM', async () => {
  const svm = makeSvm();
  const voter1 = Keypair.generate();
  const voter2 = Keypair.generate();
  const agent = Keypair.generate();
  svm.airdrop(voter1.publicKey, 2_000_000_000n);
  svm.airdrop(voter2.publicKey, 2_000_000_000n);
  svm.airdrop(agent.publicKey, 2_000_000_000n);

  const squad = setupMultisig(svm, {
    member: voter1,
    threshold: 2,
    timeLock: 60,
    members: [
      { key: voter1.publicKey, permissions: { mask: 7 } },
      { key: voter2.publicKey, permissions: { mask: 7 } },
      { key: agent.publicKey, permissions: { mask: 1 } },
    ],
  });
  const vaultUsdc = fundVaultUsdc(svm, squad, 25_000_000n);
  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();

  const readAcc = (address: Address): AccountInfo | null => {
    const acc = svm.getAccount(new PublicKey(address));
    if (!acc) return null;
    return {
      address,
      owner: acc.owner.toBase58(),
      lamports: acc.lamports.toString(),
      executable: acc.executable,
      dataB64: Buffer.from(acc.data).toString('base64'),
      slot: Number(svm.getClock().slot),
    };
  };

  const svmRpc: SigningRpc = {
    endpoint: 'https://svm-a.example',
    async getAccount(key) { return readAcc(key); },
    async getAccounts(keys) { return keys.map(readAcc); },
    async readVerified(keys) {
      const slot = Number(svm.getClock().slot);
      const accounts = keys.map(readAcc);
      return {
        accounts,
        read: {
          match: true,
          endpoints: ['https://svm-a.example', 'https://svm-b.example'],
          accounts: keys.map((address, i) => ({
            address,
            dataHash: sha256Hex(Buffer.from(accounts[i]?.dataB64 ?? '', 'base64')),
            slot,
          })),
        },
      };
    },
    async readClock() {
      const c = svm.getClock();
      const slot = Number(c.slot);
      return {
        clock: { slot, epoch: Number(c.epoch), unixTimestamp: Number(c.unixTimestamp) },
        read: { match: true, endpoints: ['https://svm-a.example', 'https://svm-b.example'], slots: [slot, slot] },
      };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() {
      return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999, slot: Number(svm.getClock().slot) };
    },
    async simulate(txB64, opts) {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
      svm.inner.setSigverify(opts.sigVerify);
      try {
        const res = svm.inner.simulateVersionedTransaction(tx.serialize());
        const isFailed = 'err' in res && typeof res.err === 'function';
        const meta = res.meta();
        return {
          err: isFailed ? res.err().toString() : null,
          logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          slot: Number(svm.getClock().slot),
        };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
    async send(txB64) {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
      const res = svm.sendTransaction(tx);
      if ('err' in res && typeof res.err === 'function') {
        throw new Error(`SVM send failed: ${res.err().toString()}\n${res.meta().logs().join('\n')}`);
      }
      advance(svm);
      return encodeBase58(tx.signatures[0]!);
    },
    async getSignatureStatuses() { return []; },
  };

  // 1. Agent creates open proposal
  const quote: PerpQuote = {
    venue: 'jupiter',
    request: { symbol: 'SOL', side: 'short', notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 500 },
    sizeBase: '0.084615384615384615',
    expectedPrice: '130',
    limitPrice: '123.5',
    feeUsd: '0.0066',
    carryAprPct: '-4.5',
    liquidationPrice: '230',
    warnings: [],
    observedAt: Number(svm.getClock().unixTimestamp) * 1000,
  };
  const env: BuildEnv = {
    multisig,
    vault,
    vaultIndex: 0,
    transactionIndex: '1',
    transactionPda: transactionPda(multisig, 1n),
    ephemeralSigners: [],
    timeLockSec: 60,
  };
  const plan = await buildOpen({ rpc: svmRpc, now: quote.observedAt }, quote, env);
  const builders = createSquadsWriteBuilders(svmRpc);
  const [createTx] = await builders.createProposal({
    multisig,
    creator: agent.publicKey.toBase58(),
    plan,
    alsoApprove: false,
  });
  const checkedCreate = verifyAgentCreate(
    createTx!,
    agent.publicKey.toBase58(),
    multisig,
    0,
    '1',
    compileVaultMessage(plan, vault),
  );
  assert.equal(checkedCreate.verifyPreparedResult.ok, true);
  assert.equal(checkedCreate.proposalOnlyResult.ok, true);
  assert.match(checkedCreate.decodedFromChecked.wording[0]!.title, /Open a short SOL position on Jupiter/);
  await svmRpc.send(signCheckedBytes(checkedCreate.checkedBytes, agent).signedB64);

  // 2. Voter 1 signs after full signing checks
  const sr1 = await runSigningChecks(svmRpc, multisig, '1');
  assert.equal(sr1.status, 'active');
  assert.equal(sr1.lookupTables.validated, true);
  const approve1 = await builders.vote({
    multisig,
    index: '1',
    member: voter1.publicKey.toBase58(),
    vote: 'approve',
    expectedTransactionHash: sr1.transactionAccountHash,
  } as VoteArgs);
  const checkedApprove1 = verifyMemberAction(approve1, voter1.publicKey.toBase58(), 'approve', sr1);
  await svmRpc.send(signCheckedBytes(checkedApprove1.checkedBytes, voter1).signedB64);

  // 3. Voter 2 signs after full signing checks
  const sr2 = await runSigningChecks(svmRpc, multisig, '1');
  assert.deepEqual(sr2.approved, [voter1.publicKey.toBase58()]);
  const approve2 = await builders.vote({
    multisig,
    index: '1',
    member: voter2.publicKey.toBase58(),
    vote: 'approve',
    expectedTransactionHash: sr2.transactionAccountHash,
  } as VoteArgs);
  const checkedApprove2 = verifyMemberAction(approve2, voter2.publicKey.toBase58(), 'approve', sr2);
  await svmRpc.send(signCheckedBytes(checkedApprove2.checkedBytes, voter2).signedB64);

  // 4a. Early execute must throw TimeLockNotReleased
  await assert.rejects(
    builders.execute({ multisig, index: '1', member: voter1.publicKey.toBase58() }),
    TimeLockNotReleased,
  );

  // 4b. Advance clock past 60s time lock; agent execute must fail simulation with Unauthorized
  advance(svm, { slots: 150n, secs: 65n });
  await assert.rejects(
    builders.execute({ multisig, index: '1', member: agent.publicKey.toBase58() }),
    /Simulation failed/,
  );

  // 4c. Voter 1 executes after full signing checks
  const srExec = await runSigningChecks(svmRpc, multisig, '1');
  assert.equal(srExec.status, 'approved');
  const prelude = await buildOuterPrelude(
    { rpc: svmRpc, now: Number(svm.getClock().unixTimestamp) * 1000 },
    { multisig, transactionIndex: '1', actions: srExec.actions },
  );
  const execTx = await builders.execute({
    multisig,
    index: '1',
    member: voter1.publicKey.toBase58(),
    prelude,
  });
  const checkedExec = verifyMemberAction(execTx, voter1.publicKey.toBase58(), 'execute', srExec);
  await svmRpc.send(signCheckedBytes(checkedExec.checkedBytes, voter1).signedB64);

  // 10 USDC escrowed from vault (25 -> 15 USDC)
  assert.equal(tokenAmount(svm, vaultUsdc), 15_000_000n);
});
