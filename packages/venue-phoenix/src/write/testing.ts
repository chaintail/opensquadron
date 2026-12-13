/**
 * Offline Phoenix chain fixtures for tests: synthetic Eternal, Ember and SPL accounts in their on-chain
 * layouts, the recorded mainnet PerpAssetMap, and a two-endpoint `Ctx` over them. Node only (reads the
 * recording from disk); exported as `@opensquadron/venue-phoenix/testing`, never from `src/index.ts`,
 * so no app bundle contains it.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address, BuildEnv, Ctx, Rpc, Sig } from '@opensquadron/contracts';
import { TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import { associatedTokenAddress } from '@opensquadron/solana';
import {
  PHOENIX_ASSET_IDS,
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_MARKETS,
  PHOENIX_PERP_ASSET_MAP,
  PHOENIX_USDC_MINT,
} from '../pins.ts';
import {
  ACCOUNT_DISCRIMINANTS,
  PHOENIX_ATB_HEADER,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_VAULT,
  PHOENIX_GLOBAL_VAULT,
  PHOENIX_GTI_HEADER,
  PHOENIX_MARKET_PINS,
  PHOENIX_WITHDRAW_QUEUE,
  phoenixTraderAddress,
} from './wire.ts';

export const VAULT: Address = '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J';
export const MULTISIG: Address = '3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi';
export const TX_PDA: Address = '5h6xBEauJ3PK6SWCZ1PGjBvj8vDdWG3KpwATGy1ARAXF';
export const TRADER_PDA: Address = 'BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts';
export const OTHER_DELEGATE: Address = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
export const EXEC_SIG: Sig = '5nM4PSeTX8ecjteiNuzi7Qv5pG7mjgzCCSUPgteKdaSjfjx4M7WGBZbbePcFScPesG7QhG3L5HGY2ygCf9pYLE57';

export const recordingDir = new URL('../read/fixtures/recording/', import.meta.url);
export const assetMapAccount = JSON.parse(
  gunzipSync(readFileSync(new URL('perp-asset-map.json.gz', recordingDir))).toString('utf8'),
) as AccountInfo;
export const recordingMeta = JSON.parse(readFileSync(new URL('meta.json', recordingDir), 'utf8')) as {
  observedAt: number;
  rpcSlot: number;
};

export const env: BuildEnv = {
  multisig: MULTISIG,
  vault: VAULT,
  vaultIndex: 0,
  transactionIndex: '6',
  transactionPda: TX_PDA,
  ephemeralSigners: [],
  timeLockSec: 0,
};

// ---- Synthetic chain account constructors matching on-chain Eternal/Ember/SPL layouts ----

export function makeGlobalConfigAccount(slot = recordingMeta.rpcSlot, exchangeStatus = 131): AccountInfo {
  const buf = Buffer.alloc(600);
  Buffer.from(ACCOUNT_DISCRIMINANTS.GLOBAL_CONFIGURATION).copy(buf, 0);
  new PublicKey(PHOENIX_GLOBAL_CONFIG).toBuffer().copy(buf, 8);
  new PublicKey(PHOENIX_CANONICAL_MINT).toBuffer().copy(buf, 296);
  new PublicKey(PHOENIX_GLOBAL_VAULT).toBuffer().copy(buf, 328);
  new PublicKey(PHOENIX_PERP_ASSET_MAP).toBuffer().copy(buf, 360);
  new PublicKey(PHOENIX_GTI_HEADER).toBuffer().copy(buf, 392);
  new PublicKey(PHOENIX_ATB_HEADER).toBuffer().copy(buf, 424);
  new PublicKey(PHOENIX_WITHDRAW_QUEUE).toBuffer().copy(buf, 472);
  buf[504] = exchangeStatus;
  buf[505] = 6;
  return {
    address: PHOENIX_GLOBAL_CONFIG,
    owner: PHOENIX_ETERNAL_PROGRAM_ID,
    lamports: '10000000',
    executable: false,
    dataB64: buf.toString('base64'),
    slot,
  };
}

/** Queue parameters from the immediate G-X1b path, with a local context slot. */
export function makeWithdrawQueueAccount(slot = recordingMeta.rpcSlot): AccountInfo {
  const buf = Buffer.alloc(120);
  Buffer.from(ACCOUNT_DISCRIMINANTS.WITHDRAW_QUEUE_HEADER).copy(buf);
  buf.writeBigUInt64LE(2_000_000_000_000n, 24);
  buf.writeBigUInt64LE(1_999_998_241_435n, 32);
  buf.writeBigUInt64LE(BigInt(slot), 48);
  buf.writeBigUInt64LE(500_000n, 64);
  buf.writeBigUInt64LE(500_000n, 72);
  return {
    address: PHOENIX_WITHDRAW_QUEUE, owner: PHOENIX_ETERNAL_PROGRAM_ID, lamports: '10000000',
    executable: false, dataB64: buf.toString('base64'), slot,
  };
}

export function makeArenaHeaderAccount(kind: 'gti' | 'atb', numArenas = 1, numActiveArenas = 1, slot = recordingMeta.rpcSlot): AccountInfo {
  const buf = Buffer.alloc(128);
  Buffer.from(kind === 'gti' ? ACCOUNT_DISCRIMINANTS.GLOBAL_TRADER_INDEX : ACCOUNT_DISCRIMINANTS.ACTIVE_TRADER_BUFFER).copy(buf, 0);
  buf.writeUInt16LE(numArenas, 52);
  buf.writeUInt16LE(numActiveArenas, 54);
  buf.writeUInt32LE(1024, 56);
  return {
    address: kind === 'gti' ? PHOENIX_GTI_HEADER : PHOENIX_ATB_HEADER,
    owner: PHOENIX_ETERNAL_PROGRAM_ID,
    lamports: '10000000',
    executable: false,
    dataB64: buf.toString('base64'),
    slot,
  };
}

export function makeOrderbookHeaderAccount(symbol: 'SOL' | 'BTC' | 'ETH', status = 1, takerFeeMicro = 350, slot = recordingMeta.rpcSlot): AccountInfo {
  const pin = PHOENIX_MARKET_PINS[symbol];
  const buf = Buffer.alloc(128);
  Buffer.from(ACCOUNT_DISCRIMINANTS.ORDERBOOK).copy(buf, 0);
  buf[8] = status;
  buf.writeInt8(pin.baseLotDecimals, 9);
  buf.writeUInt32LE(pin.assetId, 32);
  Buffer.from(symbol, 'utf8').copy(buf, 40);
  buf.writeBigUInt64LE(pin.tickSize, 56);
  buf.writeUInt32LE(takerFeeMicro, 96);
  buf.writeInt32LE(50, 100);
  return {
    address: pin.market,
    owner: PHOENIX_ETERNAL_PROGRAM_ID,
    lamports: '10000000',
    executable: false,
    dataB64: buf.toString('base64'),
    slot,
  };
}

export function makeSplTokenAccount(address: Address, mint: Address, owner: Address, amount: bigint, slot = recordingMeta.rpcSlot): AccountInfo {
  const buf = Buffer.alloc(165);
  new PublicKey(mint).toBuffer().copy(buf, 0);
  new PublicKey(owner).toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(amount, 64);
  buf[108] = 1; // Initialized
  return {
    address,
    owner: TOKEN_PROGRAM_ID,
    lamports: '2039280',
    executable: false,
    dataB64: buf.toString('base64'),
    slot,
  };
}

export function makeEmberStateAccount(slot = recordingMeta.rpcSlot): AccountInfo {
  return {
    address: PHOENIX_EMBER_STATE,
    owner: PHOENIX_EMBER_PROGRAM_ID,
    lamports: '2000000',
    executable: false,
    dataB64: Buffer.alloc(64).toString('base64'),
    slot,
  };
}

export function makeTraderAccount(params: {
  address?: Address;
  authority?: Address;
  collateralQuoteLots: bigint;
  flags?: number;
  positions?: {
    assetId: number;
    baseLotPosition: bigint;
    virtualQuoteLotPosition: bigint;
    cumulativeFundingSnapshot: bigint;
    accumulatedFunding?: bigint;
  }[];
  slot?: number;
}): AccountInfo {
  const address = params.address ?? TRADER_PDA;
  const authority = params.authority ?? VAULT;
  const entries = params.positions ?? [];
  const buf = Buffer.alloc(1520);
  Buffer.from(ACCOUNT_DISCRIMINANTS.TRADER).copy(buf, 0);
  new PublicKey(address).toBuffer().copy(buf, 24);
  new PublicKey(authority).toBuffer().copy(buf, 56);
  buf.writeBigInt64LE(params.collateralQuoteLots, 88);
  buf.writeUInt32LE(params.flags ?? 62, 96);
  buf.writeUInt32LE(32, 112);
  new PublicKey(authority).toBuffer().copy(buf, 120);
  buf.writeBigUInt64LE(BigInt(entries.length), 224);
  buf.writeBigUInt64LE(32n, 232);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const off = 240 + i * 40;
    buf.writeBigUInt64LE(BigInt(e.assetId), off);
    buf.writeBigInt64LE(e.baseLotPosition, off + 8);
    buf.writeBigInt64LE(e.virtualQuoteLotPosition, off + 16);
    buf.writeBigInt64LE(e.cumulativeFundingSnapshot, off + 24);
    buf[off + 32] = 1;
    let acc = e.accumulatedFunding ?? 0n;
    if (acc < 0n) acc += 1n << 56n;
    for (let b = 0; b < 7; b++) buf[off + 33 + b] = Number((acc >> (8n * BigInt(b))) & 0xffn);
  }
  return {
    address,
    owner: PHOENIX_ETERNAL_PROGRAM_ID,
    lamports: '8371840',
    executable: false,
    dataB64: buf.toString('base64'),
    slot: params.slot ?? recordingMeta.rpcSlot,
  };
}

export function makeChainCtx(options: {
  /** The vault whose USDC, Phoenix-token and trader accounts the chain holds (default: the R1 vault). */
  vault?: Address;
  trader?: AccountInfo | null;
  vaultUsdc?: bigint;
  vaultPhx?: bigint | null;
  verifiedMatch?: boolean;
  extraAccounts?: Record<Address, AccountInfo | null>;
  sigStatus?: { confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null; err: string | null } | null;
} = {}): Ctx {
  const vault = options.vault ?? VAULT;
  const traderPda = vault === VAULT ? TRADER_PDA : phoenixTraderAddress(vault, 0, 0);
  const map = new Map<Address, AccountInfo | null>([
    [PHOENIX_GLOBAL_CONFIG, makeGlobalConfigAccount()],
    [PHOENIX_WITHDRAW_QUEUE, makeWithdrawQueueAccount()],
    [PHOENIX_PERP_ASSET_MAP, assetMapAccount],
    [PHOENIX_EMBER_STATE, makeEmberStateAccount()],
    [PHOENIX_EMBER_VAULT, makeSplTokenAccount(PHOENIX_EMBER_VAULT, PHOENIX_USDC_MINT, PHOENIX_EMBER_STATE, 1_000_000_000n)],
    [PHOENIX_GTI_HEADER, makeArenaHeaderAccount('gti')],
    [PHOENIX_ATB_HEADER, makeArenaHeaderAccount('atb')],
    [PHOENIX_MARKETS.SOL, makeOrderbookHeaderAccount('SOL')],
    [PHOENIX_MARKETS.BTC, makeOrderbookHeaderAccount('BTC')],
    [PHOENIX_MARKETS.ETH, makeOrderbookHeaderAccount('ETH')],
    [
      associatedTokenAddress(vault, PHOENIX_USDC_MINT),
      makeSplTokenAccount(associatedTokenAddress(vault, PHOENIX_USDC_MINT), PHOENIX_USDC_MINT, vault, options.vaultUsdc ?? 50_000_000n),
    ],
    [
      associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT),
      options.vaultPhx === null
        ? null
        : makeSplTokenAccount(associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT), PHOENIX_CANONICAL_MINT, vault, options.vaultPhx ?? 0n),
    ],
    [
      traderPda,
      options.trader === undefined
        ? makeTraderAccount({
            address: traderPda,
            authority: vault,
            collateralQuoteLots: 5_000_000n,
            positions: [{
              assetId: PHOENIX_ASSET_IDS.SOL,
              baseLotPosition: -1n,
              virtualQuoteLotPosition: 616_600n,
              cumulativeFundingSnapshot: 51_646n,
            }],
          })
        : options.trader,
    ],
  ]);
  for (const [k, v] of Object.entries(options.extraAccounts ?? {})) map.set(k, v);

  const lookup = (a: Address): AccountInfo | null => map.get(a) ?? null;
  const rpc: Rpc = {
    endpoint: 'offline-chain-recording',
    getAccount: async (a) => lookup(a),
    getAccounts: async (list) => list.map(lookup),
    readVerified: async (list) => {
      const accounts = list.map(lookup);
      return {
        accounts,
        read: {
          match: options.verifiedMatch ?? true,
          endpoints: ['https://rpc-a.invalid', 'https://rpc-b.invalid'],
          accounts: accounts.map((a, idx) => ({
            address: list[idx]!,
            slot: a?.slot ?? recordingMeta.rpcSlot,
            dataHash: createHash('sha256').update(Uint8Array.of(a ? 1 : 0)).update(Buffer.from(a?.dataB64 ?? '', 'base64')).digest('hex'),
          })),
        },
      };
    },
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 300_000_000, slot: recordingMeta.rpcSlot }),
    simulate: async () => ({ err: null, logs: [], slot: recordingMeta.rpcSlot }),
    send: async () => { throw new Error('Network sends are forbidden in unit tests'); },
    getSignatureStatuses: async (sigs) => sigs.map((signature) => (
      options.sigStatus === null
        ? null
        : {
            signature,
            slot: recordingMeta.rpcSlot,
            confirmationStatus: options.sigStatus?.confirmationStatus ?? 'finalized',
            err: options.sigStatus?.err ?? null,
          }
    )),
  };
  return { rpc, now: recordingMeta.observedAt };
}
