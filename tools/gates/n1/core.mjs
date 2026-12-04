import { createHash } from 'node:crypto';
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import * as squads from '@sqds/multisig';

export const RIG = new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY');
export const R2_MULTISIG = new PublicKey('GMfYSHQnoznibMDudHHGCu15adbJUYKor2ehjqhfZmcc');
export const R2_VAULT = new PublicKey('5RFD3sJ1DoYapZEq51p37U58ypRT5H9PZtmUaLq88mPm');
export const R2_TEST_AGENT = new PublicKey('33p7BX4Z4egCjQX3PLK6mgxbjP6wtPVkpTuNoK3ybvHS');
export const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const SYSTEM_PROGRAM_ID = SystemProgram.programId;
export const SQUADS_PROGRAM_ID = squads.PROGRAM_ID;

export const NONCE_SEED = 'opensquadron-g-n1-nonce-v1';
export const NONCE_ACCOUNT_SPACE = 80;
export const ENDPOINTS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
];

export const SOL_CAP_LAMPORTS = 15_000_000n;
export const USDC_CAP_RAW = 0n;
export const MAX_PRIORITY_FEE_LAMPORTS = 20_000n;
export const DEFAULT_CU_LIMIT = 150_000;
export const DEFAULT_CU_PRICE_MICRO_LAMPORTS = 10_000;

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const stringify = (value) =>
  `${JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2)}\n`;

export function nativeInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(`Unsafe native integer: ${String(value)}`);
}

export function safeNumber(value) {
  const big = nativeInteger(value);
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Integer out of safe JS range: ${String(big)}`);
  }
  return Number(big);
}

export function computeMaxPriorityFeeLamports(units, microLamports) {
  const u = nativeInteger(units);
  const p = nativeInteger(microLamports);
  if (u < 0n || p < 0n) throw new Error('Negative compute budget parameter');
  // Ceil division: ceil(units * microLamports / 1_000_000)
  return (u * p + 999_999n) / 1_000_000n;
}

export function checkCap(spent, next) {
  const nextSol = nativeInteger(next.sol);
  const nextUsdc = nativeInteger(next.usdc);
  if (nextSol < 0n || nextUsdc < 0n) throw new Error('Negative next-send bound');
  const totalSol = nativeInteger(spent.sol) + nextSol;
  const totalUsdc = nativeInteger(spent.usdc) + nextUsdc;
  if (totalSol > SOL_CAP_LAMPORTS || totalUsdc > USDC_CAP_RAW) {
    throw new Error(
      `SPENDING_CAP: projected sol=${totalSol} (cap ${SOL_CAP_LAMPORTS}), usdc=${totalUsdc} (cap ${USDC_CAP_RAW})`,
    );
  }
}

export function assertSame(a, b, label = '') {
  if (stringify(a) !== stringify(b)) {
    throw new Error(`ENDPOINT_MISMATCH: Stop${label ? ` (${label})` : ''}`);
  }
}

export const usdcAta = (owner) => getAssociatedTokenAddressSync(USDC_MINT, owner, true);

export async function deriveNonceAddress(base = RIG, seed = NONCE_SEED) {
  return PublicKey.createWithSeed(base, seed, SYSTEM_PROGRAM_ID);
}

export function buildCreateNonceInstructions({ payer, noncePubkey, seed = NONCE_SEED, lamports }) {
  return [
    SystemProgram.createAccountWithSeed({
      fromPubkey: payer,
      newAccountPubkey: noncePubkey,
      basePubkey: payer,
      seed,
      lamports: safeNumber(lamports),
      space: NONCE_ACCOUNT_SPACE,
      programId: SYSTEM_PROGRAM_ID,
    }),
    SystemProgram.nonceInitialize({
      noncePubkey,
      authorizedPubkey: payer,
    }),
  ];
}

export function buildInnerMemoInstruction(vault, memoText = 'OpenSquadron G-N1 durable-nonce check') {
  return new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [{ pubkey: vault, isSigner: true, isWritable: false }],
    data: Buffer.from(memoText, 'utf8'),
  });
}

export function buildCreateProposalInstructions({
  multisig,
  vault,
  creator,
  transactionIndex,
  memoText = 'OpenSquadron G-N1 durable-nonce check',
}) {
  const innerMessage = new TransactionMessage({
    payerKey: vault,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [buildInnerMemoInstruction(vault, memoText)],
  });
  return [
    squads.instructions.vaultTransactionCreate({
      multisigPda: multisig,
      transactionIndex,
      creator,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: innerMessage,
      memo: 'G-N1 durable-nonce test proposal',
    }),
    squads.instructions.proposalCreate({
      multisigPda: multisig,
      transactionIndex,
      creator,
    }),
  ];
}

export function buildApproveWithNonceInstructions({
  multisig,
  transactionIndex,
  member,
  noncePubkey,
  memo = 'G-N1 durable-nonce approval',
}) {
  // AdvanceNonceAccount MUST be instruction index 0 for a Solana durable-nonce transaction.
  return [
    SystemProgram.nonceAdvance({
      noncePubkey,
      authorizedPubkey: member,
    }),
    squads.instructions.proposalApprove({
      multisigPda: multisig,
      transactionIndex,
      member,
      memo,
    }),
  ];
}

export function buildCancelProposalInstructions({
  multisig,
  transactionIndex,
  member,
  memo = 'G-N1 cleanup cancel',
}) {
  return [
    squads.instructions.proposalCancelV2({
      multisigPda: multisig,
      transactionIndex,
      member,
      memo,
    }),
  ];
}

export function buildCloseNonceInstructions({ noncePubkey, authority, recipient, lamports }) {
  return [
    SystemProgram.nonceWithdraw({
      noncePubkey,
      authorizedPubkey: authority,
      toPubkey: recipient,
      lamports: safeNumber(lamports),
    }),
  ];
}

export function compileV0Transaction({
  payerKey,
  recentBlockhash,
  instructions,
  computeUnitLimit = DEFAULT_CU_LIMIT,
  computeUnitPrice = DEFAULT_CU_PRICE_MICRO_LAMPORTS,
  nonceFirst = false,
}) {
  const priorityFeeLamports = computeMaxPriorityFeeLamports(computeUnitLimit, computeUnitPrice);
  if (priorityFeeLamports > MAX_PRIORITY_FEE_LAMPORTS) {
    throw new Error(
      `PRIORITY_FEE_CAP: ${priorityFeeLamports} lamports exceeds max ${MAX_PRIORITY_FEE_LAMPORTS}`,
    );
  }
  const budget = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: computeUnitPrice }),
  ];
  const ordered = nonceFirst ? [...instructions, ...budget] : [...budget, ...instructions];
  const message = new TransactionMessage({
    payerKey,
    recentBlockhash,
    instructions: ordered,
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  return { tx, message, priorityFeeLamports };
}

export function transactionKeys(tx) {
  const message = tx.transaction.message;
  const staticKeys = message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  return [
    ...staticKeys,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
}

export function attributedDebits(tx, rigAddress = RIG.toBase58(), usdcMint = USDC_MINT.toBase58()) {
  const keys = transactionKeys(tx);
  const rigIndex = keys.indexOf(rigAddress);
  if (rigIndex < 0) throw new Error(`Rig address missing from transaction keys: ${rigAddress}`);
  const lamports =
    nativeInteger(tx.meta.preBalances[rigIndex]) - nativeInteger(tx.meta.postBalances[rigIndex]);
  const sumUsdc = (rows) =>
    (rows ?? [])
      .filter((r) => r.owner === rigAddress && r.mint === usdcMint)
      .reduce((acc, r) => acc + nativeInteger(r.uiTokenAmount.amount), 0n);
  const usdcRaw = sumUsdc(tx.meta.preTokenBalances) - sumUsdc(tx.meta.postTokenBalances);
  return { lamports: String(lamports), usdcRaw: String(usdcRaw) };
}

export function annotateSignature(signature, programId, signer = RIG.toBase58(), expectedError = null) {
  return { signature, programId, signer, expectedError };
}
