// Adapted from perps-sim/src/harness.mjs; ISC notice in ../NOTICE.
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage } from '@solana/web3.js';
import type { AccountInfo, Connection, TransactionInstruction } from '@solana/web3.js';
import * as multisig from '@sqds/multisig';
import { SQUADS } from './addresses.ts';
import { advance } from './svm.ts';
import type { Svm, SvmAccount } from './svm.ts';
import { requireSuccess, sendV0 } from './transactions.ts';
import type { TransactionResult } from './transactions.ts';

/** web3.js requires numeric AccountInfo.lamports. Convert only at this SDK read boundary, after a range check. */
function sdkAccount(account: SvmAccount | null): AccountInfo<Buffer> | null {
  if (!account) return null;
  if (account.lamports > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Account lamports exceed web3.js exact numeric range');
  return { ...account, data: Buffer.from(account.data), lamports: Number(account.lamports), rentEpoch: 0 };
}

/** Only the read methods used by Squads builders are implemented. Every read stays in the local SVM. */
export function shimConnection(svm: Svm): Pick<Connection, 'getAccountInfo' | 'getAccountInfoAndContext' | 'getAddressLookupTable'> {
  const context = () => ({ slot: Number(svm.getClock().slot) });
  return {
    getAccountInfo: async key => sdkAccount(svm.getAccount(key)),
    getAccountInfoAndContext: async key => ({ context: context(), value: sdkAccount(svm.getAccount(key)) }),
    getAddressLookupTable: async key => {
      const account = svm.getAccount(key);
      return { context: context(), value: account ? new AddressLookupTableAccount({ key, state: AddressLookupTableAccount.deserialize(account.data) }) : null };
    },
  };
}

export interface TestMultisig {
  member: Keypair;
  multisigPda: PublicKey;
  vaultPda: PublicKey;
  index: bigint;
  create: TransactionResult;
}
export interface MultisigOptions {
  member?: Keypair;
  createKey?: Keypair;
  timeLock?: number;
  threshold?: number;
  members?: multisig.types.Member[];
}

export function setupMultisig(svm: Svm, options: MultisigOptions = {}): TestMultisig {
  const member = options.member ?? Keypair.generate();
  const createKey = options.createKey ?? Keypair.generate();
  svm.airdrop(member.publicKey, 5_000_000_000n);
  const config = svm.getAccount(SQUADS.programConfig);
  if (!config) throw new Error('Squads ProgramConfig is missing from the snapshot');
  const treasury = new PublicKey(config.data.subarray(48, 80));
  if (!svm.getAccount(treasury)) svm.airdrop(treasury, 1_000_000_000n);
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  const instruction = multisig.instructions.multisigCreateV2({
    treasury, createKey: createKey.publicKey, creator: member.publicKey, multisigPda, configAuthority: null,
    threshold: options.threshold ?? 1, members: options.members ?? [{ key: member.publicKey, permissions: multisig.types.Permissions.all() }],
    timeLock: options.timeLock ?? 0, rentCollector: member.publicKey,
  });
  const create = requireSuccess(sendV0(svm, member, [member, createKey], [instruction], 'multisig_create_v2'));
  advance(svm);
  return { member, multisigPda, vaultPda, index: 0n, create };
}

export function nextTxPda(squad: TestMultisig) {
  const idx = squad.index + 1n;
  const [transactionPda] = multisig.getTransactionPda({ multisigPda: squad.multisigPda, index: idx });
  const [proposalPda] = multisig.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: idx });
  return { idx, transactionPda, proposalPda, ephemeral: (index: number) => multisig.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: index })[0] };
}

export interface VaultTransaction {
  idx: bigint;
  transactionPda: PublicKey;
  proposalPda: PublicKey;
  create: TransactionResult;
}
export interface VaultOptions {
  ephemeralSigners?: number;
  innerAlts?: AddressLookupTableAccount[];
  memo?: string;
}

export function createVaultTransaction(svm: Svm, squad: TestMultisig, inner: readonly TransactionInstruction[], options: VaultOptions = {}): VaultTransaction {
  const { idx, transactionPda, proposalPda } = nextTxPda(squad);
  const message = new TransactionMessage({ payerKey: squad.vaultPda, recentBlockhash: svm.latestBlockhash(), instructions: [...inner] });
  const instruction = multisig.instructions.vaultTransactionCreate({
    multisigPda: squad.multisigPda, transactionIndex: idx, creator: squad.member.publicKey, rentPayer: squad.member.publicKey,
    vaultIndex: 0, ephemeralSigners: options.ephemeralSigners ?? 0, transactionMessage: message,
    addressLookupTableAccounts: options.innerAlts ?? [], memo: options.memo,
  });
  const create = requireSuccess(sendV0(svm, squad.member, [squad.member], [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction], 'vault_transaction_create'));
  squad.index = idx;
  advance(svm);
  return { idx, transactionPda, proposalPda, create };
}

export function propose(svm: Svm, squad: TestMultisig, transactionIndex = squad.index): TransactionResult {
  const instruction = multisig.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex, creator: squad.member.publicKey, rentPayer: squad.member.publicKey });
  const result = sendV0(svm, squad.member, [squad.member], [instruction], 'proposal_create');
  advance(svm);
  return result;
}

export function approve(svm: Svm, squad: TestMultisig, transactionIndex = squad.index, member = squad.member): TransactionResult {
  const instruction = multisig.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex, member: member.publicKey });
  const result = sendV0(svm, member, [member], [instruction], 'proposal_approve');
  advance(svm);
  return result;
}

export interface ExecuteOptions {
  transactionIndex?: bigint;
  member?: Keypair;
  outerPre?: (svm: Svm) => readonly TransactionInstruction[];
  cuLimit?: number;
  lookupTables?: AddressLookupTableAccount[];
}

export async function execute(svm: Svm, squad: TestMultisig, options: ExecuteOptions = {}): Promise<TransactionResult> {
  const member = options.member ?? squad.member;
  const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({
    // The SDK accepts Connection but only calls the three local read methods above.
    connection: shimConnection(svm) as Connection, multisigPda: squad.multisigPda,
    transactionIndex: options.transactionIndex ?? squad.index, member: member.publicKey,
  });
  const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: options.cuLimit ?? 400_000 }), ...(options.outerPre?.(svm) ?? []), instruction];
  const result = sendV0(svm, member, [member], instructions, 'vault_transaction_execute', [...lookupTableAccounts, ...(options.lookupTables ?? [])]);
  advance(svm);
  return result;
}

/** Stops at the first failed lifecycle step. Use the separate helpers to inspect expected refusals. */
export async function runVaultTx(svm: Svm, squad: TestMultisig, inner: readonly TransactionInstruction[], options: VaultOptions & ExecuteOptions = {}) {
  const transaction = createVaultTransaction(svm, squad, inner, options);
  const proposal = requireSuccess(propose(svm, squad, transaction.idx));
  const approval = requireSuccess(approve(svm, squad, transaction.idx));
  const execution = requireSuccess(await execute(svm, squad, { ...options, transactionIndex: transaction.idx }));
  return { ...transaction, steps: { create: transaction.create, propose: proposal, approve: approval, execute: execution } };
}
