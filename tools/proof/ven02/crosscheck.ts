/**
 * Independent cross-check script for VEN-02b.
 *
 * This file is the ONLY script under tools/proof/ven02/ that imports @sqds/multisig.
 * It verifies:
 *   1. tools/proof/ven02/core.ts and tools/proof/ven02/live.ts contain no @sqds/multisig imports.
 *   2. For identical Squads inputs (vault_transaction_create + proposal_create, proposal_approve,
 *      vault_transaction_execute), the Squads instruction bytes and accounts emitted by our
 *      @opensquadron/squads product builder match @sqds/multisig byte for byte.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as squads from '@sqds/multisig';
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { AccountInfo, Address, BuildEnv, Ctx, PerpQuote, Rpc } from '@opensquadron/contracts';
import { createSquadsWriteBuilders } from '@opensquadron/squads';
import { buildOpen } from '@opensquadron/venue-jupiter';
import { REHEARSAL, SQUADS_PROGRAM_ID, toBase64 } from './core.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const BLOCKHASH = '11111111111111111111111111111111';
const CLOCK_SYSVAR = 'SysvarC1ock11111111111111111111111111111111';
const SYSVAR_OWNER = 'Sysvar1111111111111111111111111111111111111';

export interface CrossCheckResult {
  noSdkInFlow: boolean;
  createProposalMatch: boolean;
  approveMatch: boolean;
  executeMatch: boolean;
  checkedAt: string;
}

function makeClockAccount(unixTimestamp: bigint, slot = 1000): AccountInfo {
  const buf = Buffer.alloc(40);
  buf.writeBigUInt64LE(BigInt(slot), 0);
  buf.writeBigUInt64LE(1n, 8);
  buf.writeBigUInt64LE(100n, 16);
  buf.writeBigUInt64LE(1n, 24);
  buf.writeBigInt64LE(unixTimestamp, 32);
  return {
    address: CLOCK_SYSVAR,
    owner: SYSVAR_OWNER,
    lamports: '1169280',
    executable: false,
    dataB64: buf.toString('base64'),
    slot,
  };
}

function makeMultisigAccount(index: bigint, slot = 1000): AccountInfo {
  const createKey = new PublicKey('6cHwVtW76vSQjDc9MnDteZc4eE3KPng2qwwPiTtthVjr');
  const [ms, bump] = squads.getMultisigPda({ createKey });
  assert.equal(ms.toBase58(), REHEARSAL.multisig);
  const data = squads.accounts.Multisig.fromArgs({
    createKey,
    configAuthority: PublicKey.default,
    threshold: REHEARSAL.threshold,
    timeLock: REHEARSAL.timeLockSec,
    transactionIndex: Number(index),
    staleTransactionIndex: 0,
    rentCollector: new PublicKey(REHEARSAL.vault),
    bump,
    members: [
      { key: new PublicKey(REHEARSAL.voter1), permissions: { mask: 7 } },
      { key: new PublicKey(REHEARSAL.voter2), permissions: { mask: 7 } },
      { key: new PublicKey(REHEARSAL.agent), permissions: { mask: 1 } },
    ],
  }).serialize()[0];
  return {
    address: REHEARSAL.multisig,
    owner: SQUADS_PROGRAM_ID,
    lamports: '1823720',
    executable: false,
    dataB64: Buffer.from(data).toString('base64'),
    slot,
  };
}

function makeProposalAccount(index: bigint, statusKind: 'Active' | 'Approved', timestamp: number, slot = 1000): AccountInfo {
  const multisigPda = new PublicKey(REHEARSAL.multisig);
  const [prop, bump] = squads.getProposalPda({ multisigPda, transactionIndex: index });
  const data = squads.accounts.Proposal.fromArgs({
    multisig: multisigPda,
    transactionIndex: Number(index),
    status: { __kind: statusKind, timestamp },
    bump,
    approved:
      statusKind === 'Approved'
        ? [new PublicKey(REHEARSAL.voter1), new PublicKey(REHEARSAL.voter2)]
        : [],
    rejected: [],
    cancelled: [],
  }).serialize()[0];
  return {
    address: prop.toBase58(),
    owner: SQUADS_PROGRAM_ID,
    lamports: '1981200',
    executable: false,
    dataB64: Buffer.from(data).toString('base64'),
    slot,
  };
}

function makeVaultTxAccount(index: bigint, innerInstructions: TransactionInstruction[], slot = 1000): AccountInfo {
  const multisigPda = new PublicKey(REHEARSAL.multisig);
  const [txPda, bump] = squads.getTransactionPda({ multisigPda, index });
  const [vaultPdaKey, vaultBump] = squads.getVaultPda({ multisigPda, index: 0 });
  const message = new TransactionMessage({
    payerKey: vaultPdaKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: innerInstructions,
  }).compileToV0Message();
  const numSigners = message.header.numRequiredSignatures;
  const data = squads.accounts.VaultTransaction.fromArgs({
    multisig: multisigPda,
    creator: new PublicKey(REHEARSAL.agent),
    index: Number(index),
    bump,
    vaultIndex: 0,
    vaultBump,
    ephemeralSignerBumps: new Uint8Array(0),
    message: {
      numSigners,
      numWritableSigners: numSigners - message.header.numReadonlySignedAccounts,
      numWritableNonSigners:
        message.staticAccountKeys.length - numSigners - message.header.numReadonlyUnsignedAccounts,
      accountKeys: message.staticAccountKeys,
      instructions: message.compiledInstructions.map((ix) => ({
        programIdIndex: ix.programIdIndex,
        accountIndexes: Uint8Array.from(ix.accountKeyIndexes),
        data: Uint8Array.from(ix.data),
      })),
      addressTableLookups: [],
    },
  }).serialize()[0];
  return {
    address: txPda.toBase58(),
    owner: SQUADS_PROGRAM_ID,
    lamports: '4000000',
    executable: false,
    dataB64: Buffer.from(data).toString('base64'),
    slot,
  };
}

function extractSquadsIxs(txB64: string) {
  const tx = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
  const keys = tx.message.staticAccountKeys;
  const header = tx.message.header;
  const isSigner = (idx: number) => idx < header.numRequiredSignatures;
  const isWritable = (idx: number) => {
    const n = header.numRequiredSignatures;
    if (idx < n) return idx < n - header.numReadonlySignedAccounts;
    return idx < keys.length - header.numReadonlyUnsignedAccounts;
  };
  return tx.message.compiledInstructions
    .filter((ix) => keys[ix.programIdIndex]!.toBase58() === SQUADS_PROGRAM_ID)
    .map((ix) => ({
      programId: keys[ix.programIdIndex]!.toBase58(),
      keys: ix.accountKeyIndexes.map((idx) => ({
        pubkey: keys[idx]!.toBase58(),
        isSigner: isSigner(idx),
        isWritable: isWritable(idx),
      })),
      dataB64: toBase64(ix.data),
    }));
}

function compileSdkMessage(
  payer: Address,
  instructions: TransactionInstruction[],
  options: { units: number; heapBytes?: number },
): Uint8Array {
  const budget = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: options.units }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0n }),
    ...(options.heapBytes ? [ComputeBudgetProgram.requestHeapFrame({ bytes: options.heapBytes })] : []),
  ];
  const msg = new TransactionMessage({
    payerKey: new PublicKey(payer),
    recentBlockhash: BLOCKHASH,
    instructions: [...budget, ...instructions],
  }).compileToV0Message();
  return new VersionedTransaction(msg).serialize();
}

export async function runCrossCheck(): Promise<CrossCheckResult> {
  // 1. Assert neither core.ts nor live.ts imports @sqds/multisig
  for (const file of ['core.ts', 'live.ts']) {
    let source = '';
    try {
      source = readFileSync(join(HERE, file), 'utf8');
    } catch {
      continue;
    }
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(
      /@sqds\/multisig/.test(stripped),
      false,
      `${file} must not import or reference @sqds/multisig`,
    );
  }

  // 2. Compare product builder bytes vs @sqds/multisig directly for the rehearsal squadron
  const store = new Map<Address, AccountInfo>();
  const slot = 477533546;
  const approvedTs = 1796421500;
  store.set(REHEARSAL.multisig, makeMultisigAccount(0n, slot));
  store.set(CLOCK_SYSVAR, makeClockAccount(BigInt(approvedTs + 120), slot));

  const stubRpc: Rpc & { readClock(): Promise<{ clock: { slot: number; epoch: number; unixTimestamp: number }; read: { match: true; endpoints: [string, string]; slots: [number, number] } }> } = {
    endpoint: 'https://a.example',
    async getAccount(key) { return store.get(key) ?? null; },
    async getAccounts(keys) { return keys.map((k) => store.get(k) ?? null); },
    async readVerified(keys) {
      const accounts = keys.map((k) => store.get(k) ?? null);
      return {
        accounts,
        read: {
          match: true,
          endpoints: ['https://a.example', 'https://b.example'],
          accounts: keys.map((address) => ({ address, dataHash: '0'.repeat(64), slot })),
        },
      };
    },
    async readClock() {
      return {
        clock: { slot, epoch: 1105, unixTimestamp: approvedTs + 120 },
        read: { match: true, endpoints: ['https://a.example', 'https://b.example'], slots: [slot, slot] },
      };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() { return { blockhash: BLOCKHASH, lastValidBlockHeight: 999_999, slot }; },
    async simulate() { return { err: null, logs: [], unitsConsumed: 120_000, slot }; },
    async send() { throw new Error('Cross-check never sends'); },
    async getSignatureStatuses() { return []; },
  };

  const ctx: Ctx = { rpc: stubRpc, now: (approvedTs + 120) * 1000 };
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
    observedAt: ctx.now,
  };
  const multisigPda = new PublicKey(REHEARSAL.multisig);
  const [txPda] = squads.getTransactionPda({ multisigPda, index: 1n });
  const env: BuildEnv = {
    multisig: REHEARSAL.multisig,
    vault: REHEARSAL.vault,
    vaultIndex: 0,
    transactionIndex: '1',
    transactionPda: txPda.toBase58(),
    ephemeralSigners: [],
    timeLockSec: 60,
  };
  const plan = await buildOpen(ctx, quote, env);
  const innerIxs = plan.instructions.map(
    (ix) =>
      new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
        data: Buffer.from(ix.dataB64, 'base64'),
      }),
  );

  const builders = createSquadsWriteBuilders(stubRpc);

  // (a) Create vault tx + proposal (agent, alsoApprove: false)
  const [created] = await builders.createProposal({
    multisig: REHEARSAL.multisig,
    creator: REHEARSAL.agent,
    plan,
    alsoApprove: false,
  });
  const sdkCreateBytes = compileSdkMessage(
    REHEARSAL.agent,
    [
      squads.instructions.vaultTransactionCreate({
        multisigPda,
        transactionIndex: 1n,
        creator: new PublicKey(REHEARSAL.agent),
        rentPayer: new PublicKey(REHEARSAL.agent),
        vaultIndex: 0,
        ephemeralSigners: 0,
        transactionMessage: new TransactionMessage({
          payerKey: new PublicKey(REHEARSAL.vault),
          recentBlockhash: PublicKey.default.toBase58(),
          instructions: innerIxs,
        }),
        addressLookupTableAccounts: [],
      }),
      squads.instructions.proposalCreate({
        multisigPda,
        transactionIndex: 1n,
        creator: new PublicKey(REHEARSAL.agent),
        rentPayer: new PublicKey(REHEARSAL.agent),
      }),
    ],
    { units: created!.computeUnitLimit, heapBytes: created!.heapBytes },
  );
  assert.equal(created!.txB64, toBase64(sdkCreateBytes));
  assert.deepEqual(extractSquadsIxs(created!.txB64), extractSquadsIxs(toBase64(sdkCreateBytes)));

  // Seed transaction + Active proposal for approve cross-check
  store.set(REHEARSAL.multisig, makeMultisigAccount(1n, slot));
  const vaultTxAccount = makeVaultTxAccount(1n, innerIxs, slot);
  const activeProp = makeProposalAccount(1n, 'Active', approvedTs, slot);
  store.set(vaultTxAccount.address, vaultTxAccount);
  store.set(activeProp.address, activeProp);

  // (b) Approve (voter 1)
  const approved = await builders.vote({
    multisig: REHEARSAL.multisig,
    index: '1',
    member: REHEARSAL.voter1,
    vote: 'approve',
  });
  const sdkApproveBytes = compileSdkMessage(
    REHEARSAL.voter1,
    [
      squads.instructions.proposalApprove({
        multisigPda,
        transactionIndex: 1n,
        member: new PublicKey(REHEARSAL.voter1),
      }),
    ],
    { units: approved.computeUnitLimit, heapBytes: approved.heapBytes },
  );
  assert.equal(approved.txB64, toBase64(sdkApproveBytes));
  assert.deepEqual(extractSquadsIxs(approved.txB64), extractSquadsIxs(toBase64(sdkApproveBytes)));

  // (c) Execute (voter 1, after 60s time lock)
  const approvedProp = makeProposalAccount(1n, 'Approved', approvedTs, slot);
  store.set(approvedProp.address, approvedProp);
  const executed = await builders.execute({
    multisig: REHEARSAL.multisig,
    index: '1',
    member: REHEARSAL.voter1,
    prelude: { instructions: [], lookupTables: [], computeUnitLimit: 300_000 },
  });
  const sdkConnection = {
    async getAccountInfo(key: PublicKey) {
      const a = store.get(key.toBase58());
      if (!a) return null;
      return {
        data: Buffer.from(a.dataB64, 'base64'),
        owner: new PublicKey(a.owner),
        lamports: Number(a.lamports),
        executable: a.executable,
        rentEpoch: 0,
      };
    },
  };
  const { instruction: sdkExecIx } = await squads.instructions.vaultTransactionExecute({
    connection: sdkConnection as Parameters<typeof squads.instructions.vaultTransactionExecute>[0]['connection'],
    multisigPda,
    transactionIndex: 1n,
    member: new PublicKey(REHEARSAL.voter1),
  });
  const sdkExecBytes = compileSdkMessage(REHEARSAL.voter1, [sdkExecIx], {
    units: executed.computeUnitLimit,
    heapBytes: executed.heapBytes,
  });
  assert.equal(executed.txB64, toBase64(sdkExecBytes));
  assert.deepEqual(extractSquadsIxs(executed.txB64), extractSquadsIxs(toBase64(sdkExecBytes)));

  return {
    noSdkInFlow: true,
    createProposalMatch: true,
    approveMatch: true,
    executeMatch: true,
    checkedAt: new Date().toISOString(),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await runCrossCheck();
  console.log(JSON.stringify(result, null, 2));
}
