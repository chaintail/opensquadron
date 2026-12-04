// Instruction encoding adapted from perps-sim/src/jupiter.mjs; ISC notice in ../NOTICE.
// These requests exercise the recorded binary, independently of the production venue adapter.
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { ATA, JUP, TOKEN, USDC, associatedTokenAddress } from '../src/index.ts';

const u64 = (value: bigint): Buffer => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const discriminator = (name: string): Buffer => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);

export function jupiterRequest(owner: PublicKey, fundingAccount: PublicKey, counter: bigint, change: 'increase' | 'decrease' = 'increase') {
  const position = PublicKey.findProgramAddressSync([
    Buffer.from('position'), owner.toBytes(), JUP.pool.toBytes(), JUP.custodySol.toBytes(), JUP.custodyUsdc.toBytes(), Buffer.from([2]),
  ], JUP.program)[0];
  const request = PublicKey.findProgramAddressSync([
    Buffer.from('position_request'), position.toBytes(), u64(counter), Buffer.from([change === 'increase' ? 1 : 2]),
  ], JUP.program)[0];
  const escrow = associatedTokenAddress(request);
  const data = change === 'increase'
    ? Buffer.concat([discriminator('create_increase_position_market_request'), u64(11_000_000n), u64(10_000_000n), Buffer.from([2]), u64(126_100_000n), Buffer.from([0]), u64(counter)])
    : Buffer.concat([discriminator('create_decrease_position_market_request'), u64(0n), u64(0n), u64(133_900_000n), Buffer.from([0, 1, 1]), u64(counter)]);
  const writable = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
  const readonly = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  const instruction = new TransactionInstruction({ programId: JUP.program, data, keys: [
    writable(owner, true), writable(fundingAccount), readonly(JUP.perpetuals), readonly(JUP.pool),
    change === 'increase' ? writable(position) : readonly(position), writable(request), writable(escrow),
    readonly(JUP.custodySol), readonly(JUP.custodyUsdc), readonly(USDC), readonly(JUP.program), readonly(TOKEN),
    readonly(ATA), readonly(SystemProgram.programId), readonly(JUP.eventAuthority), readonly(JUP.program),
  ] });
  return { instruction, position, request, escrow };
}
