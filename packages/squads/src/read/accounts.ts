import { PublicKey } from '@solana/web3.js';
import { accounts, generated } from '@sqds/multisig';
import type { AccountInfo, Address, ProgramAccountFilter, SpendingLimitView, SquadronSnapshot } from '@opensquadron/contracts';
import { SQUADS_PROGRAM_ID, multisigPda, spendingLimitPda, vaultPda } from './pdas.ts';

const codecs = {
  Multisig: [accounts.Multisig, generated.multisigDiscriminator],
  Proposal: [accounts.Proposal, generated.proposalDiscriminator],
  VaultTransaction: [accounts.VaultTransaction, generated.vaultTransactionDiscriminator],
  ConfigTransaction: [accounts.ConfigTransaction, generated.configTransactionDiscriminator],
  Batch: [accounts.Batch, generated.batchDiscriminator],
  SpendingLimit: [accounts.SpendingLimit, generated.spendingLimitDiscriminator],
  VaultBatchTransaction: [accounts.VaultBatchTransaction, generated.vaultBatchTransactionDiscriminator],
  TransactionBuffer: [accounts.TransactionBuffer, generated.transactionBufferDiscriminator],
  ProgramConfig: [accounts.ProgramConfig, generated.programConfigDiscriminator],
} as const;
export type SquadsAccountKind = keyof typeof codecs;
type Decoded<K extends SquadsAccountKind> = ReturnType<(typeof codecs)[K][0]['deserialize']>[0];

/** Validate the envelope before invoking the pinned SDK's Borsh decoder. Padding is legal. */
export function decodeSquadsAccount<K extends SquadsAccountKind>(info: AccountInfo, kind: K): Decoded<K> {
  if (info.owner !== SQUADS_PROGRAM_ID || info.executable) throw new Error(`Invalid Squads owner: ${info.address}`);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(info.dataB64)) {
    throw new Error(`Invalid base64: ${info.address}`);
  }
  const bytes = Buffer.from(info.dataB64, 'base64');
  const [codec, discriminator] = codecs[kind];
  if (!bytes.subarray(0, 8).equals(Buffer.from(discriminator))) throw new Error(`Invalid ${kind} discriminator: ${info.address}`);
  try {
    return codec.deserialize(bytes)[0] as Decoded<K>;
  } catch (cause) {
    throw new Error(`Invalid ${kind} data: ${info.address}`, { cause });
  }
}

export function accountFilters(kind: 'Multisig' | 'Proposal' | 'SpendingLimit', multisig?: Address): ProgramAccountFilter[] {
  // PublicKey implements base58 encoding without introducing another dependency.
  const padded = Buffer.alloc(32);
  padded.set(codecs[kind][1], 24);
  const discriminator = new PublicKey(padded).toBase58().replace(/^1{24}/, '');
  return [
    { memcmp: { offset: 0, bytesB58: discriminator } },
    ...(multisig ? [{ memcmp: { offset: 8, bytesB58: multisig } }] : []),
  ];
}

export function requireAddress(info: AccountInfo | null | undefined, address: Address, minSlot = 0): AccountInfo {
  if (!info) throw new Error(`Account missing: ${address}`);
  if (info.address !== address) throw new Error(`Account address mismatch: ${address}`);
  if (!Number.isSafeInteger(info.slot) || info.slot < minSlot) throw new Error(`Account slot precedes required context: ${address}`);
  return info;
}

export function decodeMultisig(info: AccountInfo): accounts.Multisig {
  const m = decodeSquadsAccount(info, 'Multisig');
  if (multisigPda(m.createKey.toBase58()) !== info.address) throw new Error(`Multisig PDA mismatch: ${info.address}`);
  const voters = m.members.filter(member => (member.permissions.mask & 2) !== 0).length;
  if (m.threshold < 1 || m.threshold > voters || BigInt(m.staleTransactionIndex.toString()) > BigInt(m.transactionIndex.toString())) {
    throw new Error(`Invalid multisig configuration: ${info.address}`);
  }
  if (m.members.some(member => member.permissions.mask > 7)) throw new Error(`Invalid member permissions: ${info.address}`);
  if (new Set(m.members.map(member => member.key.toBase58())).size !== m.members.length) throw new Error(`Duplicate multisig members: ${info.address}`);
  return m;
}

export function spendingLimitView(info: AccountInfo, multisig: Address): SpendingLimitView {
  const limit = decodeSquadsAccount(info, 'SpendingLimit');
  if (limit.multisig.toBase58() !== multisig || spendingLimitPda(multisig, limit.createKey.toBase58()) !== info.address) {
    throw new Error(`Spending limit PDA or multisig mismatch: ${info.address}`);
  }
  const period = (['oneTime', 'day', 'week', 'month'] as const)[limit.period];
  if (!period) throw new Error(`Invalid spending limit period: ${info.address}`);
  return {
    address: info.address, vaultIndex: limit.vaultIndex,
    mint: limit.mint.equals(PublicKey.default) ? 'SOL' : limit.mint.toBase58(),
    amount: limit.amount.toString(), remaining: limit.remainingAmount.toString(), period,
    members: limit.members.map(k => k.toBase58()), destinations: limit.destinations.map(k => k.toBase58()),
  };
}

export function squadronSnapshot(info: AccountInfo, limits: SpendingLimitView[], vaultIndexes: number[] = [], agentKeys: Address[] = []): SquadronSnapshot {
  const m = decodeMultisig(info);
  const agents = new Set(agentKeys);
  const indexes = [...new Set([0, ...vaultIndexes, ...limits.map(l => l.vaultIndex)])].sort((a, b) => a - b);
  return {
    multisig: info.address, createKey: m.createKey.toBase58(),
    configAuthority: m.configAuthority.equals(PublicKey.default) ? null : m.configAuthority.toBase58(),
    threshold: m.threshold, timeLockSec: m.timeLock,
    transactionIndex: m.transactionIndex.toString(), staleTransactionIndex: m.staleTransactionIndex.toString(),
    rentCollector: m.rentCollector?.toBase58() ?? null,
    members: m.members.map(member => ({
      key: member.key.toBase58(), initiate: (member.permissions.mask & 1) !== 0,
      vote: (member.permissions.mask & 2) !== 0, execute: (member.permissions.mask & 4) !== 0,
      kind: agents.has(member.key.toBase58()) ? 'agent' : 'human',
    })),
    vaults: indexes.map(index => ({ index, address: vaultPda(info.address, index) })),
    spendingLimits: limits, slot: info.slot,
  };
}
