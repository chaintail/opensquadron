import { PublicKey } from '@solana/web3.js';
import type { DecodedAction, Ix } from '@opensquadron/contracts';
import { DecodedActionSchema, IxSchema } from '@opensquadron/contracts';
import {
  CUSTODIES, DECREASE, INCREASE, PROGRAM, USDC, encode, instruction, pda,
  positionAddress, publishedIdl, publishedIdlBytes, sha256,
} from './oracle.ts';
import type { InstructionName, Parameters, Symbol } from './oracle.ts';

export interface DecodeCase {
  name: string;
  parameters: { instruction: InstructionName; symbol: Symbol; owner: string; params: Parameters };
  input: Ix;
  expected: DecodedAction;
}
export interface DecodeFile {
  format: 'vectors-decode-v1';
  generatedBy: string;
  programId: string;
  cases: DecodeCase[];
}

// A deterministic off-curve authority; no secret or funded account is needed.
export const OWNER = pda([Buffer.from('opensquadron:decode-jupiter')]);
const asset = { mint: USDC, symbol: 'USDC', decimals: 6 };
const generatedBy = '@coral-xyz/anchor@0.32.1 BorshInstructionCoder + published on-chain IDL';

// Display expectations are stated alongside raw parameters. They never come
// from the production decoder, a venue builder, prices or a chain query.
const markets: { symbol: Symbol; openPrice: [string, string]; closePrice: [string, string] }[] = [
  { symbol: 'SOL', openPrice: ['126100000', '126.1'], closePrice: ['133900000', '133.9'] },
  { symbol: 'BTC', openPrice: ['97000123456', '97000.123456'], closePrice: ['103000654321', '103000.654321'] },
  { symbol: 'ETH', openPrice: ['2910123456', '2910.123456'], closePrice: ['3090654321', '3090.654321'] },
];

export function buildCases(): DecodeCase[] {
  const cases: DecodeCase[] = [];
  function add(name: string, symbol: Symbol, ixName: InstructionName, params: Parameters, expected: DecodedAction): void {
    const input = instruction(ixName, OWNER, symbol, params);
    IxSchema.parse(input);
    DecodedActionSchema.parse(expected);
    cases.push({ name, parameters: { instruction: ixName, symbol, owner: OWNER, params }, input, expected });
  }
  for (const [index, market] of markets.entries()) {
    const { symbol, openPrice, closePrice } = market;
    const account = positionAddress(OWNER, symbol);
    const common = { venue: 'jupiter', market: symbol, side: 'short', settle: 'keeper', account } as const;
    add(`${symbol.toLowerCase()}_short_open`, symbol, INCREASE, {
      sizeUsdDelta: '11000000', collateralTokenDelta: '10000000', side: 'Short',
      priceSlippage: openPrice[0], jupiterMinimumOut: null, counter: String(index * 3),
    }, { ...common, kind: 'perp.open', sizeUsd: '11', collateral: { asset, amount: '10' }, limitPrice: openPrice[1] });
    add(`${symbol.toLowerCase()}_short_full_close`, symbol, DECREASE, {
      collateralUsdDelta: '0', sizeUsdDelta: '0', priceSlippage: closePrice[0],
      jupiterMinimumOut: null, entirePosition: true, counter: String(index * 3 + 1),
    }, { ...common, kind: 'perp.close', limitPrice: closePrice[1] });
    add(`${symbol.toLowerCase()}_short_partial_close`, symbol, DECREASE, {
      collateralUsdDelta: '0', sizeUsdDelta: '2750001', priceSlippage: closePrice[0],
      jupiterMinimumOut: null, entirePosition: false, counter: String(index * 3 + 2),
    }, { ...common, kind: 'perp.close', sizeUsd: '2.750001', limitPrice: closePrice[1] });
  }
  const precision = { venue: 'jupiter', side: 'short', settle: 'keeper' } as const;
  add('btc_short_open_above_2p53', 'BTC', INCREASE, {
    sizeUsdDelta: '9007199254740993', collateralTokenDelta: '9007199254740995', side: 'Short',
    priceSlippage: '97000123456', jupiterMinimumOut: null, counter: '9007199254740993',
  }, { ...precision, kind: 'perp.open', market: 'BTC', account: positionAddress(OWNER, 'BTC'),
    sizeUsd: '9007199254.740993', collateral: { asset, amount: '9007199254.740995' }, limitPrice: '97000.123456' });
  add('eth_short_partial_close_u64_max', 'ETH', DECREASE, {
    collateralUsdDelta: '0', sizeUsdDelta: '18446744073709551615', priceSlippage: '18446744073709551615',
    jupiterMinimumOut: null, entirePosition: false, counter: '18446744073709551615',
  }, { ...precision, kind: 'perp.close', market: 'ETH', account: positionAddress(OWNER, 'ETH'),
    sizeUsd: '18446744073709.551615', limitPrice: '18446744073709.551615' });
  add('sol_short_open_one_micro', 'SOL', INCREASE, {
    sizeUsdDelta: '1', collateralTokenDelta: '1', side: 'Short', priceSlippage: '1',
    jupiterMinimumOut: null, counter: '18446744073709551615',
  }, { ...precision, kind: 'perp.open', market: 'SOL', account: positionAddress(OWNER, 'SOL'),
    sizeUsd: '0.000001', collateral: { asset, amount: '0.000001' }, limitPrice: '0.000001' });
  return cases;
}

export function buildCorpus(): Record<string, string> {
  const cases = buildCases();
  const file: DecodeFile = { format: 'vectors-decode-v1', generatedBy, programId: PROGRAM, cases };
  const content = encode(file);
  // Keep the manifest independent of host paths, wall time and network state.
  const manifest = {
    format: 'vectors-decode-v1', network: 'offline', programId: PROGRAM,
    oracle: { package: '@coral-xyz/anchor', version: '0.32.1',
      idlAccount: publishedIdl.address, slot: publishedIdl.snapshot.slot,
      idlSha256: publishedIdl.idlSha256, accountSha256: publishedIdl.accountSha256,
      recordingSha256: sha256(publishedIdlBytes), snapshotSha256: publishedIdl.snapshot.sha256 },
    coverage: { symbols: Object.keys(CUSTODIES), operations: ['short_open', 'short_full_close', 'short_partial_close'],
      additional: ['above_2p53', 'u64_max', 'one_micro'] },
    files: { 'ix.json': { sha256: sha256(content), bytes: Buffer.byteLength(content), cases: cases.length } },
  };
  // Assert the authority is off curve without ever creating a keypair.
  if (PublicKey.isOnCurve(new PublicKey(OWNER))) throw new Error('Vector owner must be off curve');
  return { 'ix.json': content, 'manifest.json': encode(manifest) };
}
