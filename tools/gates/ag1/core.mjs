import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import * as squads from '@sqds/multisig';

export const RIG = new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY');
export const TEST_AGENT = new PublicKey('33p7BX4Z4egCjQX3PLK6mgxbjP6wtPVkpTuNoK3ybvHS');
export const R2_MULTISIG = new PublicKey('GMfYSHQnoznibMDudHHGCu15adbJUYKor2ehjqhfZmcc');
export const R2_VAULT = new PublicKey('5RFD3sJ1DoYapZEq51p37U58ypRT5H9PZtmUaLq88mPm');
export const R2_USDC_ATA = new PublicKey('HNXj74ReisHz3z4SR3YjXRDEnQ2VJwPavV57kZCg3Bu4');
export const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const SQUADS_PROGRAM_ID = squads.PROGRAM_ID;

export const ENDPOINTS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
];

export const RIG_SOL_CAP = 20_000_000n;
export const RIG_USDC_CAP = 0n;
export const MAX_PRIORITY_FEE_LAMPORTS = 20_000n;
export const PACKET_LIMIT = 1232;

export const UNAUTHORIZED_CODE = 6004;
export const CONSTRAINT_SEEDS_CODE = 2006;

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const stringify = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n';

export function nativeInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  if (!Number.isSafeInteger(value)) throw new Error(`Unsafe native integer: ${String(value)}`);
  return BigInt(value);
}

export function usdcAta(owner) {
  return getAssociatedTokenAddressSync(USDC_MINT, owner, true);
}

export function tokenAccountAmount(account) {
  if (!account) return 0n;
  const data = Buffer.isBuffer(account.data) ? account.data : Buffer.from(account.data, 'base64');
  if (data.length < 72) throw new Error('Invalid SPL token account data length');
  return data.readBigUInt64LE(64);
}

export function assertSame(a, b, label = 'RPC state') {
  if (stringify(a) !== stringify(b)) throw new Error(`ENDPOINT_MISMATCH: Stop (${label})`);
}

export function checkCap(spent, next) {
  const spentSol = nativeInteger(spent.sol);
  const spentUsdc = nativeInteger(spent.usdc);
  const nextSol = nativeInteger(next.sol);
  const nextUsdc = nativeInteger(next.usdc);
  if (nextSol < 0n || nextUsdc < 0n) throw new Error('Negative next-send bound');
  if (spentSol + nextSol > RIG_SOL_CAP || spentUsdc + nextUsdc > RIG_USDC_CAP) {
    throw new Error(`SPENDING_CAP: spent=(${spentSol}, ${spentUsdc}) next=(${nextSol}, ${nextUsdc}) cap=(${RIG_SOL_CAP}, ${RIG_USDC_CAP})`);
  }
}

export function computeBudget(units, microLamports) {
  const u = nativeInteger(units);
  const p = nativeInteger(microLamports);
  if (u <= 0n || p < 0n) throw new Error('Invalid compute budget parameters');
  const priorityFeeLamports = (u * p + 999_999n) / 1_000_000n;
  if (priorityFeeLamports > MAX_PRIORITY_FEE_LAMPORTS) {
    throw new Error(`PRIORITY_FEE_CAP: ${priorityFeeLamports} > ${MAX_PRIORITY_FEE_LAMPORTS}`);
  }
  return {
    units: Number(u),
    microLamports: Number(p),
    priorityFeeLamports,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: Number(u) }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Number(p) }),
    ],
  };
}

export function deriveProposalAddresses(multisigPda, transactionIndex) {
  const index = nativeInteger(transactionIndex);
  const [transactionPda] = squads.getTransactionPda({ multisigPda, index });
  const [proposalPda] = squads.getProposalPda({ multisigPda, transactionIndex: index });
  const [ephemeralSignerPda] = squads.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: 0 });
  return { index, transactionPda, proposalPda, ephemeralSignerPda };
}

export function serializeInnerInstructions(instructions) {
  return instructions.map(ix => ({
    programId: ix.programId.toBase58(),
    keys: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: !!k.isSigner, isWritable: !!k.isWritable })),
    data: Buffer.from(ix.data).toString('base64'),
  }));
}

export function deserializeInnerInstructions(records) {
  return records.map(ix => new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map(k => ({ pubkey: new PublicKey(k.pubkey), isSigner: !!k.isSigner, isWritable: !!k.isWritable })),
    data: Buffer.from(ix.data, 'base64'),
  }));
}

export function buildAgentMemoProposal({ multisigPda, vaultPda, transactionIndex, creator, rentPayer, tag, memo }) {
  const addresses = deriveProposalAddresses(multisigPda, transactionIndex);
  const innerInstructions = [
    new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [{ pubkey: addresses.ephemeralSignerPda, isSigner: true, isWritable: false }],
      data: Buffer.from(tag, 'utf8'),
    }),
  ];
  const transactionMessage = new TransactionMessage({
    payerKey: vaultPda,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: innerInstructions,
  });
  const innerRecords = serializeInnerInstructions(innerInstructions);
  const instructions = [
    squads.instructions.vaultTransactionCreate({
      multisigPda,
      transactionIndex: addresses.index,
      creator,
      rentPayer,
      vaultIndex: 0,
      ephemeralSigners: 1,
      transactionMessage,
      memo,
    }),
    squads.instructions.proposalCreate({
      multisigPda,
      transactionIndex: addresses.index,
      creator,
      rentPayer,
    }),
  ];
  return {
    addresses: {
      index: addresses.index.toString(),
      transactionPda: addresses.transactionPda.toBase58(),
      proposalPda: addresses.proposalPda.toBase58(),
      ephemeralSignerPda: addresses.ephemeralSignerPda.toBase58(),
    },
    innerInstructions: innerRecords,
    innerMessageSha256: hash(stringify(innerRecords)),
    instructions,
  };
}

export function makeVerifiedConnection(snapshotMap) {
  return {
    getAccountInfo: async key => {
      const address = key.toBase58();
      if (!snapshotMap.has(address)) throw new Error(`Unexpected SDK read outside verified snapshot: ${address}`);
      const account = snapshotMap.get(address);
      if (!account) return null;
      const lamports = nativeInteger(account.lamports);
      if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Account lamports exceed safe JS number range');
      const data = Buffer.isBuffer(account.data) ? account.data : Buffer.from(account.data, 'base64');
      return {
        data,
        owner: new PublicKey(account.owner),
        lamports: Number(lamports),
        executable: !!account.executable,
        rentEpoch: 0,
      };
    },
  };
}

export async function buildRefusalInstructions({ multisigPda, transactionIndex, member, verifiedAccounts }) {
  const index = nativeInteger(transactionIndex);
  const approve = squads.instructions.proposalApprove({ multisigPda, transactionIndex: index, member });
  const reject = squads.instructions.proposalReject({ multisigPda, transactionIndex: index, member });
  const cancelV2 = squads.instructions.proposalCancelV2({ multisigPda, transactionIndex: index, member });
  const { instruction: execute } = await squads.instructions.vaultTransactionExecute({
    connection: makeVerifiedConnection(verifiedAccounts),
    multisigPda,
    transactionIndex: index,
    member,
  });
  return { approve, reject, cancelV2, execute };
}

export function buildRejectAndCloseInstructions({ multisigPda, rentCollector, member, indices }) {
  const instructions = [];
  for (const rawIndex of indices) {
    const index = nativeInteger(rawIndex);
    instructions.push(
      squads.instructions.proposalReject({ multisigPda, transactionIndex: index, member }),
      squads.instructions.vaultTransactionAccountsClose({ multisigPda, rentCollector, transactionIndex: index }),
    );
  }
  return instructions;
}

export function buildSweepInnerInstructions({ vaultPda, testAgent, rig, agentRestoreLamports, rigReturnLamports }) {
  const agentAmount = nativeInteger(agentRestoreLamports);
  const rigAmount = nativeInteger(rigReturnLamports);
  if (agentAmount < 0n || rigAmount < 0n) throw new Error('Negative sweep transfer amount');
  const instructions = [];
  if (agentAmount > 0n) {
    instructions.push(SystemProgram.transfer({ fromPubkey: vaultPda, toPubkey: testAgent, lamports: agentAmount }));
  }
  if (rigAmount > 0n) {
    instructions.push(SystemProgram.transfer({ fromPubkey: vaultPda, toPubkey: rig, lamports: rigAmount }));
  }
  if (!instructions.length) throw new Error('Empty sweep transfer list');
  return instructions;
}

export function assertR2Multisig(account, { multisigPda = R2_MULTISIG, vaultPda = R2_VAULT, rig = RIG, testAgent = TEST_AGENT } = {}) {
  assert(account, 'R2 multisig account is absent');
  assert.equal(account.owner, SQUADS_PROGRAM_ID.toBase58(), 'R2 multisig owner mismatch');
  const data = Buffer.isBuffer(account.data) ? account.data : Buffer.from(account.data, 'base64');
  const [ms] = squads.accounts.Multisig.deserialize(data);
  const [derived] = squads.getMultisigPda({ createKey: ms.createKey });
  assert.equal(derived.toBase58(), multisigPda.toBase58(), 'R2 multisig PDA mismatch');
  assert.equal(ms.threshold, 1, 'R2 threshold must be 1');
  assert.equal(ms.timeLock, 0, 'R2 timeLock must be 0');
  assert.equal(ms.configAuthority.toBase58(), PublicKey.default.toBase58(), 'R2 must be autonomous');
  assert.equal(ms.rentCollector?.toBase58() ?? null, vaultPda.toBase58(), 'R2 rentCollector must be R2 vault');
  const agentMember = ms.members.find(m => m.key.equals(testAgent));
  const rigMember = ms.members.find(m => m.key.equals(rig));
  assert(agentMember, 'test-agent missing from R2 members');
  assert(rigMember, 'rig missing from R2 members');
  assert.equal(agentMember.permissions.mask, 1, 'test-agent must hold Initiate-only permission (mask 1)');
  assert.equal(rigMember.permissions.mask, 7, 'rig must hold Initiate|Vote|Execute permissions (mask 7)');
  return {
    address: multisigPda.toBase58(),
    createKey: ms.createKey.toBase58(),
    threshold: ms.threshold,
    timeLock: ms.timeLock,
    transactionIndex: ms.transactionIndex.toString(),
    staleTransactionIndex: ms.staleTransactionIndex.toString(),
    rentCollector: ms.rentCollector.toBase58(),
    configAuthority: ms.configAuthority.toBase58(),
    members: ms.members.map(m => ({ key: m.key.toBase58(), permissionsMask: m.permissions.mask })),
    dataSha256: hash(data),
  };
}

export function verifyStoredVaultTransaction(account, expectedInnerRecords, { multisigPda = R2_MULTISIG, vaultIndex = 0, ephemeralSigners = 0 } = {}) {
  assert(account, 'Stored VaultTransaction account is absent');
  assert.equal(account.owner, SQUADS_PROGRAM_ID.toBase58(), 'Stored VaultTransaction owner mismatch');
  const data = Buffer.isBuffer(account.data) ? account.data : Buffer.from(account.data, 'base64');
  const [stored] = squads.accounts.VaultTransaction.deserialize(data);
  assert.equal(stored.multisig.toBase58(), multisigPda.toBase58(), 'Stored VaultTransaction multisig mismatch');
  assert.equal(stored.vaultIndex, vaultIndex, 'Stored VaultTransaction vaultIndex mismatch');
  assert.equal(stored.ephemeralSignerBumps.length, ephemeralSigners, 'Stored VaultTransaction ephemeralSigners mismatch');
  const actual = stored.message.instructions.map(ix => ({
    programId: stored.message.accountKeys[ix.programIdIndex].toBase58(),
    accounts: [...ix.accountIndexes].map(n => stored.message.accountKeys[n].toBase58()),
    data: Buffer.from(ix.data).toString('base64'),
  }));
  const expected = expectedInnerRecords.map(ix => ({
    programId: ix.programId,
    accounts: ix.keys.map(k => k.pubkey),
    data: ix.data,
  }));
  assertSame(actual, expected, 'Stored VaultTransaction inner message');
  return {
    creator: stored.creator.toBase58(),
    index: stored.index.toString(),
    ephemeralSigners: stored.ephemeralSignerBumps.length,
    dataSha256: hash(data),
  };
}

export function decodeProposalStatus(account) {
  assert(account, 'Proposal account is absent');
  assert.equal(account.owner, SQUADS_PROGRAM_ID.toBase58(), 'Proposal owner mismatch');
  const data = Buffer.isBuffer(account.data) ? account.data : Buffer.from(account.data, 'base64');
  const [proposal] = squads.accounts.Proposal.deserialize(data);
  return {
    multisig: proposal.multisig.toBase58(),
    transactionIndex: proposal.transactionIndex.toString(),
    status: proposal.status.__kind,
    approved: proposal.approved.map(k => k.toBase58()),
    rejected: proposal.rejected.map(k => k.toBase58()),
    cancelled: proposal.cancelled.map(k => k.toBase58()),
    dataSha256: hash(data),
  };
}

export function expectedCustomError(ixIndex, customCode) {
  return { InstructionError: [ixIndex, { Custom: customCode }] };
}

export function isSameError(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

export function hasProgramErrorInLogs(logs, programId, errorName, errorNumber = null, accountName = null) {
  const stack = [];
  for (const line of logs ?? []) {
    const invoke = /^Program (\S+) invoke \[\d+\]$/.exec(line);
    if (invoke) {
      stack.push(invoke[1]);
      continue;
    }
    if (stack.at(-1) === programId) {
      const hasName = line.includes(`Error Code: ${errorName}.`);
      const hasNum = errorNumber === null || line.includes(`Error Number: ${errorNumber}.`);
      const hasAcct = accountName === null || line.includes(`caused by account: ${accountName}.`);
      if (hasName && hasNum && hasAcct) return true;
    }
    if (/^Program \S+ (?:success|failed:)/.test(line)) stack.pop();
  }
  return false;
}

export function transactionKeys(tx) {
  const raw = tx.transaction.message.accountKeys.map(k => typeof k === 'string' ? k : k.pubkey);
  return [
    ...raw,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
}

export function attributedDebit(tx, address) {
  const keys = transactionKeys(tx);
  const index = keys.indexOf(address);
  const lamports = index < 0 ? 0n : nativeInteger(tx.meta.preBalances[index]) - nativeInteger(tx.meta.postBalances[index]);
  const sumUsdc = rows => (rows ?? [])
    .filter(r => r.owner === address && r.mint === USDC_MINT.toBase58())
    .reduce((acc, r) => acc + nativeInteger(r.uiTokenAmount.amount), 0n);
  const usdcRaw = sumUsdc(tx.meta.preTokenBalances) - sumUsdc(tx.meta.postTokenBalances);
  return { lamports, usdcRaw };
}
