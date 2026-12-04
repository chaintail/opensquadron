import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Address, AssetRef, Ix } from '@opensquadron/contracts';

export interface KitOracleInstruction {
  readonly programAddress: Address;
  readonly accounts: readonly { readonly address: Address; readonly role: 0 | 1 | 2 | 3 }[];
  readonly dataHex: string;
  readonly dataB64: string;
}

export interface SdkOracleEntry {
  readonly name: string;
  readonly builder: string;
  readonly params: Record<string, unknown>;
  readonly kitInstruction: KitOracleInstruction;
}

export interface SdkOracleFile {
  readonly format: 'phoenix-sdk-oracle-v1';
  readonly sdk: {
    readonly package: string;
    readonly version: string;
    readonly integrity: string;
    readonly kitVersion: string;
    readonly kitIntegrity: string;
  };
  readonly mainnetProofCrossCheck: Record<string, string>;
  readonly pdas: {
    readonly logAuthority: Address;
    readonly globalConfig: Address;
    readonly globalVault: Address;
    readonly emberState: Address;
    readonly emberVault: Address;
    readonly traderPda: Address;
    readonly vaultUsdcAta: Address;
    readonly vaultPhxAta: Address;
    readonly splines: Record<'SOL' | 'BTC' | 'ETH', Address>;
    readonly extraArenas: { readonly gti1: Address; readonly atb1: Address };
  };
  readonly entries: readonly SdkOracleEntry[];
}

export const ETERNAL_PROGRAM: Address = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
export const EMBER_PROGRAM: Address = 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy';
export const EMBER_STATE: Address = '6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz';
export const USDC_MINT: Address = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const CANONICAL_MINT: Address = 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A';
export const USDC_ASSET: AssetRef = { mint: USDC_MINT, symbol: 'USDC', decimals: 6 };

const oracleUrl = new URL('./fixtures/sdk-oracle-0.12.1.json', import.meta.url);
export const oracleBytes = readFileSync(oracleUrl);
export const oracle: SdkOracleFile = JSON.parse(oracleBytes.toString('utf8')) as SdkOracleFile;

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function encode(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Converts a Kit instruction recorded from `@ellipsis-labs/rise@0.12.1` into the contract `Ix` shape. */
export function kitOracleToIx(kit: KitOracleInstruction): Ix {
  return {
    programId: kit.programAddress,
    keys: kit.accounts.map((a) => ({
      pubkey: a.address,
      isSigner: (a.role & 2) !== 0,
      isWritable: (a.role & 1) !== 0,
    })),
    dataB64: kit.dataB64,
  };
}

/** Pure decimal placement on unsigned raw integer strings (no floats, no rounding). */
export function formatUnsignedDecimal(raw: string, scale: number): string {
  const value = BigInt(raw);
  if (value < 0n) throw new RangeError('Expected nonnegative integer');
  if (scale <= 0) return (value * 10n ** BigInt(-scale)).toString();
  const digits = value.toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return `${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ''}`;
}
