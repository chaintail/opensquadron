import assert from 'node:assert/strict';
import { test } from 'node:test';
import anchor from '@coral-xyz/anchor';
const { BN } = anchor;
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { Ix, VaultTxRef } from '@opensquadron/contracts';
import { InnerPlanSchema, SettlementSchema } from '@opensquadron/contracts';
import { decodeTransactionAccount } from '@opensquadron/txcheck';
import { approve, createVaultTransaction, makeSvm, propose, requireSuccess, setupMultisig, SQUADS } from '@opensquadron/testkit';
import { buildClose, buildOpen, buildOuterPrelude, decode, explainError, settlement } from './index.ts';
import { CUSTODIES, CUSTODY_MINTS, DECREASE, INCREASE, POOL, USDC, counter, positionAddress, requestAddress, requestIx, u64 } from './wire.ts';
import { custodyMetadata } from './accounts.ts';
import { createJupiterReader } from '../read/index.ts';
import { context as mainnetContext, recording } from '../read/acceptance-inputs.ts';
import { accountCoder, chainAccount, context, environment, instructionCoder, NOW, SLOT, position, positionBytes, quote } from './test-support.ts';

const asInstruction = (ix: Ix) => new TransactionInstruction({ programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, 'base64'),
  keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })) });

test('open bytes and account flags equal the independent pinned Anchor IDL; decode round trips', async () => {
  const c = context(), e = environment();
  for (const symbol of ['SOL', 'BTC', 'ETH'] as const) {
    const q = quote(); q.request.symbol = symbol;
    const plan = await buildOpen(c, q, e), ix = plan.instructions[0]!;
    const expected = instructionCoder.encode('createIncreasePositionMarketRequest', { params: {
      sizeUsdDelta: new BN('11000000'), collateralTokenDelta: new BN('10000000'), side: { Short: {} },
      priceSlippage: new BN('126100000'), jupiterMinimumOut: null, counter: new BN(e.transactionIndex),
    } });
    assert.equal(ix.dataB64, expected.toString('base64'));
    assert.deepEqual(decode(ix), plan.actions[0]);
    assert.equal(plan.actions[0]!.kind, 'perp.open');
    assert.equal(ix.keys.length, 16);
    assert.deepEqual(ix.keys.map(k => [k.isSigner, k.isWritable]), [[true,true],[false,true],[false,false],[false,false],[false,true],[false,true],[false,true], ...Array.from({length:9}, () => [false,false])]);
    assert.equal(InnerPlanSchema.safeParse(plan).success, true);
    assert.equal(plan.ephemeralSigners, 0); assert.deepEqual(plan.lookupTables, []);
    q.limitPrice = '120'; q.request.notionalUsd = '100';
    assert.equal(decode(ix)?.kind, 'perp.open');
    assert.equal(plan.priceBand?.limitPrice, '126.1');
  }
});

test('full and partial closes match Anchor bytes and expose only values frozen in the instruction', async () => {
  const e = environment(), p = position(e), c = context([chainAccount(p.account, await positionBytes(e, '11000000'))]);
  for (const [fraction, size, entire] of [['1', '0', true], ['0.25', '2750000', false]] as const) {
    const plan = await buildClose(c, p, fraction, 300, e), ix = plan.instructions[0]!;
    const expected = instructionCoder.encode('createDecreasePositionMarketRequest', { params: { collateralUsdDelta: new BN(0),
      sizeUsdDelta: new BN(size), priceSlippage: new BN('133900000'), jupiterMinimumOut: null, entirePosition: entire, counter: new BN(e.transactionIndex) } });
    assert.equal(ix.dataB64, expected.toString('base64')); assert.deepEqual(decode(ix), plan.actions[0]);
    assert.equal(ix.keys[4]!.isWritable, false);
    assert.equal('sizeUsd' in plan.actions[0]!, !entire);
    assert.equal(InnerPlanSchema.safeParse(plan).success, true);
  }
  assert.deepEqual(await buildOuterPrelude(c, { multisig: e.multisig, transactionIndex: '1', actions: [] }), { instructions: [], lookupTables: [], computeUnitLimit: 300000 });
});

test('native long collateral conversion stays exact and closes use the opposite price bound', async () => {
  const e = environment(), c = context(), q = quote({ expectedPrice: '100', limitPrice: '103' });
  q.request.side = 'long';
  const plan = await buildOpen(c, q, e), ix = plan.instructions[0]!;
  assert.equal(ix.keys[8]!.pubkey, CUSTODIES.SOL);
  const decoded = decode(ix)!;
  assert.ok('collateral' in decoded); assert.equal(decoded.collateral?.amount, '0.1');
  const expected = instructionCoder.encode('createIncreasePositionMarketRequest', { params: { sizeUsdDelta: new BN('11000000'),
    collateralTokenDelta: new BN('100000000'), side: { Long: {} }, priceSlippage: new BN('103000000'), jupiterMinimumOut: null, counter: new BN('1') } });
  assert.equal(ix.dataB64, expected.toString('base64'));
  const p = position(e); p.side = 'long'; p.account = positionAddress(e.vault, CUSTODIES.SOL, CUSTODIES.SOL, 'long');
  const b = await positionBytes(e, '11000000'); new PublicKey(CUSTODIES.SOL).toBuffer().copy(b, 104); b[152] = 1;
  c.store.set(p.account, chainAccount(p.account, b));
  const close = await buildClose(c, p, '1', 300, e);
  assert.equal(close.priceBand?.limitPrice, '126.1'); assert.equal(close.instructions[0]!.keys[9]!.pubkey, ix.keys[9]!.pubkey);
});

test('decoder fails closed on malformed data, alternate accounts, hidden fields, and invalid flags', async () => {
  const e = environment(), c = context(), ix = (await buildOpen(c, quote(), e)).instructions[0]!;
  const bad: unknown[] = [null, {}, { ...ix, programId: POOL }, { ...ix, dataB64: '!' }, { ...ix, dataB64: ix.dataB64 + 'AA==' }];
  const bytes = Buffer.from(ix.dataB64, 'base64');
  for (let length = 0; length < bytes.length; length++) bad.push({ ...ix, dataB64: bytes.subarray(0, length).toString('base64') });
  for (let i = 0; i < ix.keys.length; i++) {
    bad.push({ ...ix, keys: ix.keys.map((k, n) => n === i ? { ...k, pubkey: PublicKey.unique().toBase58() } : k) });
    bad.push({ ...ix, keys: ix.keys.map((k, n) => n === i ? { ...k, isSigner: !k.isSigner } : k) });
    bad.push({ ...ix, keys: ix.keys.map((k, n) => n === i ? { ...k, isWritable: !k.isWritable } : k) });
  }
  const option = Buffer.from(bytes); option[33] = 2; bad.push({ ...ix, dataB64: option.toString('base64') });
  for (const value of bad) assert.equal(decode(value as Ix), null);
});

test('builders reject lossy precision, invalid bounds, and endpoint mismatches without a fallback read', async () => {
  const c = context(), e = environment(), p = position(e);
  c.store.set(p.account, chainAccount(p.account, await positionBytes(e, '11000000')));
  for (const fraction of ['0', '-1', '1.01', 'NaN', '0.00000000001']) await assert.rejects(buildClose(c, p, fraction, 300, e));
  for (const maxSlippage of [-1, 10001, 0.5]) await assert.rejects(buildClose(c, p, '1', maxSlippage, e));
  for (const value of ['0.0000001', '18446744073709.551616', '1e3', '-1', 'NaN']) {
    const q = quote(); q.request.notionalUsd = value; await assert.rejects(buildOpen(c, q, e));
  }
  await assert.rejects(buildOpen(c, quote({ limitPrice: '126' }), e), /band/);
  const q = quote(); q.request.notionalUsd = '9007199254.740993';
  const exact = await buildOpen(c, q, e); const a = exact.actions[0]!;
  assert.ok('sizeUsd' in a); assert.equal(a.sizeUsd, q.request.notionalUsd);
  c.rpc.readVerified = async () => ({ accounts: [], read: { accounts: [], endpoints: ['a','b'], match: false } });
  c.rpc.getAccount = async () => { throw new Error('Forbidden fallback'); };
  await assert.rejects(buildClose(c, p, '1', 300, e), /Endpoint mismatch/);
  const long = quote({ expectedPrice: '100', limitPrice: '103' }); long.request.side = 'long';
  await assert.rejects(buildOpen(c, long, e), /Endpoint mismatch/);
});

async function tracking(increase: boolean, initial = '0', entire = true) {
  const e = environment(), p = position(e), c = context([chainAccount(p.account, await positionBytes(e, initial))]);
  const plan = increase ? await buildOpen(c, quote(), e) : await buildClose(c, p, entire ? '1' : '0.5', 300, e);
  const request = requestAddress(p.account, counter(e.transactionIndex), increase);
  const bytes = await accountCoder.encode('PositionRequest', { owner: new PublicKey(e.vault), pool: new PublicKey(POOL), custody: new PublicKey(CUSTODIES.SOL), position: new PublicKey(p.account),
    mint: new PublicKey(USDC), openTime: new BN(NOW / 1000), updateTime: new BN(NOW / 1000), sizeUsdDelta: new BN(increase ? '11000000' : entire ? '0' : '5500000'),
    collateralDelta: new BN(increase ? '10000000' : '0'), requestChange: increase ? { Increase: {} } : { Decrease: {} }, requestType: { Market: {} }, side: { Short: {} },
    priceSlippage: new BN('130000000'), jupiterMinimumOut: null, preSwapAmount: null, triggerPrice: null, triggerAboveThreshold: null,
    entirePosition: increase ? null : entire, executed: false, counter: new BN('1'), bump: 0, referral: null });
  c.store.set(request, chainAccount(request, bytes));
  const ref: VaultTxRef = { multisig: e.multisig, transactionIndex: '1', actions: plan.actions };
  const result = await settlement(c, ref, 'execute'); assert.equal(result.state, 'pending'); assert.equal(SettlementSchema.safeParse(result).success, true);
  assert.ok(result.state === 'pending'); assert.equal(result.expiresAt, NOW + 45000);
  return { e, p, c, request, ref };
}

test('settlement tracks waiting, expiry, filled open, full/partial closes and refunded requests', async () => {
  for (const [increase, initial, final, entire] of [[true,'0','11000000',true],[false,'11000000','0',true],[false,'11000000','5500000',false]] as const) {
    const {e,p,c,request,ref} = await tracking(increase, initial, entire);
    c.now = NOW + 45000; assert.equal((await settlement(c, ref, 'execute')).state, 'refundPending');
    c.store.delete(request); c.store.set(p.account, chainAccount(p.account, await positionBytes(e, final, NOW / 1000 + 1)));
    const settled = await settlement(c, ref, 'execute'); assert.deepEqual(settled, {state:'filled'});
    assert.equal(SettlementSchema.safeParse(settled).success, true);
    assert.deepEqual(await settlement(c, ref, 'execute'), settled);
  }
  const {c,request,ref} = await tracking(true);
  c.store.delete(request); assert.equal((await settlement(c, ref, 'execute')).state, 'refunded');
});

test('settlement never treats absence, malformed accounts, stale reads, or failed execution as a fill', async () => {
  const e = environment(), c = context(), plan = await buildOpen(c, quote(), e);
  const ref = {multisig:e.multisig, transactionIndex:'1', actions:plan.actions};
  const late = await settlement(c, ref, 'late');
  assert.equal(late.state, 'notObserved');
  assert.equal(late.retryable, true);
  const observed = await tracking(true);
  observed.c.store.delete(observed.request);
  observed.c.store.set(observed.p.account, chainAccount(observed.p.account, await positionBytes(observed.e, '999', NOW / 1000 + 1)));
  assert.equal((await settlement(observed.c, observed.ref, 'execute')).state, 'notObserved');
  const stale = await tracking(true); stale.c.store.get(stale.request)!.slot = SLOT - 1;
  assert.deepEqual(await settlement(stale.c, stale.ref, 'execute'), {state:'failed',code:'STALE_SETTLEMENT_READ',retryable:true});
  const regressed = await tracking(true);
  for (const address of [regressed.request, regressed.p.account, POOL]) regressed.c.store.get(address)!.slot = SLOT + 5;
  assert.equal((await settlement(regressed.c, regressed.ref, 'execute')).state, 'pending');
  regressed.c.store.get(regressed.request)!.slot = SLOT + 4;
  assert.deepEqual(await settlement(regressed.c, regressed.ref, 'execute'), {state:'failed',code:'STALE_SETTLEMENT_READ',retryable:true});
  c.rpc.getSignatureStatuses = async () => [{ signature:'bad', slot:SLOT, confirmationStatus:'confirmed', err:'{"InstructionError":[0,{"Custom":6015}]}' }];
  assert.equal((await settlement(c, ref, 'bad')).state, 'failed');
  const malformed = await tracking(true); malformed.c.store.get(malformed.request)!.owner = USDC;
  assert.deepEqual(await settlement(malformed.c, malformed.ref, 'execute'), {state:'failed',code:'INVALID_SETTLEMENT_ACCOUNT',retryable:false});
});

// Signing-path review QA-03a, HIGH-6: the reader's quote is exactly what the builder accepts on pinned mainnet prices.
test('HIGH-6: every quote from the reader on the pinned mainnet snapshot builds, with the limit inside the band', async () => {
  const reader = createJupiterReader(), market = mainnetContext(), c = context(custodies()), e = environment();
  for (const symbol of ['SOL', 'BTC', 'ETH'] as const) for (const side of ['long', 'short'] as const) {
    for (const maxSlippageBps of [0, 1, 37, 50, 300]) for (const notionalUsd of ['100', '13.37', '250.000001']) {
      const q = await reader.quote(market, { symbol, side, notionalUsd, collateralUsd: '50', maxSlippageBps });
      const plan = await buildOpen(c, q, e), action = plan.actions[0]!;
      assert.ok(action.kind === 'perp.open' && action.limitPrice === q.limitPrice, `${symbol} ${side} ${maxSlippageBps}`);
      const reference = BigInt(atomsOf(q.expectedPrice)), limit = BigInt(atomsOf(q.limitPrice)), band = BigInt(maxSlippageBps);
      // Inward: never past the band the person chose, and at most one micro-dollar inside it.
      if (side === 'long') assert.ok(limit * 10000n <= reference * (10000n + band) && (limit + 1n) * 10000n > reference * (10000n + band));
      else assert.ok(limit * 10000n >= reference * (10000n - band) && (limit - 1n) * 10000n < reference * (10000n - band));
    }
  }
});
/** The market custody accounts of the pinned mainnet recording, as the builder's verified read returns them. */
function custodies() {
  return Object.values(CUSTODIES).map(address => ({ ...recording.accounts[address]!, slot: SLOT }));
}
function atomsOf(value: string): string {
  const [whole, fraction = ''] = value.split('.');
  return `${whole}${fraction.padEnd(6, '0')}`;
}

// Signing-path review QA-03a, LOW-1: the request mint must be the collateral custody's mint for longs as well as shorts.
test('LOW-1: a long request whose mint is not the market custody mint does not decode', async () => {
  const vault = PublicKey.unique().toBase58();
  for (const symbol of ['SOL', 'BTC', 'ETH'] as const) {
    const custody = CUSTODIES[symbol], pos = positionAddress(vault, custody, custody, 'long');
    const data = Buffer.concat([INCREASE, u64(100_000_000n), u64(1_000_000_000n), Buffer.from([1]), u64(200_000_000n), Buffer.from([0]), u64(1n)]);
    for (const mint of [USDC, CUSTODY_MINTS[symbol === 'SOL' ? 'BTC' : 'SOL'], PublicKey.unique().toBase58()]) {
      assert.equal(decode(requestIx(vault, pos, custody, custody, mint, 1n, true, data)), null, `${symbol} with ${mint}`);
    }
    const action = decode(requestIx(vault, pos, custody, custody, CUSTODY_MINTS[symbol], 1n, true, data));
    assert.ok(action?.kind === 'perp.open' && action.collateral?.asset.mint === CUSTODY_MINTS[symbol]);
    const close = Buffer.concat([DECREASE, u64(0n), u64(0n), u64(90_000_000n), Buffer.from([0, 1, 1]), u64(2n)]);
    assert.equal(decode(requestIx(vault, pos, custody, custody, USDC, 2n, false, close)), null);
    assert.equal(decode(requestIx(vault, pos, custody, custody, CUSTODY_MINTS[symbol], 2n, false, close))?.kind, 'perp.close');
  }
  // The pins equal the mints the pinned mainnet custody accounts state.
  for (const symbol of ['SOL', 'BTC', 'ETH'] as const) assert.equal(custodyMetadata(recording.accounts[CUSTODIES[symbol]]!).mint, CUSTODY_MINTS[symbol]);
});

test('LOW-1: a long open or close refuses a custody whose mint differs from the pin', async () => {
  const c = context(), e = environment();
  const custody = c.store.get(CUSTODIES.SOL)!, data = Buffer.from(custody.dataB64, 'base64');
  new PublicKey(USDC).toBuffer().copy(data, 40);
  c.store.set(CUSTODIES.SOL, { ...custody, dataB64: data.toString('base64') });
  const long = quote({ expectedPrice: '130', limitPrice: '133' }); long.request.side = 'long';
  await assert.rejects(buildOpen(c, long, e), /pinned mint/);
});

test('explainError maps known Jupiter Perps error codes and returns null for unknown codes', () => {
  assert.equal(explainError(6015), 'notFilledYet');
  assert.equal(explainError(6033), 'venueRefusesFill');
  assert.equal(explainError(0), null);
});

// Note: Jupiter Perps BPF execution requires a matching PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu.so
// fixture; mainnet upgraded past pinned deploy slot 465131236, so this test verifies real Squads v4
// LiteSVM storage, compact message round-trip decoding, and approval without invoking Jupiter BPF.
test('LiteSVM Squads v4 stores, decodes, and approves Jupiter open and close InnerPlans', async () => {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const squad = setupMultisig(svm);
  const vault = squad.vaultPda.toBase58();
  const baseEnv = environment(vault);
  const p = position(baseEnv);
  const c = context([chainAccount(p.account, await positionBytes(baseEnv, '11000000'))]);

  const openPlan = await buildOpen(c, quote(), { ...baseEnv, transactionIndex: '1' });
  const closePlan = await buildClose(c, p, '1', 300, { ...baseEnv, transactionIndex: '2' });

  for (const [label, plan] of [['open', openPlan], ['close', closePlan]] as const) {
    const vt = createVaultTransaction(svm, squad, plan.instructions.map(asInstruction));
    assert.equal(vt.create.ok, true, `${label} vault_transaction_create`);
    requireSuccess(propose(svm, squad, vt.idx));
    requireSuccess(approve(svm, squad, vt.idx));

    const stored = decodeTransactionAccount(Uint8Array.from(svm.getAccount(vt.transactionPda)!.data));
    assert.equal(stored.kind, 'vault', label);
    assert.equal(stored.message.instructions.length, 1, label);
    const { accountKeys, numSigners, numWritableSigners, numWritableNonSigners } = stored.message;
    const rawIx = stored.message.instructions[0]!;
    const storedIx: Ix = {
      programId: accountKeys[rawIx.programIdIndex]!,
      keys: rawIx.accountIndexes.map(idx => ({
        pubkey: accountKeys[idx]!,
        isSigner: idx < numSigners,
        isWritable: idx < numSigners ? idx < numWritableSigners : idx < numSigners + numWritableNonSigners,
      })),
      dataB64: Buffer.from(rawIx.data).toString('base64'),
    };
    assert.deepEqual(decode(storedIx), plan.actions[0], `${label} stored Squads message round-trip`);
  }
});
