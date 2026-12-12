import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SettlementV14Schema } from '@opensquadron/contracts';
import type { Ctx, PerpsVenue, SettlementBaseline, SettlementOptions, SettlementV14, Sig, VaultTxRef } from '@opensquadron/contracts';
import { createVenueRegistry, VENUE_GATES } from './index.ts';
import type { ReadGateFile } from './index.ts';

const VAULT = '11111111111111111111111111111111';
const ACCOUNT = 'So11111111111111111111111111111111111111112';
const SIG = '1'.repeat(64);

const passing: ReadGateFile = async (path) => {
  const gate = Object.values(VENUE_GATES).find((entry) => entry.path === path)?.gate;
  return JSON.stringify({ gate, status: 'pass' });
};

const ctx: Ctx = {
  now: 1796380148000,
  rpc: {
    endpoint: 'https://rpc.invalid',
    getAccount: async () => null,
    getAccounts: async () => [],
    readVerified: async () => ({ accounts: [], read: { match: true, endpoints: ['https://a.invalid', 'https://b.invalid'], accounts: [] } }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: VAULT, lastValidBlockHeight: 1, slot: 1 }),
    simulate: async () => ({ err: null, logs: [], slot: 1 }),
    send: async () => SIG,
    getSignatureStatuses: async () => [],
  },
};

const ref: VaultTxRef = { multisig: ACCOUNT, transactionIndex: '1', actions: [] };

const baseline: SettlementBaseline = {
  slot: 477537180,
  position: ACCOUNT,
  custody: VAULT,
  collateralCustody: VAULT,
  positionState: null,
};

function makeAdapter(options: {
  withCapture?: boolean;
  onSettlement: (self: PerpsVenue, args: [Ctx, VaultTxRef, Sig, SettlementOptions?]) => Promise<SettlementV14>;
}): PerpsVenue {
  const adapter: PerpsVenue = {
    id: 'jupiter',
    capabilities: { maturity: 'production', settle: 'keeper', symbols: ['SOL'], needsOnboarding: false, carryModel: 'borrow' },
    async status() { return { ok: true, tradable: true, closePath: true, reasons: [], pins: {} }; },
    async markets() { return []; },
    async quote(_c, request) {
      return {
        venue: 'jupiter', request, sizeBase: '1', expectedPrice: '100', limitPrice: '99',
        feeUsd: '0.06', carryAprPct: '0', liquidationPrice: '150', warnings: [], observedAt: ctx.now,
      };
    },
    async positions() { return []; },
    async buildOpen() { return { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] }; },
    async buildClose() { return { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] }; },
    async buildOuterPrelude() { return { instructions: [], lookupTables: [], computeUnitLimit: 300000 }; },
    async settlement(c, t, sig, opts) {
      return options.onSettlement(this, opts === undefined ? [c, t, sig] : [c, t, sig, opts]);
    },
    decode: () => null,
    explainError: () => null,
  };
  if (options.withCapture) {
    adapter.captureSettlementBaseline = async function capture(c, t) {
      assert.equal(this, adapter);
      assert.equal(c, ctx);
      assert.equal(t, ref);
      return baseline;
    };
  }
  return adapter;
}

test('registry forwards the optional settlement baseline argument and preserves receiver and notObserved results', async () => {
  const received: Array<{ self: PerpsVenue; arity: number; opts?: SettlementOptions }> = [];
  const adapter = makeAdapter({
    withCapture: true,
    async onSettlement(self, args) {
      received.push({ self, arity: args.length, opts: args[3] });
      if (args[3]?.baseline) return { state: 'filled' };
      return { state: 'notObserved', request: ACCOUNT, retryable: true, reason: 'Settlement not yet observed' };
    },
  });
  const registry = createVenueRegistry({ venues: [adapter], readGateFile: passing });
  const wrapped = registry.get('jupiter')!;

  assert.ok(wrapped.captureSettlementBaseline);
  assert.deepEqual(await wrapped.captureSettlementBaseline(ctx, ref), baseline);

  const withoutOpts = await wrapped.settlement(ctx, ref, SIG);
  assert.deepEqual(SettlementV14Schema.parse(withoutOpts), {
    state: 'notObserved', request: ACCOUNT, retryable: true, reason: 'Settlement not yet observed',
  });
  assert.equal(received[0]!.self, adapter);
  assert.equal(received[0]!.arity, 3);
  assert.equal(received[0]!.opts, undefined);

  const withBaseline = await wrapped.settlement(ctx, ref, SIG, { baseline });
  assert.deepEqual(withBaseline, { state: 'filled' });
  assert.equal(received[1]!.self, adapter);
  assert.equal(received[1]!.arity, 4);
  assert.equal(received[1]!.opts?.baseline, baseline);

  const plain = createVenueRegistry({
    venues: [makeAdapter({ onSettlement: async () => ({ state: 'filled' }) })],
    readGateFile: passing,
  }).get('jupiter')!;
  assert.equal(plain.captureSettlementBaseline, undefined);
});

test('registry forwards optional oracle evidence once with the original receiver and preserves missing evidence', async () => {
  const plain = makeAdapter({ async onSettlement() { return { state: 'filled' }; } });
  assert.equal(createVenueRegistry({ venues: [plain], readGateFile: passing }).get('jupiter')!.positionsWithEvidence, undefined);
  let calls = 0;
  const source = {
    ...plain,
    async positionsWithEvidence(c: Ctx, vault: string) {
      calls++;
      assert.equal(this, source);
      assert.equal(c, ctx);
      assert.equal(vault, VAULT);
      return { positions: [], observedAt: c.now, sourceAt: c.now - 42 };
    },
  };
  const registry = createVenueRegistry({ venues: [source], readGateFile: async () => null });
  const [venue] = registry.list();
  assert.equal(venue, registry.get('jupiter'));
  assert.deepEqual(await venue!.positionsWithEvidence!(ctx, VAULT), { positions: [], observedAt: ctx.now, sourceAt: ctx.now - 42 });
  assert.equal(calls, 1);
  assert.equal((await registry.status(ctx, 'jupiter', VAULT)).tradable, false);
});
