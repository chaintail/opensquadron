import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import anchor from '@coral-xyz/anchor';
import type { Idl } from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import type { Ix } from '@opensquadron/contracts';

export const PROGRAM = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
export const POOL = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_CUSTODY = 'G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa';
export const CUSTODIES = {
  SOL: '7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz',
  BTC: '5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm',
  ETH: 'AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn',
} as const;
export const INCREASE = 'createIncreasePositionMarketRequest';
export const DECREASE = 'createDecreasePositionMarketRequest';
export type InstructionName = typeof INCREASE | typeof DECREASE;
export type Symbol = keyof typeof CUSTODIES;
export const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export const encode = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const publishedIdlUrl = new URL('./fixtures/published-idl.json', import.meta.url);
export const publishedIdlBytes = readFileSync(publishedIdlUrl);
export const publishedIdl = JSON.parse(publishedIdlBytes.toString()) as {
  source: string; snapshot: { path: string; sha256: string; slot: number };
  address: string; owner: string; dataB64: string; accountSha256: string; idlSha256: string;
};
const account = Buffer.from(publishedIdl.dataB64, 'base64');
if (sha256(account) !== publishedIdl.accountSha256 || publishedIdl.owner !== PROGRAM) throw new Error('Published IDL account integrity mismatch');
const compressedLength = account.readUInt32LE(40);
if (44 + compressedLength > account.length) throw new Error('Truncated published IDL account');
const idlBytes = inflateSync(account.subarray(44, 44 + compressedLength));
if (sha256(idlBytes) !== publishedIdl.idlSha256) throw new Error('Published IDL payload integrity mismatch');

type LegacyAccount = { name: string; isMut: boolean; isSigner: boolean; isOptional?: boolean };
type LegacyInstruction = { name: string; accounts: LegacyAccount[]; args: unknown[] };
export const legacy = JSON.parse(idlBytes.toString()) as {
  name: string; version: string; instructions: LegacyInstruction[];
  types: { name: string; type: unknown }[];
};
const instructionNames: string[] = [INCREASE, DECREASE];
const typeNames = ['Side', 'CreateIncreasePositionMarketRequestParams', 'CreateDecreasePositionMarketRequestParams'];

// Anchor 0.32 requires the modern `defined: { name }` format. Field order,
// integer widths, option/enum tags and account order stay as published on chain.
function modern(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(modern);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, key === 'defined' && typeof item === 'string' ? { name: item } : modern(item)]));
  return value;
}
export const coderIdl = {
  address: PROGRAM,
  metadata: { name: legacy.name, version: legacy.version, spec: '0.1.0' },
  instructions: legacy.instructions.filter(ix => instructionNames.includes(ix.name)).map(ix => ({
    name: ix.name,
    discriminator: [...Buffer.from(sha256(`global:${ix.name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}`), 'hex').subarray(0, 8)],
    accounts: ix.accounts.map(a => ({ name: a.name, writable: a.isMut, signer: a.isSigner, optional: a.isOptional ?? false })),
    args: modern(ix.args),
  })),
  types: modern(legacy.types.filter(type => typeNames.includes(type.name))),
} as unknown as Idl;
export const coder = new anchor.BorshInstructionCoder(coderIdl);

export interface Parameters {
  sizeUsdDelta: string;
  collateralTokenDelta?: string;
  collateralUsdDelta?: string;
  side?: 'Short';
  priceSlippage: string;
  jupiterMinimumOut: string | null;
  entirePosition?: boolean | null;
  counter: string;
}

export function anchorParameters(params: Parameters): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).map(([name, value]) => [name,
    name === 'side' ? { Short: {} } : typeof value === 'string' ? new anchor.BN(value) : value]));
}

export function pda(seeds: Uint8Array[]): string {
  return PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM))[0].toBase58();
}
const bytes = (key: string): Buffer => new PublicKey(key).toBuffer();
export function positionAddress(owner: string, symbol: Symbol): string {
  return pda([Buffer.from('position'), bytes(owner), bytes(POOL), bytes(CUSTODIES[symbol]), bytes(USDC_CUSTODY), Uint8Array.of(2)]);
}
export function requestAddress(position: string, counter: string, increase: boolean): string {
  const littleEndian = new anchor.BN(counter).toArrayLike(Buffer, 'le', 8);
  return pda([Buffer.from('position_request'), bytes(position), littleEndian, Uint8Array.of(increase ? 1 : 2)]);
}
const ata = (owner: string): string => getAssociatedTokenAddressSync(new PublicKey(USDC), new PublicKey(owner), true).toBase58();

export function instruction(name: InstructionName, owner: string, symbol: Symbol, params: Parameters): Ix {
  const definition = legacy.instructions.find(ix => ix.name === name);
  if (!definition) throw new Error(`Published instruction missing: ${name}`);
  const position = positionAddress(owner, symbol);
  const request = requestAddress(position, params.counter, name === INCREASE);
  const addresses: Record<string, string> = {
    owner, fundingAccount: ata(owner), receivingAccount: ata(owner),
    perpetuals: pda([Buffer.from('perpetuals')]), pool: POOL, position,
    positionRequest: request, positionRequestAta: ata(request), custody: CUSTODIES[symbol],
    collateralCustody: USDC_CUSTODY, inputMint: USDC, desiredMint: USDC,
    // Anchor's absent optional-account sentinel occupies the referral slot.
    referral: PROGRAM,
    tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    associatedTokenProgram: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    systemProgram: '11111111111111111111111111111111',
    eventAuthority: pda([Buffer.from('__event_authority')]), program: PROGRAM,
  };
  return {
    programId: PROGRAM,
    keys: definition.accounts.map(account => {
      const pubkey = addresses[account.name];
      if (!pubkey) throw new Error(`Unresolved IDL account: ${account.name}`);
      return { pubkey, isSigner: account.isSigner, isWritable: account.isMut };
    }),
    dataB64: coder.encode(name, { params: anchorParameters(params) }).toString('base64'),
  };
}
