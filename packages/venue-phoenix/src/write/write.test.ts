import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { PublicKey, TransactionInstruction, TransactionMessage } from '@solana/web3.js';
import type { AccountInfo, Address, BuildEnv, Ctx, DecodedAction, Ix, RiskFlag, Rpc, Sig, SimReason } from '@opensquadron/contracts';
import {
  DecodedActionSchema,
  InnerPlanSchema,
  OuterPreludeSchema,
  PerpMarketSchema,
  PerpPositionSchema,
  PerpQuoteSchema,
  SIM_REASONS,
  SettlementSchema,
  TOKEN_PROGRAM_ID,
  VenueCapabilitiesSchema,
  VenueStatusSchema,
} from '@opensquadron/contracts';
import { SolanaRpc, associatedTokenAddress } from '@opensquadron/solana';
import phoenixIxVectors from '@opensquadron/vectors/out/decode-phoenix/ix.json' with { type: 'json' };
import phoenixSeqVectors from '@opensquadron/vectors/out/decode-phoenix/withdraw-approval.json' with { type: 'json' };
import phoenixVen07Vectors from '@opensquadron/vectors/out/decode-phoenix/ven07.json' with { type: 'json' };
import {
  PHOENIX_ASSET_IDS,
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_MARKETS,
  PHOENIX_PERP_ASSET_MAP,
  PHOENIX_USDC_MINT,
} from '../pins.ts';
import {
  ACCOUNT_DISCRIMINANTS,
  KIT_ACCOUNT_ROLE,
  PHOENIX_ATB_HEADER,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_VAULT,
  PHOENIX_GLOBAL_VAULT,
  PHOENIX_GTI_HEADER,
  PHOENIX_MARKET_PINS,
  PHOENIX_ORDER_FLAGS,
  PHOENIX_ORDER_SIDE,
  PHOENIX_SELF_TRADE,
  PHOENIX_WITHDRAW_QUEUE,
  PhoenixWriteError,
  SYSTEM_PROGRAM_ID,
  buildClose,
  buildCollateral,
  buildCreateAssociatedTokenAccountKitIx,
  buildDeposit,
  buildDepositFundsKitIx,
  buildEmberDepositKitIx,
  buildEmberWithdrawKitIx,
  buildExit,
  buildMarketOrder,
  buildOpen,
  buildOuterPrelude,
  buildPlaceMarketOrderKitIx,
  buildRegisterTraderKitIx,
  buildSplTokenApproveKitIx,
  buildWithdraw,
  buildWithdrawFundsKitIx,
  createPhoenixVenue,
  decode,
  decodeArenaHeader,
  decodeGlobalConfiguration,
  decodeOrderbookHeader,
  decodePerpAssetMapFull,
  decodePhoenixInstruction,
  decodePhoenixInstructions,
  decodeTrader,
  explainError,
  flagsToKitRole,
  ixToKitInstruction,
  ixToWeb3Instruction,
  kitRoleToFlags,
  kitToIx,
  kitToWeb3Instruction,
  phoenixArenaAddress,
  phoenixEmberStateAddress,
  phoenixEmberVaultAddress,
  phoenixGlobalConfigAddress,
  phoenixGlobalVaultAddress,
  phoenixLogAuthorityAddress,
  phoenixSplineCollectionAddress,
  phoenixTraderAddress,
  positions,
  web3ToIx,
} from './index.ts';
import type { KitInstruction } from './index.ts';

const VAULT: Address = '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J';
const MULTISIG: Address = '3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi';
const TX_PDA: Address = '5h6xBEauJ3PK6SWCZ1PGjBvj8vDdWG3KpwATGy1ARAXF';
const TRADER_PDA: Address = 'BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts';
const OTHER_DELEGATE: Address = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const EXEC_SIG: Sig = '5nM4PSeTX8ecjteiNuzi7Qv5pG7mjgzCCSUPgteKdaSjfjx4M7WGBZbbePcFScPesG7QhG3L5HGY2ygCf9pYLE57';

const recordingDir = new URL('../read/fixtures/recording/', import.meta.url);
const assetMapAccount = JSON.parse(
  gunzipSync(readFileSync(new URL('perp-asset-map.json.gz', recordingDir))).toString('utf8'),
) as AccountInfo;
const recordingMeta = JSON.parse(readFileSync(new URL('meta.json', recordingDir), 'utf8')) as {
  observedAt: number;
  rpcSlot: number;
};

const env: BuildEnv = {
  multisig: MULTISIG,
  vault: VAULT,
  vaultIndex: 0,
  transactionIndex: '6',
  transactionPda: TX_PDA,
  ephemeralSigners: [],
  timeLockSec: 0,
};

// ---- Synthetic chain account constructors matching on-chain Eternal/Ember/SPL layouts ----

function makeGlobalConfigAccount(slot = recordingMeta.rpcSlot, exchangeStatus = 131): AccountInfo {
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

function makeArenaHeaderAccount(kind: 'gti' | 'atb', numArenas = 1, numActiveArenas = 1, slot = recordingMeta.rpcSlot): AccountInfo {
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

function makeOrderbookHeaderAccount(symbol: 'SOL' | 'BTC' | 'ETH', status = 1, takerFeeMicro = 350, slot = recordingMeta.rpcSlot): AccountInfo {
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

function makeSplTokenAccount(address: Address, mint: Address, owner: Address, amount: bigint, slot = recordingMeta.rpcSlot): AccountInfo {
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

function makeEmberStateAccount(slot = recordingMeta.rpcSlot): AccountInfo {
  return {
    address: PHOENIX_EMBER_STATE,
    owner: PHOENIX_EMBER_PROGRAM_ID,
    lamports: '2000000',
    executable: false,
    dataB64: Buffer.alloc(64).toString('base64'),
    slot,
  };
}

function makeTraderAccount(params: {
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

function makeChainCtx(options: {
  trader?: AccountInfo | null;
  vaultUsdc?: bigint;
  vaultPhx?: bigint | null;
  verifiedMatch?: boolean;
  extraAccounts?: Record<Address, AccountInfo | null>;
  sigStatus?: { confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null; err: string | null } | null;
} = {}): Ctx {
  const map = new Map<Address, AccountInfo | null>([
    [PHOENIX_GLOBAL_CONFIG, makeGlobalConfigAccount()],
    [PHOENIX_PERP_ASSET_MAP, assetMapAccount],
    [PHOENIX_EMBER_STATE, makeEmberStateAccount()],
    [PHOENIX_EMBER_VAULT, makeSplTokenAccount(PHOENIX_EMBER_VAULT, PHOENIX_USDC_MINT, PHOENIX_EMBER_STATE, 1_000_000_000n)],
    [PHOENIX_GTI_HEADER, makeArenaHeaderAccount('gti')],
    [PHOENIX_ATB_HEADER, makeArenaHeaderAccount('atb')],
    [PHOENIX_MARKETS.SOL, makeOrderbookHeaderAccount('SOL')],
    [PHOENIX_MARKETS.BTC, makeOrderbookHeaderAccount('BTC')],
    [PHOENIX_MARKETS.ETH, makeOrderbookHeaderAccount('ETH')],
    [
      associatedTokenAddress(VAULT, PHOENIX_USDC_MINT),
      makeSplTokenAccount(associatedTokenAddress(VAULT, PHOENIX_USDC_MINT), PHOENIX_USDC_MINT, VAULT, options.vaultUsdc ?? 50_000_000n),
    ],
    [
      associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT),
      options.vaultPhx === null
        ? null
        : makeSplTokenAccount(associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT), PHOENIX_CANONICAL_MINT, VAULT, options.vaultPhx ?? 0n),
    ],
    [
      TRADER_PDA,
      options.trader === undefined
        ? makeTraderAccount({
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
            dataHash: createHash('sha256').update(a?.dataB64 ?? '').digest('hex'),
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

// ---- 1. Kit-to-web3 instruction converter & PDAs ----

test('Kit-to-web3 instruction converter maps all four AccountRoles and rejects invalid inputs', () => {
  for (const [role, isSigner, isWritable] of [
    [KIT_ACCOUNT_ROLE.READONLY, false, false],
    [KIT_ACCOUNT_ROLE.WRITABLE, false, true],
    [KIT_ACCOUNT_ROLE.READONLY_SIGNER, true, false],
    [KIT_ACCOUNT_ROLE.WRITABLE_SIGNER, true, true],
  ] as const) {
    assert.deepEqual(kitRoleToFlags(role), { isSigner, isWritable });
    assert.equal(flagsToKitRole(isSigner, isWritable), role);
  }
  for (const bad of [-1, 4, 1.5, Number.NaN]) {
    assert.throws(() => kitRoleToFlags(bad), RangeError);
  }

  const kitIx: KitInstruction = {
    programAddress: PHOENIX_ETERNAL_PROGRAM_ID,
    accounts: [
      { address: PHOENIX_ETERNAL_PROGRAM_ID, role: KIT_ACCOUNT_ROLE.READONLY },
      { address: PHOENIX_GLOBAL_CONFIG, role: KIT_ACCOUNT_ROLE.WRITABLE },
      { address: VAULT, role: KIT_ACCOUNT_ROLE.READONLY_SIGNER },
      { address: TRADER_PDA, role: KIT_ACCOUNT_ROLE.WRITABLE_SIGNER },
    ],
    data: Uint8Array.of(1, 2, 3, 4),
  };
  const web3Ix = kitToWeb3Instruction(kitIx);
  assert.equal(web3Ix.programId.toBase58(), PHOENIX_ETERNAL_PROGRAM_ID);
  assert.deepEqual(web3Ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
    [PHOENIX_ETERNAL_PROGRAM_ID, false, false],
    [PHOENIX_GLOBAL_CONFIG, false, true],
    [VAULT, true, false],
    [TRADER_PDA, true, true],
  ]);
  assert.deepEqual(Array.from(web3Ix.data), [1, 2, 3, 4]);

  const contractIx = kitToIx(kitIx);
  assert.deepEqual(web3ToIx(web3Ix), contractIx);
  assert.deepEqual(web3ToIx(ixToWeb3Instruction(contractIx)), contractIx);
  const roundTrippedKit = ixToKitInstruction(contractIx);
  assert.equal(roundTrippedKit.programAddress, kitIx.programAddress);
  assert.deepEqual(roundTrippedKit.accounts, kitIx.accounts);
  assert.deepEqual(Array.from(roundTrippedKit.data as Uint8Array), [1, 2, 3, 4]);

  assert.throws(() => kitToWeb3Instruction({ programAddress: 'not-a-pubkey' }));
  assert.throws(() => kitToWeb3Instruction({ programAddress: PHOENIX_ETERNAL_PROGRAM_ID, data: [256] }), RangeError);
});

test('derived Phoenix PDAs match mainnet pins and @ellipsis-labs/rise@0.12.1', () => {
  assert.equal(phoenixLogAuthorityAddress(), PHOENIX_LOG_AUTHORITY);
  assert.equal(phoenixGlobalConfigAddress(), PHOENIX_GLOBAL_CONFIG);
  assert.equal(phoenixGlobalVaultAddress(), PHOENIX_GLOBAL_VAULT);
  assert.equal(phoenixEmberStateAddress(), PHOENIX_EMBER_STATE);
  assert.equal(phoenixEmberVaultAddress(), PHOENIX_EMBER_VAULT);
  assert.equal(phoenixTraderAddress(VAULT, 0, 0), TRADER_PDA);
  assert.equal(phoenixSplineCollectionAddress(PHOENIX_MARKETS.SOL), 'EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM');
  assert.equal(phoenixSplineCollectionAddress(PHOENIX_MARKETS.BTC), 'Dh9NrYjzzdvcYgFSbrkATQ1rPkPjDovXWnFVhfWmD2ZF');
  assert.equal(phoenixSplineCollectionAddress(PHOENIX_MARKETS.ETH), 'DN7uE4FBSs9Uy6V3GNvAbTdUMufY1hBkdy3JV1UfYdg');
  assert.equal(phoenixArenaAddress('gti', 1).length > 30, true);
  assert.equal(phoenixArenaAddress('atb', 1).length > 30, true);
});

// ---- 2. Acceptance: instruction bytes equal @ellipsis-labs/rise@0.12.1 for ALL 40 oracle cases ----

test('instruction bytes and account metas equal @ellipsis-labs/rise@0.12.1 for every test parameter', () => {
  assert.equal(phoenixIxVectors.cases.length, 40);
  for (const c of phoenixIxVectors.cases) {
    const p = c.parameters as Record<string, unknown>;
    let built: Ix;
    switch (p.builder) {
      case 'buildCreateAssociatedTokenAccountIdempotentSync':
        built = kitToIx(buildCreateAssociatedTokenAccountKitIx({
          payer: String(p.payer),
          owner: String(p.owner),
          mint: String(p.mint),
        }));
        break;
      case 'buildEmberDepositIxResolved':
        built = kitToIx(buildEmberDepositKitIx({ owner: String(p.owner), amount: BigInt(String(p.amount)) }));
        break;
      case 'buildDepositFundsIx':
        built = kitToIx(buildDepositFundsKitIx({
          trader: String(p.trader),
          traderAccount: String(p.traderAccount),
          amount: BigInt(String(p.amount)),
          globalTraderIndex: p.globalTraderIndex as Address[],
          activeTraderBuffer: p.activeTraderBuffer as Address[],
        }));
        break;
      case 'buildPlaceMarketOrderIx':
        built = kitToIx(buildPlaceMarketOrderKitIx({
          trader: String(p.trader),
          traderAccount: String(p.traderAccount),
          orderbook: String(p.orderbook),
          splineCollection: String(p.splineCollection),
          globalTraderIndex: p.globalTraderIndex as Address[],
          activeTraderBuffer: p.activeTraderBuffer as Address[],
          orderPacket: {
            side: p.side === 'Bid' ? PHOENIX_ORDER_SIDE.Bid : PHOENIX_ORDER_SIDE.Ask,
            priceInTicks: p.priceInTicks === null ? null : BigInt(String(p.priceInTicks)),
            numBaseLots: BigInt(String(p.numBaseLots)),
            numQuoteLots: p.numQuoteLots === null ? null : BigInt(String(p.numQuoteLots)),
            minBaseLotsToFill: BigInt(String(p.minBaseLotsToFill)),
            minQuoteLotsToFill: BigInt(String(p.minQuoteLotsToFill)),
            selfTradeBehavior: p.selfTradeBehavior === 'Abort'
              ? PHOENIX_SELF_TRADE.Abort
              : p.selfTradeBehavior === 'CancelProvide'
                ? PHOENIX_SELF_TRADE.CancelProvide
                : PHOENIX_SELF_TRADE.DecrementTake,
            matchLimit: p.matchLimit === null ? null : BigInt(String(p.matchLimit)),
            clientOrderId: BigInt(String(p.clientOrderId)),
            lastValidSlot: p.lastValidSlot === null ? null : BigInt(String(p.lastValidSlot)),
            orderFlags: p.orderFlags === 'ReduceOnly' ? PHOENIX_ORDER_FLAGS.ReduceOnly : PHOENIX_ORDER_FLAGS.None,
            cancelExisting: Boolean(p.cancelExisting),
          },
        }));
        break;
      case 'buildSplTokenApprove':
        built = kitToIx(buildSplTokenApproveKitIx({
          owner: String(p.owner),
          tokenAccount: String(p.tokenAccount),
          delegate: String(p.delegate),
          amount: BigInt(String(p.amount)),
        }));
        break;
      case 'buildWithdrawFundsIx':
        built = kitToIx(buildWithdrawFundsKitIx({
          trader: String(p.trader),
          traderAccount: String(p.traderAccount),
          amount: BigInt(String(p.amount)),
          globalTraderIndex: p.globalTraderIndex as Address[],
          activeTraderBuffer: p.activeTraderBuffer as Address[],
        }));
        break;
      case 'buildEmberWithdrawIxResolved':
        built = kitToIx(buildEmberWithdrawKitIx({
          owner: String(p.owner),
          amount: p.amount === null ? null : BigInt(String(p.amount)),
        }));
        break;
      case 'buildRegisterTraderIx':
        built = kitToIx(buildRegisterTraderKitIx({
          payer: String(p.payer),
          trader: String(p.trader),
          traderAccount: String(p.traderAccount),
          maxPositions: Number(p.maxPositions),
          traderPdaIndex: Number(p.traderPdaIndex),
          traderSubaccountIndex: Number(p.traderSubaccountIndex),
        }));
        break;
      default:
        assert.fail(`Unhandled builder ${String(p.builder)}`);
    }
    assert.deepEqual(built, c.input, `SDK byte mismatch on ${c.name}`);
  }
});

// ---- 3. Acceptance: decode vectors + Ember approval vs non-Ember delegate TOKEN_DELEGATE_OR_CLOSE ----

test('decodePhoenixInstruction and decodePhoenixInstructions match every golden vector in decode-phoenix', () => {
  for (const c of phoenixIxVectors.cases) {
    const result = decodePhoenixInstruction(c.input as Ix);
    assert.deepEqual(result.actions, [c.expected], `single action mismatch: ${c.name}`);
    assert.deepEqual(result.flags, c.expectedFlags, `single flags mismatch: ${c.name}`);
    for (const a of result.actions) DecodedActionSchema.parse(a);
  }

  for (const c of phoenixSeqVectors.cases) {
    const result = decodePhoenixInstructions(c.inputs as Ix[]);
    assert.deepEqual(result.actions, c.expectedActions, `sequence actions mismatch: ${c.name}`);
    assert.deepEqual(result.flags, c.expectedFlags, `sequence flags mismatch: ${c.name}`);
    for (const a of result.actions) DecodedActionSchema.parse(a);
  }
});

test('ApproveChecked (tag 13) obeys the same pinned Ember state vs TOKEN_DELEGATE_OR_CLOSE rule', () => {
  const phxAta = associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT);
  const makeChecked = (delegate: Address, mint: Address, decimals: number): Ix => {
    const data = Buffer.alloc(10);
    data[0] = 13;
    data.writeBigUInt64LE(5_001_468n, 1);
    data[9] = decimals;
    return {
      programId: TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: phxAta, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: delegate, isSigner: false, isWritable: false },
        { pubkey: VAULT, isSigner: true, isWritable: false },
      ],
      dataB64: data.toString('base64'),
    };
  };

  const ok = decodePhoenixInstruction(makeChecked(PHOENIX_EMBER_STATE, PHOENIX_CANONICAL_MINT, 6));
  assert.equal(ok.actions[0]!.kind, 'perp.collateral');
  assert.deepEqual(ok.flags, []);

  for (const bad of [
    makeChecked(OTHER_DELEGATE, PHOENIX_CANONICAL_MINT, 6),
    makeChecked(PHOENIX_EMBER_STATE, PHOENIX_USDC_MINT, 6),
    makeChecked(PHOENIX_EMBER_STATE, PHOENIX_CANONICAL_MINT, 9),
  ]) {
    const flagged = decodePhoenixInstruction(bad);
    assert.equal(flagged.actions[0]!.kind, 'token.authority');
    assert.equal(flagged.flags.some((f: RiskFlag) => f.code === 'TOKEN_DELEGATE_OR_CLOSE'), true);
  }
});

test('tampered accounts, privileges, truncated bytes and malformed payloads fail closed while compiled vault promotion decodes', () => {
  const targets = phoenixIxVectors.cases.filter((c) =>
    ['ember_deposit_five_usdc', 'deposit_funds_five_usdc', 'sol_short_open_x1b', 'withdraw_funds_x1b', 'ember_withdraw_x1b'].includes(c.name));
  for (const c of targets) {
    const ix = c.input as Ix;
    for (let i = 0; i < ix.keys.length; i++) {
      const flippedSigner = ix.keys.map((k, idx) => (idx === i ? { ...k, isSigner: !k.isSigner } : k));
      assert.equal(decode({ ...ix, keys: flippedSigner }), null, `${c.name}: signer flip ${i}`);
      const flippedWritable = ix.keys.map((k, idx) => (idx === i ? { ...k, isWritable: !k.isWritable } : k));
      if (ix.keys[i]!.pubkey === VAULT && ix.keys[i]!.isSigner) {
        // Squads compiles vault messages with payerKey = vault, promoting the signing vault to writable.
        assert.deepEqual(decode({ ...ix, keys: flippedWritable }), c.expected, `${c.name}: compiled vault writable promotion ${i}`);
      } else {
        assert.equal(decode({ ...ix, keys: flippedWritable }), null, `${c.name}: writable flip ${i}`);
      }
      if (ix.keys[i]!.pubkey !== VAULT && ix.keys[i]!.pubkey !== TRADER_PDA) {
        const substituted = ix.keys.map((k, idx) => (idx === i ? { ...k, pubkey: OTHER_DELEGATE } : k));
        assert.equal(decode({ ...ix, keys: substituted }), null, `${c.name}: key sub ${i}`);
      }
    }
    const raw = Buffer.from(ix.dataB64, 'base64');
    assert.equal(decode({ ...ix, dataB64: raw.subarray(0, raw.length - 1).toString('base64') }), null, `${c.name}: truncated`);
    assert.equal(decode({ ...ix, dataB64: Buffer.concat([raw, Buffer.from([0])]).toString('base64') }), null, `${c.name}: extended`);
  }
});

test('decodePhoenixInstruction and decodePhoenixInstructions match every ven07 compiled Squads vault message vector', () => {
  assert.equal(phoenixVen07Vectors.storedMessages.length, 8);
  assert.equal(phoenixVen07Vectors.cases.length, 10);

  for (const c of phoenixVen07Vectors.cases) {
    const result = decodePhoenixInstruction(c.input as Ix);
    assert.deepEqual(result.actions, [c.expected], `ven07 single action mismatch: ${c.name}`);
    assert.deepEqual(result.flags, c.expectedFlags, `ven07 single flags mismatch: ${c.name}`);
    for (const a of result.actions) DecodedActionSchema.parse(a);
    assert.deepEqual(decode(c.input as Ix), c.expected, `ven07 decode() mismatch: ${c.name}`);
  }

  for (const m of phoenixVen07Vectors.storedMessages) {
    const result = decodePhoenixInstructions(m.inputs as Ix[]);
    assert.deepEqual(result.actions, m.expectedActions, `ven07 message actions mismatch: ${m.name}`);
    assert.deepEqual(result.flags, m.expectedFlags, `ven07 message flags mismatch: ${m.name}`);
    for (const a of result.actions) DecodedActionSchema.parse(a);
  }
});

test('compiled Squads vault messages from every builder decode without flag normalization and keep security checks', async () => {
  const compileAndDecompile = (instructions: readonly Ix[], vault: Address): Ix[] => {
    const msg = new TransactionMessage({
      payerKey: new PublicKey(vault),
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: instructions.map((ix) => new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((k) => ({
          pubkey: new PublicKey(k.pubkey),
          isSigner: k.isSigner,
          isWritable: k.isWritable,
        })),
        data: Buffer.from(ix.dataB64, 'base64'),
      })),
    }).compileToV0Message();

    const numSigners = msg.header.numRequiredSignatures;
    const numWritableSigners = numSigners - msg.header.numReadonlySignedAccounts;
    const numWritableNonSigners = msg.staticAccountKeys.length - numSigners - msg.header.numReadonlyUnsignedAccounts;
    return msg.compiledInstructions.map((ix) => ({
      programId: msg.staticAccountKeys[ix.programIdIndex]!.toBase58(),
      keys: ix.accountKeyIndexes.map((idx) => {
        const isSigner = idx < numSigners;
        const isWritable = isSigner ? idx < numWritableSigners : idx < numSigners + numWritableNonSigners;
        return { pubkey: msg.staticAccountKeys[idx]!.toBase58(), isSigner, isWritable };
      }),
      dataB64: Buffer.from(ix.data).toString('base64'),
    }));
  };

  const openCtx = makeChainCtx();
  const venue = createPhoenixVenue();
  const q = await venue.quote(openCtx, { symbol: 'SOL', side: 'short', notionalUsd: '0.65', collateralUsd: '5', maxSlippageBps: 300 });
  const posList = await venue.positions(openCtx, VAULT);

  const depPlan = await buildDeposit(openCtx, '5', env);
  const openFundedPlan = await venue.buildOpen(openCtx, q, env);
  const openShortfallPlan = await venue.buildOpen(makeChainCtx({ trader: makeTraderAccount({ collateralQuoteLots: 0n }) }), q, env);
  const closePlan = await venue.buildClose(openCtx, posList[0]!, '1', 300, env);
  const wdPlan = await buildWithdraw(openCtx, '5', env);
  const wdNoAtaPlan = await buildWithdraw(makeChainCtx({ vaultPhx: null }), '5', env);
  const exitPlan = await buildExit(makeChainCtx({ trader: makeTraderAccount({ collateralQuoteLots: 4_998_495n }) }), VAULT, env);

  for (const [label, plan, expectedKinds] of [
    ['deposit', depPlan, ['token.account.create', 'perp.collateral']],
    ['open-funded', openFundedPlan, ['perp.open']],
    ['open-shortfall', openShortfallPlan, ['token.account.create', 'perp.collateral', 'perp.open']],
    ['close', closePlan, ['perp.close']],
    ['withdraw', wdPlan, ['perp.collateral']],
    ['withdraw-no-phx-ata', wdNoAtaPlan, ['token.account.create', 'perp.collateral']],
    ['exit', exitPlan, ['perp.collateral']],
  ] as const) {
    const compiled = compileAndDecompile(plan.instructions, VAULT);
    const decoded = decodePhoenixInstructions(compiled);
    assert.deepEqual(decoded.flags, [], `${label}: expected zero flags after Squads compilation`);
    assert.deepEqual(decoded.actions.map((a) => a.kind), [...expectedKinds], `${label}: action kinds mismatch`);
  }

  // Compiled non-Ember approval where the attacker delegate is ALSO promoted writable still raises TOKEN_DELEGATE_OR_CLOSE.
  const phxAta = associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT);
  const attackerTransfer: Ix = {
    programId: SYSTEM_PROGRAM_ID,
    keys: [
      { pubkey: VAULT, isSigner: true, isWritable: true },
      { pubkey: OTHER_DELEGATE, isSigner: false, isWritable: true },
    ],
    dataB64: Buffer.alloc(12).toString('base64'),
  };
  const badApproveCompiled = compileAndDecompile([
    kitToIx(buildSplTokenApproveKitIx({ owner: VAULT, tokenAccount: phxAta, delegate: OTHER_DELEGATE, amount: 4_998_495n })),
    attackerTransfer,
  ], VAULT);
  assert.equal(badApproveCompiled[0]!.keys[1]!.isWritable, true);
  assert.equal(badApproveCompiled[0]!.keys[2]!.isWritable, true);
  const badApproveDecoded = decodePhoenixInstruction(badApproveCompiled[0]!);
  assert.equal(badApproveDecoded.actions[0]!.kind, 'token.authority');
  assert.equal(badApproveDecoded.flags[0]!.code, 'TOKEN_DELEGATE_OR_CLOSE');

  // Tampered Ember state promoted writable on Approve cannot pass as a pinned Ember withdrawal.
  const tamperedEmberApprove: Ix = {
    ...kitToIx(buildSplTokenApproveKitIx({ owner: VAULT, tokenAccount: phxAta, delegate: PHOENIX_EMBER_STATE, amount: 4_998_495n })),
    keys: [
      { pubkey: phxAta, isSigner: false, isWritable: true },
      { pubkey: PHOENIX_EMBER_STATE, isSigner: false, isWritable: true },
      { pubkey: VAULT, isSigner: true, isWritable: true },
    ],
  };
  const tamperedDecoded = decodePhoenixInstruction(tamperedEmberApprove);
  assert.equal(tamperedDecoded.actions[0]!.kind, 'token.authority');
  assert.equal(tamperedDecoded.flags[0]!.code, 'TOKEN_DELEGATE_OR_CLOSE');

  // Tampered signer on canonical mint in CreateATA still fails closed.
  const compiledDep = compileAndDecompile(depPlan.instructions, VAULT);
  const badMintSigner = {
    ...compiledDep[0]!,
    keys: compiledDep[0]!.keys.map((k, idx) => (idx === 3 ? { ...k, isSigner: true } : k)),
  };
  assert.equal(decode(badMintSigner), null);
});

// ---- 4. Chain-only account decoders & position reads ----

test('chain-only decoders parse real mainnet PerpAssetMap risk params and G-X1b Trader positions without HTTP calls', async () => {
  const map = decodePerpAssetMapFull(assetMapAccount);
  const sol = map.bySymbol.get('SOL')!;
  assert.equal(sol.assetId, 0);
  assert.equal(sol.tickSize, 100n);
  assert.equal(sol.baseLotDecimals, 2);
  assert.equal(sol.leverageTiers[0]!.maxLeverage, 25n);
  assert.equal(sol.maintenanceMarginFactorBps, 5000n);
  assert.equal(map.bySymbol.get('BTC')!.leverageTiers[0]!.maxLeverage, 40n);
  assert.equal(map.bySymbol.get('ETH')!.leverageTiers[0]!.maxLeverage, 25n);

  const gc = decodeGlobalConfiguration(makeGlobalConfigAccount());
  assert.equal(gc.canonicalTokenMintKey, PHOENIX_CANONICAL_MINT);
  assert.equal(gc.exchangeActive, true);
  assert.deepEqual(decodeArenaHeader(makeArenaHeaderAccount('gti', 2, 2), 'gti').addresses, [PHOENIX_GTI_HEADER, phoenixArenaAddress('gti', 1)]);
  assert.equal(decodeOrderbookHeader(makeOrderbookHeaderAccount('SOL')).defaultTakerFeeMicro, 350);

  // Poison global fetch to prove chain-only positions() never calls Phoenix's HTTP API.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error('HTTP API must not be called for chain-only position reads'); }) as typeof fetch;
  try {
    const ctx = makeChainCtx({
      trader: makeTraderAccount({
        collateralQuoteLots: 4_999_784n,
        positions: [{
          assetId: PHOENIX_ASSET_IDS.SOL,
          baseLotPosition: -1n,
          virtualQuoteLotPosition: 616_600n,
          cumulativeFundingSnapshot: 51_646n,
        }],
      }),
    });
    const trader = decodeTrader((await ctx.rpc.getAccount(TRADER_PDA))!);
    assert.equal(trader.quoteLotCollateral, 4_999_784n);
    assert.equal(trader.positions.length, 1);

    const list = await positions(ctx, VAULT);
    assert.equal(list.length, 1);
    const pos = PerpPositionSchema.parse(list[0]);
    assert.equal(pos.venue, 'phoenix');
    assert.equal(pos.symbol, 'SOL');
    assert.equal(pos.side, 'short');
    assert.equal(pos.account, TRADER_PDA);
    assert.equal(pos.owner, VAULT);
    assert.equal(pos.sizeBase, '0.01');
    assert.equal(pos.entryPrice, '61.66');
    assert.equal(pos.markPrice, '64.44');
    assert.equal(pos.notionalUsd, '0.6444');
    assert.equal(pos.collateralUsd, '4.999784');
    // uPnL = 616600 + (-1 * 6444 * 100) = -27800 quote lots = -0.0278 USDC
    assert.equal(pos.unrealizedPnlUsd, '-0.0278');
    assert.equal(pos.accruedFeesUsd, '0');
    assert.equal(pos.equityUsd, '4.971984');
    assert.equal(pos.collateralMint, PHOENIX_USDC_MINT);
    assert.ok(Number(pos.liquidationPrice) > 500, `expected high short liquidation price, got ${pos.liquidationPrice}`);
    assert.ok(Number(pos.health) > 100, `expected high health ratio, got ${pos.health}`);

    // Un-onboarded vault has zero positions.
    assert.deepEqual(await positions(makeChainCtx({ trader: null }), VAULT), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---- 5. Full PerpsVenue conformance & builder tests ----

test('createPhoenixVenue passes full PerpsVenue conformance offline (status, markets, quote, positions, open, close, deposit, withdraw, exit, settlement, errors)', async () => {
  const venue = createPhoenixVenue();
  VenueCapabilitiesSchema.parse(venue.capabilities);
  assert.equal(venue.id, 'phoenix');
  assert.equal(venue.capabilities.settle, 'sync');
  assert.equal(venue.capabilities.needsOnboarding, true);
  assert.ok(venue.onboarding);

  const openCtx = makeChainCtx();
  const st = VenueStatusSchema.parse(await venue.status(openCtx, VAULT));
  assert.equal(st.ok, true);
  assert.equal(st.tradable, true);
  assert.equal(st.closePath, true);
  assert.equal(st.onboarded, true);

  const notOnboarded = VenueStatusSchema.parse(await venue.status(makeChainCtx({ trader: null }), VAULT));
  assert.equal(notOnboarded.onboarded, false);
  assert.equal(notOnboarded.tradable, false);
  assert.ok(notOnboarded.reasons.length > 0);

  const mkts = await venue.markets(openCtx);
  assert.deepEqual(mkts.map((m) => m.symbol), ['SOL', 'BTC', 'ETH']);
  for (const m of mkts) {
    PerpMarketSchema.parse(m);
    assert.equal(m.mark.source, 'chain');
    assert.equal(m.mark.endpoint, 'offline-chain-recording');
  }

  const req = { symbol: 'SOL' as const, side: 'short' as const, notionalUsd: '0.65', collateralUsd: '5', maxSlippageBps: 300 };
  const q = PerpQuoteSchema.parse(await venue.quote(openCtx, req));
  assert.equal(q.sizeBase, '0.01');
  assert.equal(q.expectedPrice, '64.44');

  const checkPlan = (label: string, raw: ReturnType<typeof InnerPlanSchema.parse>) => {
    const plan = InnerPlanSchema.parse(raw);
    assert.equal(plan.vaultIndex, env.vaultIndex, label);
    assert.equal(plan.ephemeralSigners, 0, label);
    assert.ok(plan.instructions.length > 0, label);
    const decoded: DecodedAction[] = [];
    for (const ix of plan.instructions) {
      const a = venue.decode(ix);
      if (a !== null) decoded.push(DecodedActionSchema.parse(a));
    }
    assert.deepEqual(decoded, plan.actions, `${label}: decoded instructions equal plan.actions`);
    return plan;
  };

  // Trader already has 5 USDC collateral -> buildOpen emits only PlaceMarketOrder.
  const openPlan = checkPlan('open-funded', await venue.buildOpen(openCtx, q, env));
  assert.equal(openPlan.instructions.length, 1);
  assert.equal(openPlan.actions[0]!.kind, 'perp.open');

  // Trader has 0 collateral -> buildOpen prepends [createPhoenixAta, EmberDeposit, DepositFunds, PlaceMarketOrder].
  const emptyTraderCtx = makeChainCtx({ trader: makeTraderAccount({ collateralQuoteLots: 0n }) });
  const openWithDeposit = checkPlan('open-with-deposit', await venue.buildOpen(emptyTraderCtx, q, env));
  assert.equal(openWithDeposit.instructions.length, 4);
  assert.deepEqual(
    decodePhoenixInstructions(openWithDeposit.instructions).actions.map((a) => a.kind),
    ['token.account.create', 'perp.collateral', 'perp.open'],
  );

  // Close existing short position (reduce-only Bid).
  const posList = await venue.positions(openCtx, VAULT);
  const closePlan = checkPlan('close', await venue.buildClose(openCtx, posList[0]!, '1', 300, env));
  assert.equal(closePlan.instructions.length, 1);
  const closeAction = closePlan.actions[0]!;
  assert.equal(closeAction.kind, 'perp.close');
  if (closeAction.kind !== 'perp.close') assert.fail('Expected perp.close action');
  assert.equal(closeAction.side, 'short');

  // Deposit & Withdraw via buildCollateral + standalone builders.
  const depPlan = checkPlan('deposit', await buildCollateral(openCtx, posList[0]!, 'deposit', '5', env));
  assert.equal(depPlan.instructions.length, 3);
  const standaloneDep = checkPlan('standalone-deposit', await buildDeposit(openCtx, '5', env));
  assert.deepEqual(standaloneDep, depPlan);

  const wdPlan = checkPlan('withdraw', await buildCollateral(openCtx, posList[0]!, 'withdraw', '5', env));
  assert.equal(wdPlan.instructions.length, 3);
  assert.deepEqual(decodePhoenixInstructions(wdPlan.instructions).flags, []);
  assert.equal(decodePhoenixInstructions(wdPlan.instructions).actions.length, 1);
  const standaloneWd = checkPlan('standalone-withdraw', await buildWithdraw(openCtx, '5', env));
  assert.deepEqual(standaloneWd, wdPlan);

  // Withdraw when Phoenix ATA is absent prepends idempotent create.
  const wdNoPhxAta = checkPlan('withdraw-no-phx-ata', await buildWithdraw(makeChainCtx({ vaultPhx: null }), '5', env));
  assert.equal(wdNoPhxAta.instructions.length, 4);

  // Standalone market order builder matches open/close.
  const mktOrder = checkPlan('market-order', await buildMarketOrder(openCtx, {
    symbol: 'SOL',
    side: 'short',
    reduceOnly: false,
    sizeBase: '0.01',
    limitPrice: '59.72',
    referencePrice: '64.44',
    bandBps: 800,
    clientOrderId: 1n,
  }, env));
  assert.equal(mktOrder.instructions[0]!.dataB64, phoenixIxVectors.cases.find((c) => c.name === 'sol_short_open_x1b')!.input.dataB64);

  // buildExit refuses while a position is open, and withdraws full collateral once flat.
  await assert.rejects(() => buildExit(openCtx, VAULT, env), PhoenixWriteError);
  const flatCtx = makeChainCtx({ trader: makeTraderAccount({ collateralQuoteLots: 5_001_468n }) });
  const exitPlan = checkPlan('exit', await buildExit(flatCtx, VAULT, env));
  assert.equal(exitPlan.instructions.length, 3);
  assert.deepEqual(exitPlan.instructions, phoenixSeqVectors.cases.find((c) => c.name === 'withdraw_with_pinned_ember_approval')!.inputs);

  // Outer prelude is empty with 400k CU limit and does not mutate frozen plan.
  const ref = { multisig: MULTISIG, transactionIndex: env.transactionIndex, actions: openPlan.actions };
  const beforeJson = JSON.stringify(openPlan);
  const prelude = OuterPreludeSchema.parse(await buildOuterPrelude(openCtx, ref));
  assert.equal(JSON.stringify(openPlan), beforeJson);
  assert.deepEqual(prelude, { instructions: [], lookupTables: [], computeUnitLimit: 400_000 });

  // Settlement reflects sync confirmation status.
  assert.deepEqual(SettlementSchema.parse(await venue.settlement(openCtx, ref, EXEC_SIG)), { state: 'filled', fillSig: EXEC_SIG });
  assert.deepEqual(
    SettlementSchema.parse(await venue.settlement(makeChainCtx({ sigStatus: null }), ref, EXEC_SIG)),
    { state: 'failed', code: 'executionUnconfirmed', retryable: true },
  );
  assert.deepEqual(
    SettlementSchema.parse(await venue.settlement(makeChainCtx({ sigStatus: { confirmationStatus: 'finalized', err: '{"Custom":24582}' } }), ref, EXEC_SIG)),
    { state: 'failed', code: '{"Custom":24582}', retryable: false },
  );

  // Foreign instruction and corrupt payloads are safe.
  const foreign: Ix = { programId: SYSTEM_PROGRAM_ID, keys: [], dataB64: 'AAAAAA==' };
  assert.equal(venue.decode(foreign), null);
  for (const dataB64 of ['', 'AA==', '////', 'not base64', 'A'.repeat(256)]) {
    for (const ix of [foreign, openPlan.instructions[0]!]) {
      const a = venue.decode({ ...ix, dataB64 });
      if (a !== null) DecodedActionSchema.parse(a);
    }
  }

  // Verified read mismatch fails closed on every write builder.
  const mismatchCtx = makeChainCtx({ verifiedMatch: false });
  await assert.rejects(() => buildDeposit(mismatchCtx, '5', env), /disagreed/);
  await assert.rejects(() => buildOpen(mismatchCtx, q, env), /disagreed/);
  await assert.rejects(() => buildClose(mismatchCtx, posList[0]!, '1', 300, env), /disagreed/);
  await assert.rejects(() => buildWithdraw(mismatchCtx, '5', env), /disagreed/);

  // Typed error explanations.
  const errorCases: readonly [number, SimReason | null][] = [
    [12289, 'staleOracle'],
    [24582, 'priceBandPassed'],
    [20481, 'insufficientFunds'],
    [6028, 'insufficientFunds'],
    [24580, 'venueRefusesFill'],
    [37136, 'venueRefusesFill'],
    [258, 'programError'],
    [999999, null],
  ];
  for (const [code, expectedReason] of errorCases) {
    assert.equal(explainError(code), expectedReason, `error ${code}`);
    if (expectedReason !== null) assert.ok(SIM_REASONS.includes(expectedReason));
  }
});

// ---- 6. Fast-changing global accounts with two independent fake endpoints one slot apart ----

function makeSlotVaryingAccount(base: AccountInfo, slot: number, offset: number): AccountInfo {
  const buf = Buffer.from(base.dataB64, 'base64');
  buf.writeUInt32LE(slot >>> 0, offset);
  return { ...base, dataB64: buf.toString('base64'), slot };
}

function makeRawRpcAccount(info: AccountInfo | null): Record<string, unknown> | null {
  if (!info) return null;
  return {
    owner: info.owner,
    lamports: Number(info.lamports),
    executable: info.executable,
    rentEpoch: 0,
    data: [info.dataB64, 'base64'],
  };
}

function makeTwoEndpointFixture(options: {
  initialSlots: [number, number];
  onRequest: (args: {
    endpointIndex: 0 | 1;
    currentSlots: [number, number];
    minContextSlot?: number;
    requestNumber: number;
  }) => { slot: number; rpcError?: { code: number; message: string }; tamperGlobalConfig?: boolean };
  trader?: AccountInfo;
}) {
  const ENDPOINT_A = 'https://rpc-a.example/';
  const ENDPOINT_B = 'https://rpc-b.example/';
  const slots: [number, number] = [...options.initialSlots];
  const calls: Array<{ endpoint: string; method: string; minContextSlot?: number; returnedSlot?: number; errorCode?: number }> = [];
  const baseGlobalConfig = makeGlobalConfigAccount();
  const baseGti = makeArenaHeaderAccount('gti');
  const baseAtb = makeArenaHeaderAccount('atb');
  const baseUsdcAta = makeSplTokenAccount(
    associatedTokenAddress(VAULT, PHOENIX_USDC_MINT),
    PHOENIX_USDC_MINT,
    VAULT,
    50_000_000n,
  );
  const basePhxAta = makeSplTokenAccount(
    associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT),
    PHOENIX_CANONICAL_MINT,
    VAULT,
    0n,
  );
  const baseTrader = options.trader ?? makeTraderAccount({
    collateralQuoteLots: 5_000_000n,
    positions: [{
      assetId: PHOENIX_ASSET_IDS.SOL,
      baseLotPosition: -1n,
      virtualQuoteLotPosition: 616_600n,
      cumulativeFundingSnapshot: 51_646n,
    }],
  });

  const accountAtSlot = (address: Address, slot: number, tamperGlobalConfig = false): AccountInfo | null => {
    // Global Phoenix accounts mutate every slot (sequence/counter bytes change with slot).
    if (address === PHOENIX_GLOBAL_CONFIG) {
      return makeSlotVaryingAccount(baseGlobalConfig, tamperGlobalConfig ? slot + 9999 : slot, 520);
    }
    if (address === PHOENIX_GTI_HEADER) return makeSlotVaryingAccount(baseGti, slot, 64);
    if (address === PHOENIX_ATB_HEADER) return makeSlotVaryingAccount(baseAtb, slot, 64);
    if (address === PHOENIX_PERP_ASSET_MAP) {
      // Mutate an unused trailing byte outside the fixed market risk fields while keeping markSlot fresh.
      const buf = Buffer.from(assetMapAccount.dataB64, 'base64');
      buf.writeUInt32LE(slot >>> 0, buf.length - 4);
      return { ...assetMapAccount, dataB64: buf.toString('base64'), slot };
    }
    if (address === TRADER_PDA) return { ...baseTrader, slot };
    if (address === baseUsdcAta.address) return { ...baseUsdcAta, slot };
    if (address === basePhxAta.address) return { ...basePhxAta, slot };
    if (address === PHOENIX_MARKETS.SOL) return makeOrderbookHeaderAccount('SOL', 1, 350, slot);
    if (address === PHOENIX_MARKETS.BTC) return makeOrderbookHeaderAccount('BTC', 1, 350, slot);
    if (address === PHOENIX_MARKETS.ETH) return makeOrderbookHeaderAccount('ETH', 1, 350, slot);
    return null;
  };

  let requestNumber = 0;
  const fakeFetch: typeof fetch = async (input, init) => {
    const endpoint = String(input);
    const endpointIndex: 0 | 1 = endpoint === ENDPOINT_A ? 0 : 1;
    const rawBody = JSON.parse(String(init?.body ?? '{}'));
    const batch = Array.isArray(rawBody) ? rawBody : [rawBody];
    const replies = batch.map((req: { id: number; method: string; params: unknown[] }) => {
      requestNumber += 1;
      const cfg = (req.params[1] ?? {}) as { minContextSlot?: number };
      const outcome = options.onRequest({
        endpointIndex,
        currentSlots: slots,
        ...(cfg.minContextSlot !== undefined ? { minContextSlot: cfg.minContextSlot } : {}),
        requestNumber,
      });
      if (outcome.rpcError) {
        calls.push({
          endpoint,
          method: req.method,
          ...(cfg.minContextSlot !== undefined ? { minContextSlot: cfg.minContextSlot } : {}),
          errorCode: outcome.rpcError.code,
        });
        return { jsonrpc: '2.0', id: req.id, error: outcome.rpcError };
      }
      slots[endpointIndex] = outcome.slot;
      calls.push({
        endpoint,
        method: req.method,
        ...(cfg.minContextSlot !== undefined ? { minContextSlot: cfg.minContextSlot } : {}),
        returnedSlot: outcome.slot,
      });
      if (req.method === 'getMultipleAccounts') {
        const keys = req.params[0] as Address[];
        const values = keys.map((key) => makeRawRpcAccount(accountAtSlot(key, outcome.slot, outcome.tamperGlobalConfig)));
        return { jsonrpc: '2.0', id: req.id, result: { context: { slot: outcome.slot }, value: values } };
      }
      throw new Error(`Unexpected RPC method ${req.method}`);
    });
    return new Response(JSON.stringify(Array.isArray(rawBody) ? replies : replies[0]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const rpc = new SolanaRpc([ENDPOINT_A, ENDPOINT_B], {
    commitment: 'finalized',
    fetch: fakeFetch,
    retries: 1,
    retryDelayMs: 0,
    batchSize: 1,
  });
  return { ctx: { rpc, now: recordingMeta.observedAt } as Ctx, calls };
}

test('fast-changing global accounts agree across two fake endpoints one slot apart without unbounded retries', async () => {
  const baseSlot = recordingMeta.rpcSlot;
  const venue = createPhoenixVenue();
  const baseCtx = makeChainCtx();
  const q = await venue.quote(baseCtx, { symbol: 'SOL', side: 'short', notionalUsd: '0.65', collateralUsd: '5', maxSlippageBps: 300 });
  const posList = await venue.positions(baseCtx, VAULT);

  // Case 1: Endpoint A starts 1 slot behind B (S vs S+1). When pinned with minContextSlot = S+1, A catches up to S+1 while B is at S+1.
  {
    const { ctx, calls } = makeTwoEndpointFixture({
      initialSlots: [baseSlot, baseSlot + 1],
      onRequest: ({ endpointIndex, currentSlots, minContextSlot }) => {
        const cur = currentSlots[endpointIndex];
        return { slot: minContextSlot !== undefined ? Math.max(cur, minContextSlot) : cur };
      },
    });
    const plan = await buildOpen(ctx, q, env);
    assert.equal(plan.instructions.length, 1);
    assert.equal(plan.actions[0]!.kind, 'perp.open');
    // Single atomic verified read: 2 initial legs (S vs S+1) + 2 aligned legs at minContextSlot = S+1.
    assert.equal(calls.length, 4);
    assert.equal(calls[2]!.minContextSlot, baseSlot + 1);
    assert.equal(calls[3]!.minContextSlot, baseSlot + 1);
    assert.equal(calls[2]!.returnedSlot, baseSlot + 1);
    assert.equal(calls[3]!.returnedSlot, baseSlot + 1);
  }

  // Case 2: B advances to S+2 while A catches up to S+1 during the first readVerified reread (so SolanaRpc's
  // single internal reread still disagrees), then both converge at S+2 on builders.ts's bounded slot-pinned retry.
  {
    let bAdvancedOnce = false;
    const { ctx, calls } = makeTwoEndpointFixture({
      initialSlots: [baseSlot, baseSlot + 1],
      onRequest: ({ endpointIndex, currentSlots, minContextSlot }) => {
        if (endpointIndex === 1 && minContextSlot === baseSlot + 1 && !bAdvancedOnce) {
          bAdvancedOnce = true;
          return { slot: baseSlot + 2 };
        }
        const cur = currentSlots[endpointIndex];
        return { slot: minContextSlot !== undefined ? Math.max(cur, minContextSlot) : cur };
      },
    });
    const closePlan = await buildClose(ctx, posList[0]!, '1', 300, env);
    assert.equal(closePlan.actions[0]!.kind, 'perp.close');
    // Strictly bounded: 2 readVerified calls (8 RPC calls total), converged at slot baseSlot + 2.
    assert.equal(calls.length, 8);
    assert.equal(calls.at(-2)!.returnedSlot, baseSlot + 2);
    assert.equal(calls.at(-1)!.returnedSlot, baseSlot + 2);
  }

  // Case 3: Lagging endpoint returns -32016 ("Minimum context slot has not been reached") on first minContextSlot, then catches up.
  {
    let rejected32016 = 0;
    const { ctx, calls } = makeTwoEndpointFixture({
      initialSlots: [baseSlot, baseSlot + 1],
      onRequest: ({ endpointIndex, currentSlots, minContextSlot }) => {
        if (endpointIndex === 0 && minContextSlot !== undefined && minContextSlot > currentSlots[0] && rejected32016 < 2) {
          rejected32016 += 1;
          return { slot: currentSlots[0], rpcError: { code: -32016, message: 'Minimum context slot has not been reached' } };
        }
        const cur = currentSlots[endpointIndex];
        return { slot: minContextSlot !== undefined ? Math.max(cur, minContextSlot) : cur };
      },
    });
    const depPlan = await buildDeposit(ctx, '5', env);
    assert.equal(depPlan.instructions.length, 3);
    assert.equal(rejected32016, 2);
    assert.ok(calls.length <= 12, `expected bounded RPC calls, got ${calls.length}`);
  }

  // Case 4: buildWithdraw and buildExit also succeed in one atomic snapshot when endpoints start 1 slot apart.
  {
    const { ctx, calls } = makeTwoEndpointFixture({
      initialSlots: [baseSlot, baseSlot + 1],
      trader: makeTraderAccount({ collateralQuoteLots: 5_000_000n }),
      onRequest: ({ endpointIndex, currentSlots, minContextSlot }) => {
        const cur = currentSlots[endpointIndex];
        return { slot: minContextSlot !== undefined ? Math.max(cur, minContextSlot) : cur };
      },
    });
    const exitPlan = await buildExit(ctx, VAULT, env);
    assert.equal(exitPlan.instructions.length, 3);
    assert.equal(calls.length, 4);
  }
});

test('persistent two-endpoint disagreement stays strictly bounded and throws typed PhoenixWriteError(endpointMismatch)', async () => {
  const baseSlot = recordingMeta.rpcSlot;
  const venue = createPhoenixVenue();
  const baseCtx = makeChainCtx();
  const q = await venue.quote(baseCtx, { symbol: 'SOL', side: 'short', notionalUsd: '0.65', collateralUsd: '5', maxSlippageBps: 300 });

  // Case A: Two endpoints remain 1 slot apart forever (B always jumps ahead of A).
  {
    let step = 0;
    const { ctx, calls } = makeTwoEndpointFixture({
      initialSlots: [baseSlot, baseSlot + 1],
      onRequest: ({ endpointIndex, minContextSlot }) => {
        step += 1;
        const base = Math.max(baseSlot + step, minContextSlot ?? baseSlot);
        return { slot: endpointIndex === 0 ? base : base + 1 };
      },
    });
    await assert.rejects(
      () => buildOpen(ctx, q, env),
      (err: unknown) => err instanceof PhoenixWriteError && err.code === 'endpointMismatch',
    );
    // Bounded to at most 4 readVerified attempts (4 * 4 = 16 RPC calls).
    assert.equal(calls.length, 16);
  }

  // Case B: Two endpoints disagree on bytes at the SAME slot (lying endpoint).
  {
    const { ctx, calls } = makeTwoEndpointFixture({
      initialSlots: [baseSlot, baseSlot],
      onRequest: ({ endpointIndex }) => ({
        slot: baseSlot,
        tamperGlobalConfig: endpointIndex === 1,
      }),
    });
    await assert.rejects(
      () => buildDeposit(ctx, '5', env),
      (err: unknown) => err instanceof PhoenixWriteError && err.code === 'endpointMismatch',
    );
    assert.ok(calls.length <= 16, `expected bounded calls on same-slot disagreement, got ${calls.length}`);
  }
});
