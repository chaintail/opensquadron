import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import anchor from '@coral-xyz/anchor';
const { BN } = anchor;
import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address, Ctx, DecodedAction, Rpc, RpcTransaction, Sig, VaultTxRef } from '@opensquadron/contracts';
import { SettlementSchema, SettlementV14Schema } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { captureSettlementBaseline, readKeeperHistory, settlement } from './index.ts';
import { CUSTODIES, POOL, PROGRAM, USDC, USDC_CUSTODY, counter, requestAddress } from './wire.ts';
import { accountCoder, context, NOW } from './test-support.ts';

function readRepoJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(`../../../../${relativePath}`, import.meta.url), 'utf8')) as T;
}

interface Ven02Proof {
  multisig: Address;
  vault: Address;
  position: Address;
  steps: Record<string, { signature: Sig; slot: number; blockTime: number }>;
  cycles: {
    open: {
      index: string;
      requestPda: Address;
      positionPda: Address;
      plan: { actions: DecodedAction[] };
      keeperTransactions: Array<{ signature: Sig; slot: number; blockTime: number; transaction: { path: string } }>;
    };
    close: {
      index: string;
      requestPda: Address;
      positionPda: Address;
      plan: { actions: DecodedAction[] };
      keeperTransactions: Array<{ signature: Sig; slot: number; blockTime: number; transaction: { path: string } }>;
    };
  };
}

interface J1Proof {
  multisig: Address;
  vault: Address;
  position: Address;
  steps: Record<string, { signature: Sig; slot: number; blockTime: number }>;
  requests: {
    unfillable: {
      address: Address;
      limitUsd6: string;
      keeperTransactions: Array<{ signature: Sig; slot: number; blockTime: number; transaction: { path: string } }>;
    };
  };
}

const ven02 = readRepoJson<Ven02Proof>('proof/ven02.json');
const ven02OpenKeeper = readRepoJson<RpcTransaction>(ven02.cycles.open.keeperTransactions[0]!.transaction.path);
const ven02CloseKeeper = readRepoJson<RpcTransaction>(ven02.cycles.close.keeperTransactions[0]!.transaction.path);
const j1 = readRepoJson<J1Proof>('proof/gates/j1.json');
const j1RefundKeeper = readRepoJson<RpcTransaction>(j1.requests.unfillable.keeperTransactions[0]!.transaction.path);

const EP_A = 'https://rpc-primary.example/';
const EP_B = 'https://rpc-secondary.example/';

async function encodedPosition(
  owner: Address,
  positionPda: Address,
  sizeUsdRaw: string,
  collateralUsdRaw: string,
  updatedSec: number,
  slot: number,
): Promise<AccountInfo> {
  const data = await accountCoder.encode('Position', {
    owner: new PublicKey(owner),
    pool: new PublicKey(POOL),
    custody: new PublicKey(CUSTODIES.SOL),
    collateralCustody: new PublicKey(USDC_CUSTODY),
    openTime: new BN(updatedSec),
    updateTime: new BN(updatedSec),
    side: { Short: {} },
    price: new BN('60777796'),
    sizeUsd: new BN(sizeUsdRaw),
    collateralUsd: new BN(collateralUsdRaw),
    realisedPnlUsd: new BN(0),
    cumulativeInterestSnapshot: new BN(0),
    lockedAmount: new BN(0),
    bump: 0,
  });
  return {
    address: positionPda,
    owner: PROGRAM,
    lamports: '1747520',
    executable: false,
    dataB64: data.toString('base64'),
    slot,
  };
}

type HistoryFixture = Record<string, {
  signatures: Record<Address, Array<{ signature: Sig; slot: number; err: unknown }>>;
  transactions: Record<Sig, RpcTransaction | null>;
}>;

function makeHistoryTransport(perEndpoint: HistoryFixture): typeof fetch {
  return async (input, init) => {
    const endpoint = String(input);
    const raw = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] } | Array<{ id: number; method: string; params: unknown[] }>;
    const requests = Array.isArray(raw) ? raw : [raw];
    const cfg = perEndpoint[endpoint];
    if (!cfg) return new Response('', { status: 503 });
    const replies = requests.map(body => {
      if (body.method === 'getSignaturesForAddress') {
        const address = String(body.params[0]);
        return { jsonrpc: '2.0', id: body.id, result: cfg.signatures[address] ?? [] };
      }
      if (body.method === 'getTransaction') {
        const sig = String(body.params[0]);
        return { jsonrpc: '2.0', id: body.id, result: cfg.transactions[sig] ?? null };
      }
      return { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } };
    });
    return new Response(JSON.stringify(Array.isArray(raw) ? replies : replies[0]), { status: 200 });
  };
}

function makeTwoEndpointCtx(params: {
  slot: number;
  nowMs: number;
  executeSig: Sig;
  executeSlot: number;
  accounts: Map<Address, AccountInfo>;
  endpoints?: [string, string];
  match?: boolean;
  history?: HistoryFixture;
}): Ctx {
  const endpoints = params.endpoints ?? [EP_A, EP_B];
  const base = context([], `${endpoints[0]}#${Math.random()}`);
  const store = new Map(base.store);
  for (const [k, v] of store.entries()) store.set(k, { ...v, slot: params.slot });
  for (const [k, v] of params.accounts.entries()) store.set(k, v);
  const historyClient = params.history
    ? new SolanaRpc(endpoints, { fetch: makeHistoryTransport(params.history), retries: 0, retryDelayMs: 0 })
    : undefined;
  const rpc: Rpc = {
    ...base.rpc,
    endpoint: endpoints[0],
    getAccount: async addr => store.get(addr) ?? null,
    getAccounts: async addrs => addrs.map(a => store.get(a) ?? null),
    readVerified: async addrs => {
      if (params.match === false) {
        return { accounts: [], read: { match: false, endpoints, accounts: [] } };
      }
      const list = addrs.map(a => store.get(a) ?? null);
      return {
        accounts: list,
        read: {
          match: true,
          endpoints,
          accounts: addrs.map((address, i) => ({
            address,
            dataHash: createHash('sha256').update(Buffer.from(list[i]?.dataB64 ?? '', 'base64')).digest('hex'),
            slot: list[i]?.slot ?? params.slot,
          })),
        },
      };
    },
    getSignatureStatuses: async sigs => sigs.map(signature =>
      signature === params.executeSig
        ? { signature, slot: params.executeSlot, confirmationStatus: 'finalized', err: null }
        : null,
    ),
    ...(historyClient ? {
      getSignaturesForAddressVerified: (addr, opts) => historyClient.getSignaturesForAddressVerified(addr, opts),
      getTransactionVerified: (sig, opts) => historyClient.getTransactionVerified(sig, opts),
    } : {}),
  };
  return { rpc, now: params.nowMs };
}

test('CR-2 vector (filled open, proof/ven02.json): resolves conclusively via two-endpoint keeper history and via pre-execute baseline', async () => {
  const execStep = ven02.steps['open-execute']!;
  const keeper = ven02.cycles.open.keeperTransactions[0]!;
  const ref: VaultTxRef = {
    multisig: ven02.multisig,
    transactionIndex: ven02.cycles.open.index,
    actions: ven02.cycles.open.plan.actions,
  };
  assert.equal(requestAddress(ven02.position, counter(ref.transactionIndex), true), ven02.cycles.open.requestPda);

  const postPos = await encodedPosition(
    ven02.vault,
    ven02.position,
    '11000000',
    '9989855',
    keeper.blockTime,
    keeper.slot,
  );

  // 1) Fast fill with NO baseline (request PDA already closed before first poll), verified via injected SolanaRpc.
  const history: HistoryFixture = {
    [EP_A]: {
      signatures: {
        [ven02.cycles.open.requestPda]: [
          { signature: keeper.signature, slot: keeper.slot, err: null },
          { signature: execStep.signature, slot: execStep.slot, err: null },
        ],
      },
      transactions: { [keeper.signature]: ven02OpenKeeper },
    },
    [EP_B]: {
      signatures: {
        [ven02.cycles.open.requestPda]: [
          { signature: keeper.signature, slot: keeper.slot, err: null },
          { signature: execStep.signature, slot: execStep.slot, err: null },
        ],
      },
      transactions: { [keeper.signature]: ven02OpenKeeper },
    },
  };
  const ctxNoBaseline = makeTwoEndpointCtx({
    slot: keeper.slot + 5,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]), // requestPda intentionally absent
    history,
  });
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('settlement must route history through injected Rpc, never plain fetch'); };
  try {
    const fromHistory = await settlement(ctxNoBaseline, ref, execStep.signature);
    assert.deepEqual(fromHistory, { state: 'filled', fillSig: keeper.signature });
    assert.equal(SettlementSchema.safeParse(fromHistory).success, true);
  } finally {
    globalThis.fetch = savedFetch;
  }

  // 2) Fast fill resolved via pre-execute baseline (position absent before execute -> size 11 USD after), even without HTTP history.
  const preCtx = makeTwoEndpointCtx({
    slot: execStep.slot - 5,
    nowMs: (execStep.blockTime - 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map(), // position did not exist before first open
    endpoints: ['offline:a', 'offline:b'],
  });
  const baseline = await captureSettlementBaseline(preCtx, ref);
  assert.equal(baseline.positionState, null);
  assert.equal(baseline.custody, CUSTODIES.SOL);

  const postCtxOffline = makeTwoEndpointCtx({
    slot: keeper.slot + 5,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    endpoints: ['offline:a', 'offline:b'],
  });
  const fromBaseline = await settlement(postCtxOffline, ref, execStep.signature, { baseline });
  assert.deepEqual(fromBaseline, { state: 'filled' });
  assert.equal(SettlementSchema.safeParse(fromBaseline).success, true);
});

test('CR-2 vector (filled close, proof/ven02.json): resolves conclusively via two-endpoint keeper history and via pre-execute baseline', async () => {
  const execStep = ven02.steps['close-execute']!;
  const openKeeper = ven02.cycles.open.keeperTransactions[0]!;
  const closeKeeper = ven02.cycles.close.keeperTransactions[0]!;
  const ref: VaultTxRef = {
    multisig: ven02.multisig,
    transactionIndex: ven02.cycles.close.index,
    actions: ven02.cycles.close.plan.actions,
  };
  assert.equal(requestAddress(ven02.position, counter(ref.transactionIndex), false), ven02.cycles.close.requestPda);

  const prePos = await encodedPosition(
    ven02.vault,
    ven02.position,
    '11000000',
    '9989855',
    openKeeper.blockTime,
    execStep.slot - 3,
  );
  const postPos = await encodedPosition(
    ven02.vault,
    ven02.position,
    '0',
    '0',
    closeKeeper.blockTime,
    closeKeeper.slot + 7,
  );

  // 1) Two-endpoint keeper history via injected Rpc returns filled with exact close keeper signature.
  const history: HistoryFixture = {
    [EP_A]: {
      signatures: {
        [ven02.cycles.close.requestPda]: [
          { signature: closeKeeper.signature, slot: closeKeeper.slot, err: null },
          { signature: execStep.signature, slot: execStep.slot, err: null },
        ],
      },
      transactions: { [closeKeeper.signature]: ven02CloseKeeper },
    },
    [EP_B]: {
      signatures: {
        [ven02.cycles.close.requestPda]: [
          { signature: closeKeeper.signature, slot: closeKeeper.slot, err: null },
          { signature: execStep.signature, slot: execStep.slot, err: null },
        ],
      },
      transactions: { [closeKeeper.signature]: ven02CloseKeeper },
    },
  };
  const ctx = makeTwoEndpointCtx({
    slot: closeKeeper.slot + 7,
    nowMs: (closeKeeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    history,
  });
  const fromHistory = await settlement(ctx, ref, execStep.signature);
  assert.deepEqual(fromHistory, { state: 'filled', fillSig: closeKeeper.signature });
  assert.equal(SettlementSchema.safeParse(fromHistory).success, true);

  // 2) Pre-execute baseline (size 11 USD -> 0 USD) resolves filled offline without racing the keeper.
  const preCtx = makeTwoEndpointCtx({
    slot: execStep.slot - 3,
    nowMs: (execStep.blockTime - 3) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, prePos]]),
    endpoints: ['offline:a', 'offline:b'],
  });
  const baseline = await captureSettlementBaseline(preCtx, ref);
  assert.equal(baseline.positionState?.sizeUsdRaw, '11000000');

  const postCtxOffline = makeTwoEndpointCtx({
    slot: closeKeeper.slot + 7,
    nowMs: (closeKeeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    endpoints: ['offline:a', 'offline:b'],
  });
  const fromBaseline = await settlement(postCtxOffline, ref, execStep.signature, { baseline });
  assert.deepEqual(fromBaseline, { state: 'filled' });
  assert.equal(SettlementSchema.safeParse(fromBaseline).success, true);
});

test('CR-2 vector (refunded request, proof/gates/j1.json): resolves refunded with memo reason and via pre-execute baseline', async () => {
  const execStep = j1.steps['unfillable-execute']!;
  const keeper = j1.requests.unfillable.keeperTransactions[0]!;
  const ref: VaultTxRef = {
    multisig: j1.multisig,
    transactionIndex: '1',
    actions: [{
      kind: 'perp.open',
      venue: 'jupiter',
      market: 'SOL',
      side: 'short',
      sizeUsd: '11',
      limitPrice: '6278.5991',
      settle: 'keeper',
      account: j1.position,
      collateral: { asset: { mint: USDC, symbol: 'USDC', decimals: 6 }, amount: '10' },
    }],
  };
  assert.equal(requestAddress(j1.position, counter(ref.transactionIndex), true), j1.requests.unfillable.address);

  // After unfillable execute + keeper closePositionRequest3, Position PDA exists at size 0, updated 0.
  const zeroPos = await encodedPosition(j1.vault, j1.position, '0', '0', 0, keeper.slot + 2);

  // 1) Two-endpoint keeper history via injected Rpc extracts refundSig and exact keeper memo reason.
  const history: HistoryFixture = {
    [EP_A]: {
      signatures: {
        [j1.requests.unfillable.address]: [
          { signature: keeper.signature, slot: keeper.slot, err: null },
          { signature: execStep.signature, slot: execStep.slot, err: null },
        ],
      },
      transactions: { [keeper.signature]: j1RefundKeeper },
    },
    [EP_B]: {
      signatures: {
        [j1.requests.unfillable.address]: [
          { signature: keeper.signature, slot: keeper.slot, err: null },
          { signature: execStep.signature, slot: execStep.slot, err: null },
        ],
      },
      transactions: { [keeper.signature]: j1RefundKeeper },
    },
  };
  const ctx = makeTwoEndpointCtx({
    slot: keeper.slot + 2,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[j1.position, zeroPos]]),
    history,
  });
  const fromHistory = await settlement(ctx, ref, execStep.signature);
  assert.deepEqual(fromHistory, {
    state: 'refunded',
    reason: '6021 Price slippage limit exceeded',
    refundSig: keeper.signature,
  });
  assert.equal(SettlementSchema.safeParse(fromHistory).success, true);

  // 2) Pre-execute baseline (absent position -> zero-size untouched position while request is gone) resolves refunded offline.
  const preCtx = makeTwoEndpointCtx({
    slot: execStep.slot - 2,
    nowMs: (execStep.blockTime - 2) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map(),
    endpoints: ['offline:a', 'offline:b'],
  });
  const baseline = await captureSettlementBaseline(preCtx, ref);
  assert.equal(baseline.positionState, null);

  const postCtxOffline = makeTwoEndpointCtx({
    slot: keeper.slot + 2,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[j1.position, zeroPos]]),
    endpoints: ['offline:a', 'offline:b'],
  });
  const fromBaseline = await settlement(postCtxOffline, ref, execStep.signature, { baseline });
  assert.deepEqual(fromBaseline, { state: 'refunded', reason: 'Request closed without changing the position' });
  assert.equal(SettlementSchema.safeParse(fromBaseline).success, true);
});

test('CR-2 vector (still pending): reports pending before expiry and refundPending after expiry', async () => {
  const targetPos = ven02.position;
  const reqPda = requestAddress(targetPos, 1n, true);
  const openSec = Math.floor(NOW / 1000);
  const reqBytes = await accountCoder.encode('PositionRequest', {
    owner: new PublicKey(ven02.vault),
    pool: new PublicKey(POOL),
    custody: new PublicKey(CUSTODIES.SOL),
    position: new PublicKey(targetPos),
    mint: new PublicKey(USDC),
    openTime: new BN(openSec),
    updateTime: new BN(openSec),
    sizeUsdDelta: new BN('11000000'),
    collateralDelta: new BN('10000000'),
    requestChange: { Increase: {} },
    requestType: { Market: {} },
    side: { Short: {} },
    priceSlippage: new BN('57765023'),
    jupiterMinimumOut: null,
    preSwapAmount: null,
    triggerPrice: null,
    triggerAboveThreshold: null,
    entirePosition: null,
    executed: false,
    counter: new BN('1'),
    bump: 0,
    referral: null,
  });
  const slot = ven02.steps['open-execute']!.slot + 1;
  const pendingCtx = makeTwoEndpointCtx({
    slot,
    nowMs: openSec * 1000 + 5_000,
    executeSig: 'pending-exec-sig',
    executeSlot: ven02.steps['open-execute']!.slot,
    accounts: new Map([
      [reqPda, { address: reqPda, owner: PROGRAM, lamports: '2235200', executable: false, dataB64: reqBytes.toString('base64'), slot }],
      [targetPos, await encodedPosition(ven02.vault, targetPos, '0', '0', 0, slot)],
    ]),
  });
  const ref: VaultTxRef = {
    multisig: ven02.multisig,
    transactionIndex: '1',
    actions: ven02.cycles.open.plan.actions,
  };
  const pending = await settlement(pendingCtx, ref, 'pending-exec-sig');
  assert.deepEqual(pending, { state: 'pending', request: reqPda, expiresAt: (openSec + 45) * 1000 });
  assert.equal(SettlementSchema.safeParse(pending).success, true);

  pendingCtx.now = (openSec + 46) * 1000;
  const refundPending = await settlement(pendingCtx, ref, 'pending-exec-sig');
  assert.deepEqual(refundPending, { state: 'refundPending', request: reqPda });
  assert.equal(SettlementSchema.safeParse(refundPending).success, true);
});

test('CR-2 vector (endpoints disagreeing): never claims filled or refunded and returns retryable mismatch', async () => {
  const execStep = ven02.steps['open-execute']!;
  const keeper = ven02.cycles.open.keeperTransactions[0]!;
  const ref: VaultTxRef = {
    multisig: ven02.multisig,
    transactionIndex: ven02.cycles.open.index,
    actions: ven02.cycles.open.plan.actions,
  };
  const postPos = await encodedPosition(ven02.vault, ven02.position, '11000000', '9989855', keeper.blockTime, keeper.slot);

  // 1) Endpoints disagree on account state (readVerified match: false).
  const accountMismatchCtx = makeTwoEndpointCtx({
    slot: keeper.slot + 1,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    match: false,
  });
  const accRes = await settlement(accountMismatchCtx, ref, execStep.signature);
  assert.deepEqual(accRes, { state: 'failed', code: 'SETTLEMENT_ENDPOINT_MISMATCH', retryable: true });

  // 2) Endpoints disagree on signature history: primary sees fill, secondary returns empty history.
  const oneSidedCtx = makeTwoEndpointCtx({
    slot: keeper.slot + 1,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    history: {
      [EP_A]: {
        signatures: { [ven02.cycles.open.requestPda]: [{ signature: keeper.signature, slot: keeper.slot, err: null }] },
        transactions: { [keeper.signature]: ven02OpenKeeper },
      },
      [EP_B]: {
        signatures: { [ven02.cycles.open.requestPda]: [] },
        transactions: {},
      },
    },
  });
  const oneSided = await settlement(oneSidedCtx, ref, execStep.signature);
  assert.deepEqual(oneSided, { state: 'failed', code: 'SETTLEMENT_ENDPOINT_MISMATCH', retryable: true });

  // 3) Endpoints contradict each other (primary claims fill, secondary claims close-only refund).
  const closeOnlyKeeper: RpcTransaction = {
    ...ven02OpenKeeper,
    transaction: {
      signatures: [keeper.signature],
      message: {
        ...ven02OpenKeeper.transaction.message,
        // Drop increasePosition4 (index 8), keep closePositionRequest3 (index 9).
        instructions: ven02OpenKeeper.transaction.message.instructions.filter((_, idx) => idx !== 8),
      },
    },
  };
  const contradictingCtx = makeTwoEndpointCtx({
    slot: keeper.slot + 1,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    history: {
      [EP_A]: {
        signatures: { [ven02.cycles.open.requestPda]: [{ signature: keeper.signature, slot: keeper.slot, err: null }] },
        transactions: { [keeper.signature]: ven02OpenKeeper },
      },
      [EP_B]: {
        signatures: { [ven02.cycles.open.requestPda]: [{ signature: keeper.signature, slot: keeper.slot, err: null }] },
        transactions: { [keeper.signature]: closeOnlyKeeper },
      },
    },
  });
  const contradicted = await settlement(contradictingCtx, ref, execStep.signature);
  assert.deepEqual(contradicted, { state: 'failed', code: 'SETTLEMENT_ENDPOINT_MISMATCH', retryable: true });

  // 4) Two endpoints under the same registrable domain are refused as non-independent.
  const sameDomainCtx = makeTwoEndpointCtx({
    slot: keeper.slot + 1,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
    endpoints: ['https://a.one-provider.example/', 'https://b.one-provider.example/'],
  });
  const sameDomain = await settlement(sameDomainCtx, ref, execStep.signature);
  assert.deepEqual(sameDomain, { state: 'failed', code: 'SETTLEMENT_ENDPOINT_MISMATCH', retryable: true });
});

test('CR-2: inconclusive state returns non-terminal notObserved (never failed); split keeper txs and failed keeper races resolve cleanly', async () => {
  const execStep = ven02.steps['open-execute']!;
  const keeper = ven02.cycles.open.keeperTransactions[0]!;
  const ref: VaultTxRef = {
    multisig: ven02.multisig,
    transactionIndex: ven02.cycles.open.index,
    actions: ven02.cycles.open.plan.actions,
  };

  // 1) Request gone, no baseline, both endpoints have no keeper history yet -> non-terminal notObserved.
  const inconclusiveCtx = makeTwoEndpointCtx({
    slot: execStep.slot + 1,
    nowMs: (execStep.blockTime + 1) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map(),
    history: {
      [EP_A]: { signatures: { [ven02.cycles.open.requestPda]: [] }, transactions: {} },
      [EP_B]: { signatures: { [ven02.cycles.open.requestPda]: [] }, transactions: {} },
    },
  });
  const notYet = await settlement(inconclusiveCtx, ref, execStep.signature);
  assert.deepEqual(notYet, {
    state: 'notObserved',
    request: ven02.cycles.open.requestPda,
    retryable: true,
    reason: 'Settlement not yet observed on chain',
  });
  assert.equal(SettlementV14Schema.safeParse(notYet).success, true);

  // 2) Failed keeper race tx (Anchor 3012) is skipped, and split fill + later cleanup tx still resolves filled.
  const fillOnlySig = '2'.repeat(64);
  const cleanupOnlySig = '3'.repeat(64);
  const failedRaceSig = '4'.repeat(64);
  const fillOnlyTx: RpcTransaction = {
    ...ven02OpenKeeper,
    slot: keeper.slot,
    transaction: {
      signatures: [fillOnlySig],
      message: {
        ...ven02OpenKeeper.transaction.message,
        instructions: ven02OpenKeeper.transaction.message.instructions.filter((_, idx) => idx !== 9),
      },
    },
  };
  const cleanupOnlyTx: RpcTransaction = {
    ...ven02OpenKeeper,
    slot: keeper.slot + 1,
    transaction: {
      signatures: [cleanupOnlySig],
      message: {
        ...ven02OpenKeeper.transaction.message,
        instructions: ven02OpenKeeper.transaction.message.instructions.filter((_, idx) => idx !== 8),
      },
    },
  };
  const splitCtx = makeTwoEndpointCtx({
    slot: keeper.slot + 3,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map(),
    history: {
      [EP_A]: {
        signatures: {
          [ven02.cycles.open.requestPda]: [
            { signature: cleanupOnlySig, slot: keeper.slot + 1, err: null },
            { signature: failedRaceSig, slot: keeper.slot, err: { InstructionError: [0, { Custom: 3012 }] } },
            { signature: fillOnlySig, slot: keeper.slot, err: null },
          ],
        },
        transactions: { [cleanupOnlySig]: cleanupOnlyTx, [fillOnlySig]: fillOnlyTx },
      },
      [EP_B]: {
        signatures: {
          [ven02.cycles.open.requestPda]: [
            { signature: cleanupOnlySig, slot: keeper.slot + 1, err: null },
            { signature: failedRaceSig, slot: keeper.slot, err: { InstructionError: [0, { Custom: 3012 }] } },
            { signature: fillOnlySig, slot: keeper.slot, err: null },
          ],
        },
        transactions: { [cleanupOnlySig]: cleanupOnlyTx, [fillOnlySig]: fillOnlyTx },
      },
    },
  });
  const splitRes = await settlement(splitCtx, ref, execStep.signature);
  assert.deepEqual(splitRes, { state: 'filled', fillSig: fillOnlySig });
});

test('CR-2: an Rpc without the optional v1.4 history methods fails closed to notObserved, never a single-endpoint history read', async () => {
  const execStep = ven02.steps['open-execute']!;
  const keeper = ven02.cycles.open.keeperTransactions[0]!;
  const ref: VaultTxRef = {
    multisig: ven02.multisig,
    transactionIndex: ven02.cycles.open.index,
    actions: ven02.cycles.open.plan.actions,
  };
  const postPos = await encodedPosition(ven02.vault, ven02.position, '11000000', '9989855', keeper.blockTime, keeper.slot);
  // Same filled-open state as the history-backed vector, but the injected Rpc has no history methods (v1.3 implementer).
  const ctx = makeTwoEndpointCtx({
    slot: keeper.slot + 5,
    nowMs: (keeper.blockTime + 5) * 1000,
    executeSig: execStep.signature,
    executeSlot: execStep.slot,
    accounts: new Map([[ven02.position, postPos]]),
  });
  assert.equal(ctx.rpc.getSignaturesForAddressVerified, undefined);
  assert.equal(ctx.rpc.getTransactionVerified, undefined);

  const savedFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; throw new Error('absent history methods must not fall back to a direct RPC read'); };
  try {
    assert.deepEqual(
      await readKeeperHistory(ctx.rpc, ven02.cycles.open.requestPda, ven02.position, true, execStep.signature, execStep.slot),
      { status: 'unavailable' },
    );
    // Only one of the two methods present is still treated as absent.
    const half: Rpc = { ...ctx.rpc, getSignaturesForAddressVerified: async () => { throw new Error('must not be called without getTransactionVerified'); } };
    assert.deepEqual(
      await readKeeperHistory(half, ven02.cycles.open.requestPda, ven02.position, true, execStep.signature, execStep.slot),
      { status: 'unavailable' },
    );

    const res = await settlement(ctx, ref, execStep.signature);
    assert.deepEqual(res, {
      state: 'notObserved',
      request: ven02.cycles.open.requestPda,
      retryable: true,
      reason: 'Settlement not yet observed on chain',
    });
    assert.equal(SettlementV14Schema.safeParse(res).success, true);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = savedFetch;
  }
});
