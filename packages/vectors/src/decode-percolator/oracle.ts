import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import type { Ix } from '@opensquadron/contracts';
import * as cli from './vendor/instructions.ts';

export const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export const encode = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
export const PROGRAM = 'EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB';
export const DEX = '6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn';
export const ASSET = { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', decimals: 6 };
export const BTC = '4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp';
export const ETH = '74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16';
export const MATCHER = 'D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7';
export const CTX = 'WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD';
export const LP = 'FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ';
export const FEED = 'GJ2bfPSgXcEBWMfuFXicboWqWf75Xy4dESX36ojBciNV';
const key = (s: string): PublicKey => new PublicKey(s);
// Public addresses only. No keypair, RPC connection or signer is constructed.
export const address = (label: string): string => new PublicKey(createHash('sha256').update(`F-12:${label}`).digest()).toBase58();
export const OWNER = PublicKey.findProgramAddressSync([Buffer.from('F-12:owner')], key(PROGRAM))[0].toBase58();
export const PORTFOLIO = address('portfolio');
export const COUNTERPARTY = address('counterparty');
export const OTHER_OWNER = address('other-owner');
export const ata = (owner: string): string => getAssociatedTokenAddressSync(key(ASSET.mint), key(owner), true).toBase58();
export const VAULT = cli.deriveDexVault(key(PROGRAM), key(DEX))[0].toBase58();

export type Leg = { market: string; mode: number; takerIsLong: boolean; maxQty: string; limitPrice?: string };
export type Parameters =
  | { op: 5; dex: string; portfolio: string; owner: string }
  | { op: 6 | 7; dex: string; portfolio: string; authority: string; tokenAccount: string; mint: string; vault: string; amount: string }
  | { op: 10; dex: string; market: string; portfolio: string; flag: 0 | 1 | 2; owner?: string }
  | { op: 11; dex: string; market: string; longPortfolio: string; longOwner: string; shortPortfolio: string; shortOwner: string; mode: 0 | 1; qty: string; execPrice?: string }
  | { op: 19; account: string; authority: string; destination: string }
  | { op: 23; dex: string; takerPortfolio: string; taker: string; lpPortfolio: string; matcherProgram: string; matcherCtx: string; legs: Leg[]; extraAccounts?: string[] };

export function instruction(p: Parameters): { builder: string; ix: Ix } {
  const program = key(PROGRAM);
  let built;
  let builder: string;
  switch (p.op) {
    case 5:
      builder = 'initPortfolio';
      built = cli.initPortfolio(program, { dex: key(p.dex), portfolio: key(p.portfolio), owner: key(p.owner) });
      break;
    case 6: case 7: {
      const v = { dex: key(p.dex), mint: key(p.mint), vault: key(p.vault) };
      const common = { portfolio: key(p.portfolio), amount: BigInt(p.amount) };
      builder = p.op === 6 ? 'depositCollateral' : 'withdrawCollateral';
      built = p.op === 6
        ? cli.depositCollateral(program, v, { ...common, depositor: key(p.authority), sourceToken: key(p.tokenAccount) })
        : cli.withdrawCollateral(program, v, { ...common, owner: key(p.authority), destToken: key(p.tokenAccount) });
      break;
    }
    case 10: {
      const a = { dex: key(p.dex), market: key(p.market), portfolio: key(p.portfolio) };
      builder = p.flag === 2 ? 'refreshLegProbe' : 'refreshLeg';
      built = p.flag === 2 ? cli.refreshLegProbe(program, a)
        : cli.refreshLeg(program, { ...a, forceHaircut: p.flag === 1, ...(p.owner ? { owner: key(p.owner) } : {}) });
      break;
    }
    case 11:
      builder = p.mode === 0 ? 'tradeOpen' : 'tradeClose';
      built = (p.mode === 0 ? cli.tradeOpen : cli.tradeClose)(program, {
        dex: key(p.dex), market: key(p.market), longPortfolio: key(p.longPortfolio), longOwner: key(p.longOwner),
        shortPortfolio: key(p.shortPortfolio), shortOwner: key(p.shortOwner), qty: BigInt(p.qty),
        ...(p.execPrice === undefined ? {} : { execPrice: BigInt(p.execPrice) }),
      });
      break;
    case 19:
      builder = 'closeAccount';
      built = cli.closeAccount(program, { account: key(p.account), authority: key(p.authority), destination: key(p.destination) });
      break;
    case 23:
      builder = 'tradeWithMatcher';
      built = cli.tradeWithMatcher(program, {
        dex: key(p.dex), takerPortfolio: key(p.takerPortfolio), taker: key(p.taker), lpPortfolio: key(p.lpPortfolio),
        matcherProgram: key(p.matcherProgram), matcherCtx: key(p.matcherCtx),
        legs: p.legs.map(({ limitPrice, ...l }) => ({ ...l, market: key(l.market), maxQty: BigInt(l.maxQty),
          ...(limitPrice === undefined ? {} : { limitPrice: BigInt(limitPrice) }) })),
        ...(p.extraAccounts ? { extraAccounts: p.extraAccounts.map(key) } : {}),
      });
      break;
  }
  return { builder, ix: { programId: built.programId.toBase58(),
    keys: built.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })), dataB64: built.data.toString('base64') } };
}

export function provenance(): unknown {
  const directory = new URL('./vendor/', import.meta.url);
  const record = JSON.parse(readFileSync(new URL('upstream.json', directory), 'utf8')) as {
    vendored: Record<string, string>;
  };
  for (const [name, expected] of Object.entries(record.vendored)) {
    if (sha256(readFileSync(new URL(name, directory))) !== expected) throw new Error(`Vendored oracle hash mismatch: ${name}`);
  }
  return record;
}
