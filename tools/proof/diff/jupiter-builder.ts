import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { JUPITER_CUSTODIES, JUPITER_POOL, JUPITER_PROGRAM_ID } from '@opensquadron/venue-jupiter';

export type JupiterMarket = 'SOL' | 'BTC' | 'ETH';
export type JupiterSide = 'long' | 'short';

const PROGRAM_KEY = new PublicKey(JUPITER_PROGRAM_ID);
const POOL_KEY = new PublicKey(JUPITER_POOL);
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MARKET_MINTS: Readonly<Record<JupiterMarket, string>> = {
  SOL: 'So11111111111111111111111111111111111111112',
  BTC: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
};

const INCREASE_DISC = Buffer.from([184, 85, 199, 24, 105, 171, 156, 56]);
const DECREASE_DISC = Buffer.from([74, 198, 195, 86, 193, 99, 1, 79]);

function u64Le(value: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(value);
  return buf;
}

function pda(seeds: readonly Buffer[]): PublicKey {
  return PublicKey.findProgramAddressSync([...seeds], PROGRAM_KEY)[0];
}

export function jupiterPositionPda(owner: PublicKey, market: JupiterMarket, side: JupiterSide): PublicKey {
  const custody = new PublicKey(JUPITER_CUSTODIES[market]);
  const collateral = new PublicKey(side === 'short' ? JUPITER_CUSTODIES.USDC : JUPITER_CUSTODIES[market]);
  return pda([
    Buffer.from('position'),
    owner.toBuffer(),
    POOL_KEY.toBuffer(),
    custody.toBuffer(),
    collateral.toBuffer(),
    Buffer.from([side === 'long' ? 1 : 2]),
  ]);
}

function jupiterRequestKeys(
  owner: PublicKey,
  market: JupiterMarket,
  side: JupiterSide,
  counter: bigint,
  increase: boolean,
) {
  const custody = new PublicKey(JUPITER_CUSTODIES[market]);
  const collateral = new PublicKey(side === 'short' ? JUPITER_CUSTODIES.USDC : JUPITER_CUSTODIES[market]);
  const mint = new PublicKey(side === 'short' ? USDC_MINT : MARKET_MINTS[market]);
  const position = jupiterPositionPda(owner, market, side);
  const request = pda([
    Buffer.from('position_request'),
    position.toBuffer(),
    u64Le(counter),
    Buffer.from([increase ? 1 : 2]),
  ]);
  const perpetuals = pda([Buffer.from('perpetuals')]);
  const eventAuthority = pda([Buffer.from('__event_authority')]);
  const ownerAta = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
  const requestAta = getAssociatedTokenAddressSync(mint, request, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

  const pubkeys: PublicKey[] = [
    owner,
    ownerAta,
    perpetuals,
    POOL_KEY,
    position,
    request,
    requestAta,
    custody,
    collateral,
    mint,
    PROGRAM_KEY,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    SystemProgram.programId,
    eventAuthority,
    PROGRAM_KEY,
  ];
  return pubkeys.map((pubkey, i) => ({
    pubkey,
    isSigner: i === 0,
    isWritable: i === 0 || i === 1 || i === 5 || i === 6 || (increase && i === 4),
  }));
}

export function buildJupiterOpenIx(params: {
  owner: PublicKey;
  market: JupiterMarket;
  side: JupiterSide;
  sizeUsdDelta: bigint;
  collateralTokenDelta: bigint;
  priceSlippage: bigint;
  counter: bigint;
  jupiterMinimumOut?: bigint | null;
  sideTagOverride?: number;
}): TransactionInstruction {
  const sideByte = params.sideTagOverride ?? (params.side === 'long' ? 1 : 2);
  const optMinOut = params.jupiterMinimumOut === undefined || params.jupiterMinimumOut === null
    ? Buffer.from([0])
    : Buffer.concat([Buffer.from([1]), u64Le(params.jupiterMinimumOut)]);
  const data = Buffer.concat([
    INCREASE_DISC,
    u64Le(params.sizeUsdDelta),
    u64Le(params.collateralTokenDelta),
    Buffer.from([sideByte]),
    u64Le(params.priceSlippage),
    optMinOut,
    u64Le(params.counter),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_KEY,
    keys: jupiterRequestKeys(params.owner, params.market, params.side, params.counter, true),
    data,
  });
}

export function buildJupiterCloseIx(params: {
  owner: PublicKey;
  market: JupiterMarket;
  side: JupiterSide;
  collateralUsdDelta: bigint;
  sizeUsdDelta: bigint;
  priceSlippage: bigint;
  entirePosition: boolean | null;
  counter: bigint;
  jupiterMinimumOut?: bigint | null;
}): TransactionInstruction {
  const optMinOut = params.jupiterMinimumOut === undefined || params.jupiterMinimumOut === null
    ? Buffer.from([0])
    : Buffer.concat([Buffer.from([1]), u64Le(params.jupiterMinimumOut)]);
  const optEntire = params.entirePosition === null
    ? Buffer.from([0])
    : Buffer.from([1, params.entirePosition ? 1 : 0]);
  const data = Buffer.concat([
    DECREASE_DISC,
    u64Le(params.collateralUsdDelta),
    u64Le(params.sizeUsdDelta),
    u64Le(params.priceSlippage),
    optMinOut,
    optEntire,
    u64Le(params.counter),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_KEY,
    keys: jupiterRequestKeys(params.owner, params.market, params.side, params.counter, false),
    data,
  });
}
