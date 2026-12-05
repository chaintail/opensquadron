import { DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import type { DecodedAction, Ix, RiskFlag } from '@opensquadron/contracts';
import { ASSET, BTC, DEX, ETH, LP, PROGRAM, VAULT, ata, encode, sha256 } from './oracle.ts';

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const R1_VAULT = '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J';
const RIG = 'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY';
const E0 = 'GAfeHUtPM5cThgLfdQqgM8QWMdJ4RNsgmDYxoZ3hFXTd';
const CP = 'AqfXa9tLXLvSz86CagpJtTo6Zy93fu65cZfdJLkHVpKy';
const LOSER = '9vtoSvrhv5vw7qt6oUdBw835B4pejrmbjWmie3uz2RMh';

export interface Ven04RefreshExpectation {
  mode: 'refresh' | 'forceHaircut' | 'probeBankrupt';
  market: string;
  account: string;
  owner?: string;
}

export interface Ven04CaseContext {
  vault: string | null;
  portfolioOwners: Record<string, string>;
  squadronKeys: string[];
  requireVerifiedOwners: boolean;
}

export interface Ven04Case {
  name: string;
  step: string;
  source: 'squadsVaultMessage' | 'topLevelTransaction';
  instructionIndex: number;
  op: number;
  context: Ven04CaseContext;
  input: Ix;
  expected: DecodedAction;
  expectedFlags: RiskFlag[];
  expectedRefresh?: Ven04RefreshExpectation;
}

export interface Ven04StoredMessageCase {
  name: string;
  step: string;
  transactionIndex: string;
  encoding: 'compact';
  compactHex: string;
  context: Ven04CaseContext;
  expectedActions: DecodedAction[];
  expectedFlags: RiskFlag[];
}

export interface Ven04DecodeFile {
  format: 'vectors-decode-v1';
  generatedBy: string;
  source: 'proof/ven04.json';
  programId: string;
  context: {
    asset: typeof ASSET;
    markets: Record<string, string>;
    r1Vault: string;
    rig: string;
    vaultPortfolio: string;
    counterpartyPortfolio: string;
  };
  storedMessages: Ven04StoredMessageCase[];
  cases: Ven04Case[];
}

const k = (pubkey: string, isSigner: boolean, isWritable: boolean): Ix['keys'][number] => ({ pubkey, isSigner, isWritable });
const unknownAction = (ix: Ix): DecodedAction => ({
  kind: 'unknown',
  programId: ix.programId,
  accounts: ix.keys.map(meta => ({ ...meta })),
  dataHex: Buffer.from(ix.dataB64, 'base64').toString('hex'),
});
const refreshFlag = (r: Ven04RefreshExpectation): RiskFlag => ({
  code: 'UNKNOWN_PROGRAM',
  severity: 'danger',
  enforcement: 'advisory',
  evidence: {
    programId: PROGRAM,
    reason: 'noContractAction',
    op: 'refreshLeg',
    mode: r.mode,
    market: r.market,
    account: r.account,
    ...(r.owner ? { owner: r.owner } : {}),
  },
});

export function buildVen04Cases(): { storedMessages: Ven04StoredMessageCase[]; cases: Ven04Case[] } {
  const vaultAta = ata(R1_VAULT);
  const rigAta = ata(RIG);

  const vtOpenInit: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(E0, true, true), k(R1_VAULT, true, true)],
    dataB64: 'BQ==',
  };
  const vtOpenDeposit: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(E0, true, true), k(R1_VAULT, true, true), k(vaultAta, false, true), k(ASSET.mint, false, false), k(VAULT, false, true), k(TOKEN, false, false)],
    dataB64: 'BsDGLQAAAAAA',
  };
  const vtOpenTrade: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(BTC, false, true), k(CP, false, true), k(RIG, true, false), k(E0, true, true), k(R1_VAULT, true, true)],
    dataB64: 'CwBkAAAAAAAAAKEvy2MKAAAA',
  };
  const vtCloseTrade: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(BTC, false, true), k(CP, false, true), k(RIG, true, false), k(E0, false, true), k(R1_VAULT, true, true)],
    dataB64: 'CwFkAAAAAAAAAFGRk2sKAAAA',
  };
  const vtSettleRefresh: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(BTC, false, true), k(E0, false, true), k(R1_VAULT, true, true)],
    dataB64: 'CgE=',
  };
  const vtExitWithdraw: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(E0, false, true), k(R1_VAULT, true, true), k(vaultAta, false, true), k(ASSET.mint, false, false), k(VAULT, false, true), k(TOKEN, false, false)],
    dataB64: 'B22QLQAAAAAA',
  };
  const vtExitClose: Ix = {
    programId: PROGRAM,
    keys: [k(E0, false, true), k(R1_VAULT, true, true), k(R1_VAULT, true, true)],
    dataB64: 'Ew==',
  };
  const cpSetupInit: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(CP, true, true), k(RIG, true, true)],
    dataB64: 'BQ==',
  };
  const cpSetupDeposit: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(CP, true, true), k(RIG, true, true), k(rigAta, false, true), k(ASSET.mint, false, false), k(VAULT, false, true), k(TOKEN, false, false)],
    dataB64: 'BvB+DgAAAAAA',
  };
  const cpExitWithdraw: Ix = {
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(CP, false, true), k(RIG, true, true), k(rigAta, false, true), k(ASSET.mint, false, false), k(VAULT, false, true), k(TOKEN, false, false)],
    dataB64: 'B3KuDgAAAAAA',
  };
  const cpExitClose: Ix = {
    programId: PROGRAM,
    keys: [k(CP, false, true), k(RIG, true, true), k(RIG, true, true)],
    dataB64: 'Ew==',
  };
  const refreshIx = (account: string): Ix => ({
    programId: PROGRAM,
    keys: [k(DEX, false, true), k(BTC, false, true), k(account, false, true)],
    dataB64: 'CgA=',
  });

  const vaultCtx: Ven04CaseContext = {
    vault: R1_VAULT,
    portfolioOwners: { [CP]: RIG, [E0]: R1_VAULT },
    squadronKeys: [R1_VAULT],
    requireVerifiedOwners: true,
  };
  const cpCtx: Ven04CaseContext = {
    vault: RIG,
    portfolioOwners: { [CP]: RIG },
    squadronKeys: [RIG],
    requireVerifiedOwners: true,
  };

  const vtOpenCreateAccountAction: DecodedAction = {
    kind: 'account.create',
    detail: `Create account ${E0}, 0.00560832 SOL rent, owner ${PROGRAM}`,
  };
  const vtOpenInitAction: DecodedAction = { kind: 'perp.account', venue: 'percolator', op: 'create', account: E0 };
  const vtOpenDepositAction: DecodedAction = {
    kind: 'perp.collateral', venue: 'percolator', direction: 'deposit', asset: ASSET, amount: '3', account: E0,
  };
  const vtOpenTradeAction: DecodedAction = {
    kind: 'perp.open', venue: 'percolator', market: 'BTC', side: 'short',
    sizeBase: '0.0001', limitPrice: '44623.933345', settle: 'sync', account: E0,
    counterparty: { account: CP, side: 'long' },
  };
  const vtCloseTradeAction: DecodedAction = {
    kind: 'perp.close', venue: 'percolator', market: 'BTC', side: 'short',
    sizeBase: '0.0001', limitPrice: '44754.506065', settle: 'sync', account: E0,
    counterparty: { account: CP, side: 'long' },
  };
  const vtSettleMeta: Ven04RefreshExpectation = { mode: 'forceHaircut', market: 'BTC', account: E0, owner: R1_VAULT };
  const vtSettleAction = unknownAction(vtSettleRefresh);
  const vtSettleFlag = refreshFlag(vtSettleMeta);
  const vtExitWithdrawAction: DecodedAction = {
    kind: 'perp.collateral', venue: 'percolator', direction: 'withdraw', asset: ASSET, amount: '2.986093', account: E0,
  };
  const vtExitCloseAction: DecodedAction = { kind: 'perp.account', venue: 'percolator', op: 'close', account: E0, rentRecipient: R1_VAULT };

  const storedMessages: Ven04StoredMessageCase[] = [
    {
      name: 'ven04_msg_vt_open',
      step: 'vt-open-create',
      transactionIndex: '19',
      encoding: 'compact',
      compactHex: '0302050c59787bb642b0abf018f29463fb25caae126a07dfe46fff65451aa8ade70839afe159398a284ec29c39694f24c1372ab543992020e805ea54cfaebdc392c2fc30fe2d8e9ff812a2e9628d56214245e40688d7fd4f4d6f42d7ce6e7cacd6c79a395640308ef2a42308cfae5a845416f61b08e1e74d345d9f42755987e489ccccc1d5e5dc2c02466e9e327102684645602f2cffa40d78f96123565029b2b5afcc1d5064bfe23aed3f182310fedbf7b51f640748f0d4f03d59097e470876d1b14a5b3008baa960df9fa473c8af9c6ef0b1127a403895a9e2f5040dac2559fda0c51192309fb7e6a69ed40946229616f25d36f6be6fb83c242f6cbe7a615d4c94de680000000000000000000000000000000000000000000000000000000000000000c8422a773b5e5fb5ac46e182f1d5825d08a5fb7ea80d3425818cc2490d714188c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d6106ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a904080200013400000000008093550000000000d003000000000000c8422a773b5e5fb5ac46e182f1d5825d08a5fb7ea80d3425818cc2490d71418809030301000100050907030100040a050b090006c0c62d0000000000090603060702010012000b006400000000000000a12fcb630a00000000',
      context: vaultCtx,
      expectedActions: [vtOpenCreateAccountAction, vtOpenInitAction, vtOpenDepositAction, vtOpenTradeAction],
      expectedFlags: [],
    },
    {
      name: 'ven04_msg_vt_close',
      step: 'vt-close-create',
      transactionIndex: '20',
      encoding: 'compact',
      compactHex: '0201040759787bb642b0abf018f29463fb25caae126a07dfe46fff65451aa8ade70839affe2d8e9ff812a2e9628d56214245e40688d7fd4f4d6f42d7ce6e7cacd6c79a395640308ef2a42308cfae5a845416f61b08e1e74d345d9f42755987e489ccccc13008baa960df9fa473c8af9c6ef0b1127a403895a9e2f5040dac2559fda0c51192309fb7e6a69ed40946229616f25d36f6be6fb83c242f6cbe7a615d4c94de68e159398a284ec29c39694f24c1372ab543992020e805ea54cfaebdc392c2fc30c8422a773b5e5fb5ac46e182f1d5825d08a5fb7ea80d3425818cc2490d71418801060602030401050012000b0164000000000000005191936b0a00000000',
      context: vaultCtx,
      expectedActions: [vtCloseTradeAction],
      expectedFlags: [],
    },
    {
      name: 'ven04_msg_vt_settle',
      step: 'vt-settle-create',
      transactionIndex: '21',
      encoding: 'compact',
      compactHex: '0101030559787bb642b0abf018f29463fb25caae126a07dfe46fff65451aa8ade70839af5640308ef2a42308cfae5a845416f61b08e1e74d345d9f42755987e489ccccc13008baa960df9fa473c8af9c6ef0b1127a403895a9e2f5040dac2559fda0c511e159398a284ec29c39694f24c1372ab543992020e805ea54cfaebdc392c2fc30c8422a773b5e5fb5ac46e182f1d5825d08a5fb7ea80d3425818cc2490d7141880104040102030002000a0100',
      context: vaultCtx,
      expectedActions: [vtSettleAction],
      expectedFlags: [vtSettleFlag],
    },
    {
      name: 'ven04_msg_vt_exit',
      step: 'vt-exit-create',
      transactionIndex: '22',
      encoding: 'compact',
      compactHex: '0101040859787bb642b0abf018f29463fb25caae126a07dfe46fff65451aa8ade70839af5640308ef2a42308cfae5a845416f61b08e1e74d345d9f42755987e489ccccc1e159398a284ec29c39694f24c1372ab543992020e805ea54cfaebdc392c2fc30d5e5dc2c02466e9e327102684645602f2cffa40d78f96123565029b2b5afcc1d5064bfe23aed3f182310fedbf7b51f640748f0d4f03d59097e470876d1b14a5bc8422a773b5e5fb5ac46e182f1d5825d08a5fb7ea80d3425818cc2490d714188c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d6106ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9020507010200030604070900076d902d0000000000050302000001001300',
      context: vaultCtx,
      expectedActions: [vtExitWithdrawAction, vtExitCloseAction],
      expectedFlags: [],
    },
  ];

  const refreshCase = (name: string, step: string, instructionIndex: number, account: string): Ven04Case => {
    const input = refreshIx(account);
    const meta: Ven04RefreshExpectation = { mode: 'refresh', market: 'BTC', account };
    return {
      name,
      step,
      source: 'topLevelTransaction',
      instructionIndex,
      op: 10,
      context: vaultCtx,
      input,
      expected: unknownAction(input),
      expectedFlags: [refreshFlag(meta)],
      expectedRefresh: meta,
    };
  };

  const cases: Ven04Case[] = [
    {
      name: 'ven04_vt_open_init_portfolio',
      step: 'vt-open-create',
      source: 'squadsVaultMessage',
      instructionIndex: 1,
      op: 5,
      context: vaultCtx,
      input: vtOpenInit,
      expected: vtOpenInitAction,
      expectedFlags: [],
    },
    {
      name: 'ven04_vt_open_deposit_collateral',
      step: 'vt-open-create',
      source: 'squadsVaultMessage',
      instructionIndex: 2,
      op: 6,
      context: vaultCtx,
      input: vtOpenDeposit,
      expected: vtOpenDepositAction,
      expectedFlags: [],
    },
    {
      name: 'ven04_vt_open_bilateral_short',
      step: 'vt-open-create',
      source: 'squadsVaultMessage',
      instructionIndex: 3,
      op: 11,
      context: vaultCtx,
      input: vtOpenTrade,
      expected: vtOpenTradeAction,
      expectedFlags: [],
    },
    {
      name: 'ven04_vt_close_bilateral_short',
      step: 'vt-close-create',
      source: 'squadsVaultMessage',
      instructionIndex: 0,
      op: 11,
      context: vaultCtx,
      input: vtCloseTrade,
      expected: vtCloseTradeAction,
      expectedFlags: [],
    },
    {
      name: 'ven04_vt_settle_refresh_force_haircut',
      step: 'vt-settle-create',
      source: 'squadsVaultMessage',
      instructionIndex: 0,
      op: 10,
      context: vaultCtx,
      input: vtSettleRefresh,
      expected: vtSettleAction,
      expectedFlags: [vtSettleFlag],
      expectedRefresh: vtSettleMeta,
    },
    {
      name: 'ven04_vt_exit_withdraw_collateral',
      step: 'vt-exit-create',
      source: 'squadsVaultMessage',
      instructionIndex: 0,
      op: 7,
      context: vaultCtx,
      input: vtExitWithdraw,
      expected: vtExitWithdrawAction,
      expectedFlags: [],
    },
    {
      name: 'ven04_vt_exit_close_account',
      step: 'vt-exit-create',
      source: 'squadsVaultMessage',
      instructionIndex: 1,
      op: 19,
      context: vaultCtx,
      input: vtExitClose,
      expected: vtExitCloseAction,
      expectedFlags: [],
    },
    {
      name: 'ven04_cp_setup_init_portfolio',
      step: 'cp-setup',
      source: 'topLevelTransaction',
      instructionIndex: 3,
      op: 5,
      context: cpCtx,
      input: cpSetupInit,
      expected: { kind: 'perp.account', venue: 'percolator', op: 'create', account: CP },
      expectedFlags: [],
    },
    {
      name: 'ven04_cp_setup_deposit_collateral',
      step: 'cp-setup',
      source: 'topLevelTransaction',
      instructionIndex: 4,
      op: 6,
      context: cpCtx,
      input: cpSetupDeposit,
      expected: { kind: 'perp.collateral', venue: 'percolator', direction: 'deposit', asset: ASSET, amount: '0.95', account: CP },
      expectedFlags: [],
    },
    {
      name: 'ven04_cp_exit_withdraw_collateral',
      step: 'cp-exit',
      source: 'topLevelTransaction',
      instructionIndex: 2,
      op: 7,
      context: cpCtx,
      input: cpExitWithdraw,
      expected: { kind: 'perp.collateral', venue: 'percolator', direction: 'withdraw', asset: ASSET, amount: '0.962162', account: CP },
      expectedFlags: [],
    },
    {
      name: 'ven04_cp_exit_close_account',
      step: 'cp-exit',
      source: 'topLevelTransaction',
      instructionIndex: 3,
      op: 19,
      context: cpCtx,
      input: cpExitClose,
      expected: { kind: 'perp.account', venue: 'percolator', op: 'close', account: CP, rentRecipient: RIG },
      expectedFlags: [],
    },
    refreshCase('ven04_vt_open_execute_refresh_lp', 'vt-open-execute', 2, LP),
    refreshCase('ven04_vt_close_execute_refresh_cp', 'vt-close-execute', 2, CP),
    refreshCase('ven04_e0_pre_exit_refresh', 'e0-pre-exit-refresh', 2, E0),
    refreshCase('ven04_e0_realize_pnl_crank_loser', 'e0-realize-pnl-crank', 2, LOSER),
  ];

  for (const m of storedMessages) {
    for (const action of m.expectedActions) DecodedActionSchema.parse(action);
    for (const flag of m.expectedFlags) RiskFlagSchema.parse(flag);
  }
  for (const c of cases) {
    IxSchema.parse(c.input);
    DecodedActionSchema.parse(c.expected);
    for (const flag of c.expectedFlags) RiskFlagSchema.parse(flag);
  }
  return { storedMessages, cases };
}

export function buildVen04Corpus(): { bytes: string; cases: number; sha256: string; byteLength: number } {
  const { storedMessages, cases } = buildVen04Cases();
  const document: Ven04DecodeFile = {
    format: 'vectors-decode-v1',
    generatedBy: 'proof/ven04.json mainnet R1 bilateral Squads proof (compiled message corpus)',
    source: 'proof/ven04.json',
    programId: PROGRAM,
    context: {
      asset: ASSET,
      markets: { [BTC]: 'BTC', [ETH]: 'ETH' },
      r1Vault: R1_VAULT,
      rig: RIG,
      vaultPortfolio: E0,
      counterpartyPortfolio: CP,
    },
    storedMessages,
    cases,
  };
  const bytes = encode(document);
  return { bytes, cases: cases.length, sha256: sha256(bytes), byteLength: Buffer.byteLength(bytes) };
}
