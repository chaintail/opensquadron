import type { Address, DecodedAction, Ix, RiskFlag } from '@opensquadron/contracts';
import { DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import {
  CANONICAL_MINT,
  EMBER_PROGRAM,
  EMBER_STATE,
  ETERNAL_PROGRAM,
  USDC_ASSET,
  encode,
  formatUnsignedDecimal,
  kitOracleToIx,
  oracle,
  oracleBytes,
  sha256,
} from './oracle.ts';
import type { SdkOracleEntry } from './oracle.ts';
import { buildVen07Corpus } from './ven07.ts';

export interface PhoenixDecodeCase {
  readonly name: string;
  readonly parameters: Record<string, unknown> & { readonly builder: string };
  readonly input: Ix;
  readonly expected: DecodedAction;
  readonly expectedFlags: RiskFlag[];
}

export interface PhoenixDecodeFile {
  readonly format: 'vectors-decode-v1';
  readonly generatedBy: string;
  readonly programId: Address;
  readonly emberProgramId: Address;
  readonly emberState: Address;
  readonly context: {
    readonly asset: typeof USDC_ASSET;
    readonly canonicalMint: Address;
    readonly traderPda: Address;
    readonly markets: Record<string, { readonly address: Address; readonly tickSize: string; readonly baseLotDecimals: number }>;
  };
  readonly cases: PhoenixDecodeCase[];
}

export interface PhoenixSequenceCase {
  readonly name: string;
  readonly description: string;
  readonly inputs: Ix[];
  readonly expectedActions: DecodedAction[];
  readonly expectedFlags: RiskFlag[];
}

export interface PhoenixSequenceFile {
  readonly format: 'vectors-decode-sequence-v1';
  readonly generatedBy: string;
  readonly emberState: Address;
  readonly canonicalMint: Address;
  readonly cases: PhoenixSequenceCase[];
}

const MARKET_TERMS: Record<'SOL' | 'BTC' | 'ETH', { address: Address; tickSize: bigint; baseLotDecimals: number }> = {
  SOL: { address: '71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2', tickSize: 100n, baseLotDecimals: 2 },
  BTC: { address: 'AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7', tickSize: 100n, baseLotDecimals: 4 },
  ETH: { address: '9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88', tickSize: 100n, baseLotDecimals: 3 },
};

function unknownAction(ix: Ix, dataHex: string): DecodedAction {
  return {
    kind: 'unknown',
    programId: ix.programId,
    accounts: ix.keys.map((k) => ({ ...k })),
    dataHex,
  };
}

function unknownFlag(programId: Address): RiskFlag {
  return {
    code: 'UNKNOWN_PROGRAM',
    severity: 'danger',
    enforcement: 'advisory',
    evidence: {
      programId,
      reason: 'unsupportedOrMalformedInstruction',
    },
  };
}

function delegateFlag(account: Address, delegate: Address, amount: string): RiskFlag {
  return {
    code: 'TOKEN_DELEGATE_OR_CLOSE',
    severity: 'danger',
    enforcement: 'advisory',
    evidence: { account, delegate, amount },
  };
}

/** Authors each case's expected action directly from the SDK builder's parameters, never from our decoder. */
function expectedFromParams(entry: SdkOracleEntry, ix: Ix): { expected: DecodedAction; expectedFlags: RiskFlag[] } {
  const p = entry.params;
  const traderPda = oracle.pdas.traderPda;

  switch (entry.builder) {
    case 'buildCreateAssociatedTokenAccountIdempotentSync':
      return {
        expected: {
          kind: 'token.account.create',
          detail: `Associated token account for ${String(p.mint)} owned by ${String(p.owner)}`,
        },
        expectedFlags: [],
      };

    case 'buildEmberDepositIxResolved':
    case 'buildDepositFundsIx':
      return {
        expected: {
          kind: 'perp.collateral',
          venue: 'phoenix',
          direction: 'deposit',
          asset: USDC_ASSET,
          amount: formatUnsignedDecimal(String(p.amount), 6),
          account: traderPda,
        },
        expectedFlags: [],
      };

    case 'buildWithdrawFundsIx':
      return {
        expected: {
          kind: 'perp.collateral',
          venue: 'phoenix',
          direction: 'withdraw',
          asset: USDC_ASSET,
          amount: formatUnsignedDecimal(String(p.amount), 6),
          account: traderPda,
        },
        expectedFlags: [],
      };

    case 'buildEmberWithdrawIxResolved':
      if (p.amount === null) {
        return {
          expected: unknownAction(ix, entry.kitInstruction.dataHex),
          expectedFlags: [unknownFlag(ix.programId)],
        };
      }
      return {
        expected: {
          kind: 'perp.collateral',
          venue: 'phoenix',
          direction: 'withdraw',
          asset: USDC_ASSET,
          amount: formatUnsignedDecimal(String(p.amount), 6),
          account: traderPda,
        },
        expectedFlags: [],
      };

    case 'buildSplTokenApprove': {
      const tokenAccount = String(p.tokenAccount);
      const delegate = String(p.delegate);
      const amount = String(p.amount);
      if (delegate === EMBER_STATE && tokenAccount === oracle.pdas.vaultPhxAta) {
        return {
          expected: {
            kind: 'perp.collateral',
            venue: 'phoenix',
            direction: 'withdraw',
            asset: USDC_ASSET,
            amount: formatUnsignedDecimal(amount, 6),
            account: traderPda,
          },
          expectedFlags: [],
        };
      }
      return {
        expected: {
          kind: 'token.authority',
          op: 'approve',
          account: tokenAccount,
          to: delegate,
        },
        expectedFlags: [delegateFlag(tokenAccount, delegate, amount)],
      };
    }

    case 'buildPlaceMarketOrderIx': {
      if (p.priceInTicks === null) {
        return {
          expected: unknownAction(ix, entry.kitInstruction.dataHex),
          expectedFlags: [unknownFlag(ix.programId)],
        };
      }
      const symbol = p.symbol as 'SOL' | 'BTC' | 'ETH';
      const terms = MARKET_TERMS[symbol];
      const reduceOnly = p.orderFlags === 'ReduceOnly';
      const isBid = p.side === 'Bid';
      const side = reduceOnly ? (isBid ? 'short' : 'long') : (isBid ? 'long' : 'short');
      const limitPrice = formatUnsignedDecimal(
        (BigInt(String(p.priceInTicks)) * terms.tickSize).toString(),
        6 - terms.baseLotDecimals,
      );
      return {
        expected: {
          kind: reduceOnly ? 'perp.close' : 'perp.open',
          venue: 'phoenix',
          market: symbol,
          side,
          sizeBase: formatUnsignedDecimal(String(p.numBaseLots), terms.baseLotDecimals),
          limitPrice,
          settle: 'sync',
          account: traderPda,
        },
        expectedFlags: [],
      };
    }

    case 'buildRegisterTraderIx':
      return {
        expected: unknownAction(ix, entry.kitInstruction.dataHex),
        expectedFlags: [unknownFlag(ix.programId)],
      };

    default:
      throw new Error(`Unhandled oracle builder ${entry.builder}`);
  }
}

export function buildSingleCases(): PhoenixDecodeCase[] {
  return oracle.entries.map((entry): PhoenixDecodeCase => {
    const input = kitOracleToIx(entry.kitInstruction);
    const { expected, expectedFlags } = expectedFromParams(entry, input);
    IxSchema.parse(input);
    DecodedActionSchema.parse(expected);
    for (const flag of expectedFlags) RiskFlagSchema.parse(flag);
    return {
      name: entry.name,
      parameters: { ...entry.params, builder: entry.builder },
      input,
      expected,
      expectedFlags,
    };
  });
}

export function buildSequenceCases(): PhoenixSequenceCase[] {
  const byName = new Map(oracle.entries.map((e) => [e.name, e]));
  const ixOf = (name: string): Ix => {
    const e = byName.get(name);
    if (!e) throw new Error(`Missing oracle entry ${name}`);
    const ix = kitOracleToIx(e.kitInstruction);
    IxSchema.parse(ix);
    return ix;
  };
  const traderPda = oracle.pdas.traderPda;
  const withdrawAction = (amount: string): DecodedAction => ({
    kind: 'perp.collateral',
    venue: 'phoenix',
    direction: 'withdraw',
    asset: USDC_ASSET,
    amount,
    account: traderPda,
  });
  const depositAction = (amount: string): DecodedAction => ({
    kind: 'perp.collateral',
    venue: 'phoenix',
    direction: 'deposit',
    asset: USDC_ASSET,
    amount,
    account: traderPda,
  });

  const cases: PhoenixSequenceCase[] = [
    {
      name: 'withdraw_with_pinned_ember_approval',
      description: 'Approval to pinned Ember state on Phoenix-token ATA collapses into perp.collateral withdraw with no flags',
      inputs: [ixOf('approve_ember_state_x1b'), ixOf('withdraw_funds_x1b'), ixOf('ember_withdraw_x1b')],
      expectedActions: [withdrawAction('5.001468')],
      expectedFlags: [],
    },
    {
      name: 'withdraw_with_other_delegate_raises_flag',
      description: 'Approval to any delegate other than pinned Ember state raises TOKEN_DELEGATE_OR_CLOSE',
      inputs: [ixOf('approve_other_delegate'), ixOf('withdraw_funds_x1b'), ixOf('ember_withdraw_x1b')],
      expectedActions: [
        {
          kind: 'token.authority',
          op: 'approve',
          account: oracle.pdas.vaultPhxAta,
          to: String(byName.get('approve_other_delegate')!.params.delegate),
        },
        withdrawAction('5.001468'),
        withdrawAction('5.001468'),
      ],
      expectedFlags: [
        delegateFlag(oracle.pdas.vaultPhxAta, String(byName.get('approve_other_delegate')!.params.delegate), '5001468'),
      ],
    },
    {
      name: 'withdraw_approving_usdc_ata_raises_flag',
      description: 'Approval on the vault USDC ATA instead of the Phoenix-token ATA raises TOKEN_DELEGATE_OR_CLOSE even when delegate is Ember state',
      inputs: [ixOf('approve_wrong_token_account'), ixOf('withdraw_funds_x1b'), ixOf('ember_withdraw_x1b')],
      expectedActions: [
        {
          kind: 'token.authority',
          op: 'approve',
          account: oracle.pdas.vaultUsdcAta,
          to: EMBER_STATE,
        },
        withdrawAction('5.001468'),
        withdrawAction('5.001468'),
      ],
      expectedFlags: [delegateFlag(oracle.pdas.vaultUsdcAta, EMBER_STATE, '5001468')],
    },
    {
      name: 'withdraw_with_excess_approval_raises_flag',
      description: 'Approval exceeding EmberWithdraw amount leaves dangling delegation and raises TOKEN_DELEGATE_OR_CLOSE',
      inputs: [ixOf('approve_ember_state_u64_max'), ixOf('withdraw_funds_x1b'), ixOf('ember_withdraw_x1b')],
      expectedActions: [
        {
          kind: 'token.authority',
          op: 'approve',
          account: oracle.pdas.vaultPhxAta,
          to: EMBER_STATE,
        },
        withdrawAction('5.001468'),
        withdrawAction('5.001468'),
      ],
      expectedFlags: [delegateFlag(oracle.pdas.vaultPhxAta, EMBER_STATE, '18446744073709551615')],
    },
    {
      name: 'standalone_ember_approval_raises_flag',
      description: 'Approval to Ember state outside a WithdrawFunds + EmberWithdraw sequence raises TOKEN_DELEGATE_OR_CLOSE',
      inputs: [ixOf('approve_ember_state_x1b')],
      expectedActions: [
        {
          kind: 'token.authority',
          op: 'approve',
          account: oracle.pdas.vaultPhxAta,
          to: EMBER_STATE,
        },
      ],
      expectedFlags: [delegateFlag(oracle.pdas.vaultPhxAta, EMBER_STATE, '5001468')],
    },
    {
      name: 'deposit_with_phoenix_ata_and_ember',
      description: 'Idempotent Phoenix-token ATA creation plus EmberDeposit and DepositFunds decodes cleanly with no flags',
      inputs: [ixOf('create_phoenix_ata'), ixOf('ember_deposit_five_usdc'), ixOf('deposit_funds_five_usdc')],
      expectedActions: [
        {
          kind: 'token.account.create',
          detail: `Associated token account for ${CANONICAL_MINT} owned by ${String(byName.get('create_phoenix_ata')!.params.owner)}`,
        },
        depositAction('5'),
      ],
      expectedFlags: [],
    },
  ];

  for (const c of cases) {
    for (const a of c.expectedActions) DecodedActionSchema.parse(a);
    for (const f of c.expectedFlags) RiskFlagSchema.parse(f);
  }
  return cases;
}

export function buildCorpus(): Record<string, string> {
  const singleCases = buildSingleCases();
  const sequenceCases = buildSequenceCases();
  const generatedBy = `${oracle.sdk.package}@${oracle.sdk.version} (@solana/kit@${oracle.sdk.kitVersion}) recorded instruction oracle`;

  const ixDoc: PhoenixDecodeFile = {
    format: 'vectors-decode-v1',
    generatedBy,
    programId: ETERNAL_PROGRAM,
    emberProgramId: EMBER_PROGRAM,
    emberState: EMBER_STATE,
    context: {
      asset: USDC_ASSET,
      canonicalMint: CANONICAL_MINT,
      traderPda: oracle.pdas.traderPda,
      markets: {
        SOL: { address: MARKET_TERMS.SOL.address, tickSize: MARKET_TERMS.SOL.tickSize.toString(), baseLotDecimals: MARKET_TERMS.SOL.baseLotDecimals },
        BTC: { address: MARKET_TERMS.BTC.address, tickSize: MARKET_TERMS.BTC.tickSize.toString(), baseLotDecimals: MARKET_TERMS.BTC.baseLotDecimals },
        ETH: { address: MARKET_TERMS.ETH.address, tickSize: MARKET_TERMS.ETH.tickSize.toString(), baseLotDecimals: MARKET_TERMS.ETH.baseLotDecimals },
      },
    },
    cases: singleCases,
  };

  const seqDoc: PhoenixSequenceFile = {
    format: 'vectors-decode-sequence-v1',
    generatedBy,
    emberState: EMBER_STATE,
    canonicalMint: CANONICAL_MINT,
    cases: sequenceCases,
  };

  const ixText = encode(ixDoc);
  const seqText = encode(seqDoc);
  const ven07 = buildVen07Corpus();
  const manifest = {
    format: ixDoc.format,
    network: 'offline',
    programId: ETERNAL_PROGRAM,
    emberProgramId: EMBER_PROGRAM,
    emberState: EMBER_STATE,
    oracle: {
      package: oracle.sdk.package,
      version: oracle.sdk.version,
      integrity: oracle.sdk.integrity,
      kitVersion: oracle.sdk.kitVersion,
      kitIntegrity: oracle.sdk.kitIntegrity,
      fixtureSha256: sha256(oracleBytes),
      mainnetProofCrossCheck: oracle.mainnetProofCrossCheck,
    },
    coverage: {
      symbols: ['SOL', 'BTC', 'ETH'],
      instructions: [
        'CreateAssociatedTokenAccountIdempotent',
        'EmberDeposit',
        'DepositFunds',
        'PlaceMarketOrder',
        'SplTokenApprove',
        'WithdrawFunds',
        'EmberWithdraw',
        'RegisterTrader',
      ],
      singleCases: singleCases.length,
      sequenceCases: sequenceCases.length,
      ven07SingleCases: ven07.singleCases,
      ven07StoredMessages: ven07.storedMessages,
    },
    files: {
      'ix.json': { sha256: sha256(ixText), bytes: Buffer.byteLength(ixText), cases: singleCases.length },
      'withdraw-approval.json': { sha256: sha256(seqText), bytes: Buffer.byteLength(seqText), cases: sequenceCases.length },
      'ven07.json': { sha256: ven07.sha256, bytes: ven07.byteLength, cases: ven07.singleCases },
    },
  };

  return {
    'ix.json': ixText,
    'withdraw-approval.json': seqText,
    'ven07.json': ven07.bytes,
    'manifest.json': encode(manifest),
  };
}
