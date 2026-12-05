import { PublicKey } from '@solana/web3.js';
import type { DecodedAction, Ix, RiskFlag } from '@opensquadron/contracts';
import { DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import {
  ASSET, BTC, COUNTERPARTY, CTX, DEX, ETH, FEED, LP, MATCHER, OTHER_OWNER, OWNER, PORTFOLIO,
  PROGRAM, VAULT, address, ata, encode, instruction, provenance, sha256,
} from './oracle.ts';
import type { Leg, Parameters } from './oracle.ts';
import { buildVen04Corpus } from './ven04.ts';

export const EPHEMERAL_SIGNER = PublicKey.findProgramAddressSync(
  [Buffer.from('F-12:ephemeral-0')],
  new PublicKey(PROGRAM),
)[0].toBase58();
export const UNRELATED_VAULT = PublicKey.findProgramAddressSync(
  [Buffer.from('F-12:unrelated-vault')],
  new PublicKey(PROGRAM),
)[0].toBase58();

export interface PercolatorCaseContext {
  vault: string | null;
  portfolioOwners: Record<string, string>;
  squadronKeys: string[];
  requireVerifiedOwners: boolean;
}

export interface DecodeCase {
  name: string;
  parameters: Parameters & { builder: string };
  context: PercolatorCaseContext;
  input: Ix;
  expected: DecodedAction;
  expectedFlags: RiskFlag[];
}
export interface DecodeFile {
  format: 'vectors-decode-v1';
  generatedBy: string;
  programId: string;
  context: { asset: typeof ASSET; markets: Record<string, string> };
  cases: DecodeCase[];
}

const unknownFlag = (reason: string, extra: Record<string, string> = {}): RiskFlag => ({
  code: 'UNKNOWN_PROGRAM',
  severity: 'danger',
  enforcement: 'advisory',
  evidence: { programId: PROGRAM, reason, ...extra },
});

export function buildCases(): DecodeCase[] {
  const cases: DecodeCase[] = [];
  const defaultCtx: PercolatorCaseContext = {
    vault: OWNER,
    portfolioOwners: { [PORTFOLIO]: OWNER },
    squadronKeys: [OWNER],
    requireVerifiedOwners: true,
  };
  const bilateralLongCtx: PercolatorCaseContext = {
    vault: OWNER,
    portfolioOwners: { [PORTFOLIO]: OWNER, [COUNTERPARTY]: OTHER_OWNER },
    squadronKeys: [OWNER],
    requireVerifiedOwners: true,
  };

  const add = (
    name: string,
    p: Parameters,
    expected: DecodedAction | 'unknown',
    context: PercolatorCaseContext = defaultCtx,
    expectedFlags: RiskFlag[] = expected === 'unknown' ? [unknownFlag('unsupportedOrMalformedInstruction')] : [],
  ): void => {
    const { builder, ix } = instruction(p);
    // Unknown is the contract's lossless envelope, not a semantic decode.
    const action: DecodedAction = expected === 'unknown'
      ? { kind: 'unknown', programId: PROGRAM, accounts: ix.keys, dataHex: Buffer.from(ix.dataB64, 'base64').toString('hex') }
      : expected;
    IxSchema.parse(ix);
    DecodedActionSchema.parse(action);
    for (const flag of expectedFlags) RiskFlagSchema.parse(flag);
    cases.push({ name, parameters: { ...p, builder }, context, input: ix, expected: action, expectedFlags });
  };

  add('init_portfolio', { op: 5, dex: DEX, portfolio: PORTFOLIO, owner: OWNER },
    { kind: 'perp.account', venue: 'percolator', op: 'create', account: PORTFOLIO });
  const collateral = { dex: DEX, portfolio: PORTFOLIO, authority: OWNER, tokenAccount: ata(OWNER), mint: ASSET.mint, vault: VAULT };
  // Display values are authored alongside raw builder arguments; no production decoder is involved.
  for (const [suffix, raw, display] of [
    ['three_usdc', '3000000', '3'], ['one_micro', '1', '0.000001'],
    ['above_2p53', '9007199254740993', '9007199254.740993'],
    ['u64_max', '18446744073709551615', '18446744073709.551615'],
  ]) {
    for (const op of [6, 7] as const) {
      add(`${op === 6 ? 'deposit' : 'withdraw'}_${suffix}`, { ...collateral, op, amount: raw! },
        { kind: 'perp.collateral', venue: 'percolator', direction: op === 6 ? 'deposit' : 'withdraw',
          account: PORTFOLIO, asset: ASSET, amount: display! });
    }
  }
  add('deposit_from_other_owner', { ...collateral, op: 6, authority: OTHER_OWNER, tokenAccount: ata(OTHER_OWNER), amount: '1000000' },
    { kind: 'perp.collateral', venue: 'percolator', direction: 'deposit', account: PORTFOLIO, asset: ASSET, amount: '1' });

  for (const [flag, name, mode] of [
    [0, 'refresh_permissionless', 'refresh'],
    [1, 'refresh_force_haircut', 'forceHaircut'],
    [2, 'refresh_bankruptcy_probe', 'probeBankrupt'],
  ] as const) {
    add(
      name,
      { op: 10, dex: DEX, market: BTC, portfolio: PORTFOLIO, flag, ...(flag === 1 ? { owner: OWNER } : {}) },
      'unknown',
      defaultCtx,
      [unknownFlag('noContractAction', {
        op: 'refreshLeg',
        mode,
        market: 'BTC',
        account: PORTFOLIO,
        ...(flag === 1 ? { owner: OWNER } : {}),
      })],
    );
  }

  const bilateral = { dex: DEX, market: BTC, longPortfolio: PORTFOLIO, longOwner: OWNER, shortPortfolio: COUNTERPARTY, shortOwner: OTHER_OWNER };
  for (const mode of [0, 1] as const) {
    add(
      `bilateral_${mode === 0 ? 'open' : 'close'}`,
      { ...bilateral, op: 11, mode, qty: '100', execPrice: '50684100000' },
      {
        kind: mode === 0 ? 'perp.open' : 'perp.close',
        venue: 'percolator',
        market: 'BTC',
        side: 'long',
        sizeBase: '0.0001',
        limitPrice: '50684.1',
        settle: 'sync',
        account: PORTFOLIO,
        counterparty: { account: COUNTERPARTY, side: 'short' },
      },
      bilateralLongCtx,
    );
  }
  add(
    'bilateral_precision',
    { ...bilateral, op: 11, mode: 0, qty: '9007199254740993', execPrice: '18446744073709551615' },
    {
      kind: 'perp.open',
      venue: 'percolator',
      market: 'BTC',
      side: 'long',
      sizeBase: '9007199254.740993',
      limitPrice: '18446744073709.551615',
      settle: 'sync',
      account: PORTFOLIO,
      counterparty: { account: COUNTERPARTY, side: 'short' },
    },
    bilateralLongCtx,
  );
  // An omitted execPrice means at-mark: the fixed instruction cannot supply that price.
  add('bilateral_at_mark', { ...bilateral, op: 11, mode: 0, qty: '100' }, 'unknown', bilateralLongCtx);

  // Ruling (b) bilateral perspective and refusal cases (AND-04).
  add(
    'bilateral_open_short_vault',
    {
      dex: DEX,
      market: BTC,
      longPortfolio: COUNTERPARTY,
      longOwner: OTHER_OWNER,
      shortPortfolio: PORTFOLIO,
      shortOwner: OWNER,
      op: 11,
      mode: 0,
      qty: '100',
      execPrice: '50684100000',
    },
    {
      kind: 'perp.open',
      venue: 'percolator',
      market: 'BTC',
      side: 'short',
      sizeBase: '0.0001',
      limitPrice: '50684.1',
      settle: 'sync',
      account: PORTFOLIO,
      counterparty: { account: COUNTERPARTY, side: 'long' },
    },
    {
      vault: OWNER,
      portfolioOwners: { [COUNTERPARTY]: OTHER_OWNER, [PORTFOLIO]: OWNER },
      squadronKeys: [OWNER],
      requireVerifiedOwners: true,
    },
  );
  add(
    'bilateral_vault_both_legs',
    {
      dex: DEX,
      market: BTC,
      longPortfolio: PORTFOLIO,
      longOwner: OWNER,
      shortPortfolio: COUNTERPARTY,
      shortOwner: OWNER,
      op: 11,
      mode: 0,
      qty: '100',
      execPrice: '50684100000',
    },
    'unknown',
    {
      vault: OWNER,
      portfolioOwners: { [PORTFOLIO]: OWNER, [COUNTERPARTY]: OWNER },
      squadronKeys: [OWNER],
      requireVerifiedOwners: true,
    },
    [unknownFlag('bilateralVaultOwnsBothLegs')],
  );
  add(
    'bilateral_vault_neither_leg',
    { ...bilateral, op: 11, mode: 0, qty: '100', execPrice: '50684100000' },
    'unknown',
    {
      vault: UNRELATED_VAULT,
      portfolioOwners: { [PORTFOLIO]: OWNER, [COUNTERPARTY]: OTHER_OWNER },
      squadronKeys: [UNRELATED_VAULT],
      requireVerifiedOwners: true,
    },
    [unknownFlag('bilateralVaultOwnsNeitherLeg')],
  );
  add(
    'bilateral_squadron_counterparty',
    {
      dex: DEX,
      market: BTC,
      longPortfolio: COUNTERPARTY,
      longOwner: EPHEMERAL_SIGNER,
      shortPortfolio: PORTFOLIO,
      shortOwner: OWNER,
      op: 11,
      mode: 0,
      qty: '100',
      execPrice: '50684100000',
    },
    'unknown',
    {
      vault: OWNER,
      portfolioOwners: { [COUNTERPARTY]: EPHEMERAL_SIGNER, [PORTFOLIO]: OWNER },
      squadronKeys: [OWNER, EPHEMERAL_SIGNER],
      requireVerifiedOwners: true,
    },
    [unknownFlag('bilateralSquadronCounterparty')],
  );
  add(
    'bilateral_owner_unverified',
    { ...bilateral, op: 11, mode: 0, qty: '100', execPrice: '50684100000' },
    'unknown',
    {
      vault: OWNER,
      portfolioOwners: {},
      squadronKeys: [OWNER],
      requireVerifiedOwners: true,
    },
    [unknownFlag('bilateralOwnerUnverified')],
  );

  // Ruling (b) close rent recipient checks (AND-05).
  add(
    'close_to_owner',
    { op: 19, account: PORTFOLIO, authority: OWNER, destination: OWNER },
    { kind: 'perp.account', venue: 'percolator', op: 'close', account: PORTFOLIO, rentRecipient: OWNER },
    defaultCtx,
  );
  add(
    'close_to_other_recipient',
    { op: 19, account: PORTFOLIO, authority: OWNER, destination: address('rent-recipient') },
    'unknown',
    defaultCtx,
    [unknownFlag('closeRentRecipientNotVault')],
  );

  const matcher = { dex: DEX, takerPortfolio: PORTFOLIO, taker: OWNER, lpPortfolio: LP, matcherProgram: MATCHER, matcherCtx: CTX };
  const leg: Leg = { market: BTC, mode: 0, takerIsLong: false, maxQty: '100', limitPrice: '49670418000' };
  for (const mode of [0, 1] as const) {
    for (const takerIsLong of [false, true]) {
      add(`matcher_${mode === 0 ? 'open' : 'close'}_${takerIsLong ? 'long' : 'short'}`,
        { ...matcher, op: 23, legs: [{ ...leg, mode, takerIsLong }], extraAccounts: [FEED, ETH] },
        { kind: mode === 0 ? 'perp.open' : 'perp.close', venue: 'percolator', market: 'BTC',
          side: takerIsLong ? 'long' : 'short', sizeBase: '0.0001', limitPrice: '49670.418', settle: 'sync', account: PORTFOLIO });
    }
  }
  add('matcher_eth_precision', { ...matcher, op: 23, legs: [{ market: ETH, mode: 0, takerIsLong: true,
    maxQty: '18446744073709551615', limitPrice: '9007199254740993' }] },
  { kind: 'perp.open', venue: 'percolator', market: 'ETH', side: 'long', sizeBase: '18446744073709.551615',
    limitPrice: '9007199254.740993', settle: 'sync', account: PORTFOLIO });
  for (const takerIsLong of [false, true]) {
    add(`matcher_netted_${takerIsLong ? 'buy' : 'sell'}`, { ...matcher, op: 23, legs: [{ ...leg, mode: 4, takerIsLong }] }, 'unknown');
  }
  // The contract has one action per venue instruction; a basket cannot be collapsed to its first leg.
  add('matcher_two_leg_basket', { ...matcher, op: 23, legs: [leg,
    { market: ETH, mode: 0, takerIsLong: true, maxQty: '50000', limitPrice: '1600000000' }] }, 'unknown');
  add('matcher_no_limit', { ...matcher, op: 23, legs: [{ market: BTC, mode: 0, takerIsLong: false, maxQty: '100' }] }, 'unknown');
  return cases;
}

export function buildCorpus(): Record<string, string> {
  const cases = buildCases();
  const document: DecodeFile = {
    format: 'vectors-decode-v1',
    generatedBy: 'percolator-cli@dc6bdde vendored instruction builders',
    programId: PROGRAM,
    context: { asset: ASSET, markets: { [BTC]: 'BTC', [ETH]: 'ETH' } },
    cases,
  };
  const bytes = encode(document);
  const ven04 = buildVen04Corpus();
  const manifest = {
    format: document.format,
    network: 'offline',
    programId: PROGRAM,
    oracle: provenance(),
    coverage: { ops: [5, 6, 7, 10, 11, 19, 23], cases: cases.length + ven04.cases },
    files: {
      'ix.json': { sha256: sha256(bytes), bytes: Buffer.byteLength(bytes), cases: cases.length },
      'ven04.json': { sha256: ven04.sha256, bytes: ven04.byteLength, cases: ven04.cases },
    },
  };
  return { 'ix.json': bytes, 'ven04.json': ven04.bytes, 'manifest.json': encode(manifest) };
}
