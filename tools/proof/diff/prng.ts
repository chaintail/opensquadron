import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram } from '@solana/web3.js';

const MASK64 = (1n << 64n) - 1n;

/** Pure BigInt SplitMix64 PRNG: zero floating-point math, identical across runtimes. */
export class DeterministicRng {
  private state: bigint;

  constructor(seedLabel: string) {
    const digest = createHash('sha256').update(seedLabel).digest();
    this.state = digest.readBigUInt64LE(0);
  }

  nextU64(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }

  nextInt(bound: number): number {
    if (!Number.isSafeInteger(bound) || bound <= 0) throw new Error(`Invalid bound ${bound}`);
    return Number(this.nextU64() % BigInt(bound));
  }

  nextU32(): number {
    return Number(this.nextU64() & 0xffffffffn);
  }

  bool(): boolean {
    return (this.nextU64() & 1n) === 1n;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('Cannot pick from empty array');
    return items[this.nextInt(items.length)]!;
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.nextInt(256);
    return out;
  }
}

/** Deterministic public address from a SHA-256 label. Never generates or stores private keys. */
export function labeledPublicKey(label: string): PublicKey {
  return new PublicKey(createHash('sha256').update(`opensquadron:qa-02:${label}`).digest());
}

/** Deterministic off-curve PDA authority matching Squads vault addresses. */
export function offCurvePublicKey(label: string): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('qa02'), createHash('sha256').update(label).digest().subarray(0, 16)],
    SystemProgram.programId,
  );
  if (PublicKey.isOnCurve(pda.toBytes())) throw new Error(`Expected off-curve address for ${label}`);
  return pda;
}
