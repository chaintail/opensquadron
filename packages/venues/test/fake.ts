import type {
  Ctx, DecodedAction, InnerPlan, Ix, PerpsVenue, Settlement, VenueId, VenueStatus,
} from '@opensquadron/contracts';
import type { ConformanceInput } from './conformance.ts';

export const VAULT = '11111111111111111111111111111111';
const ACCOUNT = 'So11111111111111111111111111111111111111112';
const PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const input: ConformanceInput = {
  ctx: {
    now: 1796380148000,
    rpc: {
      endpoint: 'https://rpc.invalid',
      getAccount: async () => { throw new Error('Unexpected RPC read'); },
      getAccounts: async () => { throw new Error('Unexpected RPC read'); },
      readVerified: async () => { throw new Error('Unexpected RPC read'); },
      getProgramAccounts: async () => { throw new Error('Unexpected RPC read'); },
      getLatestBlockhash: async () => { throw new Error('Unexpected RPC read'); },
      simulate: async () => { throw new Error('Unexpected simulation'); },
      send: async () => { throw new Error('Network submission is forbidden'); },
      getSignatureStatuses: async () => { throw new Error('Unexpected RPC read'); },
    },
  },
  vault: VAULT,
  env: {
    multisig: ACCOUNT, vault: VAULT, vaultIndex: 0, transactionIndex: '1',
    transactionPda: ACCOUNT, ephemeralSigners: [ACCOUNT], timeLockSec: 60,
  },
  request: { symbol: 'SOL', side: 'short', notionalUsd: '9007199254740993.123456', collateralUsd: '3', maxSlippageBps: 100 },
  executeSig: '1'.repeat(64),
  foreignInstruction: { programId: VAULT, keys: [], dataB64: '' },
  errors: [{ code: 600, reason: 'venueRefusesFill' }, { code: 6015, reason: 'notFilledYet' }, { code: -1, reason: null }],
};

/** Test-only adapter: instruction payloads are discriminators backed by an in-memory action table. */
export function fakeVenue(id: VenueId = 'jupiter', options: {
  status?: Partial<VenueStatus>; settlement?: Settlement; optional?: boolean;
} = {}): PerpsVenue {
  const settle = id === 'jupiter' ? 'keeper' : 'sync';
  const actions = new Map<string, DecodedAction>();
  let next = 0;
  function plan(action: DecodedAction): InnerPlan {
    const dataB64 = Buffer.from(`instruction-${next++}`).toString('base64');
    actions.set(dataB64, structuredClone(action));
    return {
      vaultIndex: input.env.vaultIndex,
      instructions: [{ programId: PROGRAM, keys: [{ pubkey: VAULT, isSigner: true, isWritable: true }], dataB64 }],
      lookupTables: [], ephemeralSigners: 0, actions: [action],
    };
  }
  const venue: PerpsVenue = {
    id,
    capabilities: {
      maturity: id === 'percolator' ? 'experimental' : 'production',
      settle, symbols: ['SOL'], needsOnboarding: id === 'phoenix',
      carryModel: id === 'jupiter' ? 'borrow' : 'funding',
      ...(id === 'percolator' ? { collateralCapUsd: '5' } : {}),
    },
    ...(id === 'phoenix' ? {
      onboarding: { build: async () => ({ txB64: 'AA==', submitUrl: 'https://onboarding.invalid' }), confirm: async () => true },
    } : {}),
    async status() {
      // Access through this deliberately exercises receiver preservation in the registry.
      return { ok: true, tradable: true, closePath: true, onboarded: true,
        reasons: [], pins: { [this.id]: PROGRAM }, ...options.status };
    },
    async markets(c: Ctx) {
      const reading = (value: string) => ({ value, source: id, observedAt: c.now, stale: false, endpoint: c.rpc.endpoint });
      return [{ venue: this.id, symbol: 'SOL', mark: reading('130.123456789'), feeBps: 6,
        carryAprPct: reading('-1.2345'), maxSizeUsd: '999999999999999999', minCollateralUsd: '1', maxLeverage: '10', active: true }];
    },
    async quote(c, request) {
      return { venue: this.id, request, sizeBase: '10.123456789', expectedPrice: '130.123456789',
        limitPrice: '129', feeUsd: '0.01234567890123456789', carryAprPct: '-1.2345', liquidationPrice: '150', warnings: [], observedAt: c.now };
    },
    async positions(_c, vault) {
      return [{ venue: this.id, symbol: 'SOL', side: 'short', account: ACCOUNT, owner: vault,
        sizeBase: '10.123456789', notionalUsd: input.request.notionalUsd, entryPrice: '130', markPrice: '129',
        collateralUsd: '3', unrealizedPnlUsd: '-0.000000000000000001', liquidationPrice: '150', leverage: '2', health: '1.5' }];
    },
    async buildOpen(_c, quote) {
      return plan({ kind: 'perp.open', venue: this.id, market: quote.request.symbol, side: quote.request.side,
        sizeUsd: quote.request.notionalUsd, limitPrice: quote.limitPrice, account: ACCOUNT, settle });
    },
    async buildClose(_c, position) {
      return plan({ kind: 'perp.close', venue: this.id, market: position.symbol, side: position.side,
        sizeBase: position.sizeBase, limitPrice: '131', account: position.account, settle });
    },
    async buildOuterPrelude() {
      return { instructions: settle === 'keeper' ? [] : [{ programId: PROGRAM, keys: [], dataB64: 'AA==' }],
        lookupTables: [], computeUnitLimit: 300000 };
    },
    async settlement() { return options.settlement ?? { state: 'filled' }; },
    decode(ix: Ix) { return ix.programId === PROGRAM ? structuredClone(actions.get(ix.dataB64) ?? null) : null; },
    explainError(code) { return code === 600 ? 'venueRefusesFill' : code === 6015 ? 'notFilledYet' : null; },
  };
  if (options.optional) {
    venue.buildCollateral = async (_c, _p, direction, amountUsd) => plan({ kind: 'perp.collateral', venue: id,
      direction, amount: amountUsd, asset: { mint: ACCOUNT, decimals: 6 }, account: ACCOUNT });
    venue.buildExit = async () => plan({ kind: 'perp.account', venue: id, op: 'close', account: ACCOUNT });
  }
  return venue;
}
