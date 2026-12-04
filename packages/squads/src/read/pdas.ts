import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { Address, U64 } from '@opensquadron/contracts';

export const SQUADS_PROGRAM_ID = squads.PROGRAM_ADDRESS;

export function u64(value: U64): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Invalid u64: ${value}`);
  const n = BigInt(value);
  if (n > 0xffff_ffff_ffff_ffffn) throw new Error(`u64 overflow: ${value}`);
  return n;
}

function integer(value: number, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) throw new Error(`Invalid index: ${value}`);
  return value;
}

const key = (address: Address) => new PublicKey(address);
const program = (address: Address) => ({ programId: key(address) });

export function programConfigPda(programId = SQUADS_PROGRAM_ID): Address {
  return squads.getProgramConfigPda(program(programId))[0].toBase58();
}
export function multisigPda(createKey: Address, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getMultisigPda({ createKey: key(createKey), ...program(programId) })[0].toBase58();
}
export function vaultPda(multisig: Address, index: number, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getVaultPda({ multisigPda: key(multisig), index: integer(index, 255), ...program(programId) })[0].toBase58();
}
export function transactionPda(multisig: Address, index: U64, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getTransactionPda({ multisigPda: key(multisig), index: u64(index), ...program(programId) })[0].toBase58();
}
export function proposalPda(multisig: Address, index: U64, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getProposalPda({ multisigPda: key(multisig), transactionIndex: u64(index), ...program(programId) })[0].toBase58();
}
export function spendingLimitPda(multisig: Address, createKey: Address, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getSpendingLimitPda({ multisigPda: key(multisig), createKey: key(createKey), ...program(programId) })[0].toBase58();
}
export function ephemeralSignerPda(transaction: Address, index: number, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getEphemeralSignerPda({ transactionPda: key(transaction), ephemeralSignerIndex: integer(index, 255), ...program(programId) })[0].toBase58();
}
export function batchTransactionPda(multisig: Address, batchIndex: U64, index: number, programId = SQUADS_PROGRAM_ID): Address {
  return squads.getBatchTransactionPda({ multisigPda: key(multisig), batchIndex: u64(batchIndex), transactionIndex: integer(index, 0xffff_ffff), ...program(programId) })[0].toBase58();
}
export function transactionBufferPda(multisig: Address, creator: Address, index: number, programId = SQUADS_PROGRAM_ID): Address {
  return PublicKey.findProgramAddressSync([
    Buffer.from('multisig'), key(multisig).toBuffer(), Buffer.from('transaction_buffer'),
    key(creator).toBuffer(), Buffer.from([integer(index, 255)]),
  ], key(programId))[0].toBase58();
}
