import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { ATA, TOKEN, USDC } from './addresses.ts';
import type { TestMultisig } from './squads.ts';
import type { Svm } from './svm.ts';
import { advance } from './svm.ts';
import { requireSuccess, sendV0 } from './transactions.ts';

/** Supports off-curve owners, including Squads vaults and Jupiter request PDAs. */
export function associatedTokenAddress(owner: PublicKey, mint = USDC): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBytes(), TOKEN.toBytes(), mint.toBytes()], ATA)[0];
}

/** Creates the ATA with the real ATA program, then injects a local-only balance. No tokens are minted on a cluster. */
export function fundVaultUsdc(svm: Svm, squad: TestMultisig, amount: bigint): PublicKey {
  if (amount < 0n || amount > 0xffff_ffff_ffff_ffffn) throw new RangeError('USDC balance must fit u64');
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const ata = associatedTokenAddress(squad.vaultPda);
  const instruction = new TransactionInstruction({ programId: ATA, data: Buffer.from([1]), keys: [
    { pubkey: squad.member.publicKey, isSigner: true, isWritable: true },
    { pubkey: ata, isSigner: false, isWritable: true },
    { pubkey: squad.vaultPda, isSigner: false, isWritable: false },
    { pubkey: USDC, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: TOKEN, isSigner: false, isWritable: false },
  ] });
  requireSuccess(sendV0(svm, squad.member, [squad.member], [instruction], 'create vault USDC ATA'));
  const account = svm.getAccount(ata);
  if (!account) throw new Error('ATA creation returned no account');
  account.data.writeBigUInt64LE(amount, 64);
  svm.setAccount(ata, account);
  advance(svm);
  return ata;
}

export function tokenAmount(svm: Svm, address: PublicKey): bigint | null {
  const account = svm.getAccount(address);
  if (!account) return null;
  if (!account.owner.equals(TOKEN) || account.data.length !== 165) throw new Error('Expected an SPL token account');
  return account.data.readBigUInt64LE(64);
}
