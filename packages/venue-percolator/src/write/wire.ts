// Round-4 ABI, checked against percolator-cli's Apache-2.0 instruction layouts.
// See NOTICE. No network services or signer keys live in this module.
import { PublicKey } from '@solana/web3.js';
import type { Ix } from '@opensquadron/contracts';
import { fromRaw, normalize, toRaw } from '@opensquadron/risk';

export const CORE = 'EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB';
export const MATCHER = 'D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7';
export const ADAPTER = 'BTJX41YamU8Y74FCcUGMGbjxwamrc2artBUvViF9Tyoz';
export const DEX = '6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn';
export const LP = 'FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ';
export const AMM_CTX = 'WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SYSTEM = '11111111111111111111111111111111';
export const SQUADS = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
export const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const PYTH = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';
export const MARKETS = {
  BTC: { address: '4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp', feed: 'GJ2bfPSgXcEBWMfuFXicboWqWf75Xy4dESX36ojBciNV' },
  ETH: { address: '74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16', feed: '6YhCw6hZwkQQ22MtYeXn7zLwGRKqM1AUCTLkSiMpuuA9' },
} as const;
export const PROGRAM_SLOTS: Readonly<Record<string, bigint>> = { [CORE]: 476408265n, [MATCHER]: 476695324n, [ADAPTER]: 476408292n };
export const DEX_VAULT = PublicKey.findProgramAddressSync([Buffer.from('dvlt'), new PublicKey(DEX).toBuffer()], new PublicKey(CORE))[0].toBase58();
export const ASSET = { mint: USDC, symbol: 'USDC', decimals: 6 } as const;
export const key = (pubkey: string, isSigner = false, isWritable = false): Ix['keys'][number] => ({ pubkey, isSigner, isWritable });
export const w = (pubkey: string, isSigner = false) => key(pubkey, isSigner, true);
export const ix = (keys: Ix['keys'], data: Buffer, programId = CORE): Ix => ({ programId, keys, dataB64: data.toString('base64') });
export function u64(value: bigint): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64LE(value); return b; }
export function atoms(value: string): bigint {
  const raw = toRaw(value, 6, 'towardZero');
  if (fromRaw(raw, 6) !== normalize(value)) throw new RangeError('Amount exceeds six decimal places');
  return BigInt(raw);
}
export const decimal = (raw: bigint) => fromRaw(raw.toString(), 6);
export const addressAt = (b: Buffer, offset: number) => new PublicKey(b.subarray(offset, offset + 32)).toBase58();
export function tokenAccount(owner: string): string {
  return PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(TOKEN).toBuffer(), new PublicKey(USDC).toBuffer()], new PublicKey(ATA))[0].toBase58();
}
export const marketFor = (symbol: string) => {
  if (symbol !== 'BTC' && symbol !== 'ETH') throw new Error('Unsupported Percolator market');
  return MARKETS[symbol];
};
export const symbolFor = (address: string) => Object.entries(MARKETS).find(([, m]) => m.address === address)?.[0];
export const refresh = (market: string, portfolio: string) => ix([w(DEX), w(market), w(portfolio)], Buffer.from([10, 0]));
export const init = (portfolio: string, owner: string) => ix([w(DEX), w(portfolio), key(owner, true)], Buffer.from([5]));
export const collateral = (portfolio: string, owner: string, amount: bigint, deposit: boolean) => ix([
  w(DEX), w(portfolio), key(owner, true), w(tokenAccount(owner)), key(USDC), w(DEX_VAULT), key(TOKEN),
], Buffer.concat([Buffer.from([deposit ? 6 : 7]), u64(amount)]));
export const closeAccount = (portfolio: string, owner: string) => ix([w(portfolio), key(owner, true), w(owner)], Buffer.from([19]));
export function createAccount(portfolio: string, owner: string, rent: bigint): Ix {
  const tag = Buffer.alloc(4);
  return ix([w(owner, true), w(portfolio, true)], Buffer.concat([tag, u64(rent), u64(976n), new PublicKey(CORE).toBuffer()]), SYSTEM);
}
export function matcherTrade(portfolio: string, owner: string, symbol: string, buy: boolean, quantity: bigint, price: bigint): Ix {
  const m = marketFor(symbol);
  const other = Object.values(MARKETS).find(v => v.address !== m.address)!;
  return ix([w(DEX), w(portfolio), key(owner, true), w(LP), key(MATCHER), w(AMM_CTX), w(m.address), key(m.feed), key(other.address)],
    Buffer.concat([Buffer.from([23, 1, 4, buy ? 1 : 0]), u64(quantity), u64(price)]));
}
export function bilateralTrade(portfolio: string, owner: string, counterparty: string, counterpartyOwner: string, symbol: string, buy: boolean, mode: 0 | 1, quantity: bigint, price: bigint): Ix {
  return ix([w(DEX), w(marketFor(symbol).address), w(buy ? portfolio : counterparty), key(buy ? owner : counterpartyOwner, true),
    w(buy ? counterparty : portfolio), key(buy ? counterpartyOwner : owner, true)],
  Buffer.concat([Buffer.from([11, mode]), u64(quantity), u64(price)]));
}
