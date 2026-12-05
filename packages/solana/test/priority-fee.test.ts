import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TransactionExpiredError as ContractsTransactionExpiredError,
  isTransactionExpiredError as contractsIsTransactionExpiredError,
} from '@opensquadron/contracts';
import type { ConfirmationClassification, PriorityFeeOptions } from '@opensquadron/contracts';
import {
  DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS,
  DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  SolanaRpc,
  TransactionExpiredError,
  clampPriorityFee,
  classifyConfirmationStatus,
  isTransactionExpiredError,
} from '../src/index.ts';
import { A, ENDPOINTS, SIG, epochInfo, fixture, withContext } from './support.ts';

test('CR-1: fee 0 from quiet Squads accounts yields the default floor (10,000 micro-lamports/CU)', async () => {
  const { rpc } = fixture(() => [
    { slot: 477536290, prioritizationFee: 0n },
    { slot: 477536291, prioritizationFee: 0n },
    { slot: 477536292, prioritizationFee: 0n },
  ]);
  const reading = await rpc.getPriorityFee([A]);
  assert.equal(reading.value, DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS.toString());
  assert.equal(reading.value, '10000');
  assert.equal(reading.source, 'chain');
  assert.equal(reading.stale, false);
});

test('CR-1: a priority fee spike above the default ceiling yields the ceiling (50,000 micro-lamports/CU)', async () => {
  const { rpc } = fixture(() => [
    { slot: 477536290, prioritizationFee: 250_000n },
    { slot: 477536291, prioritizationFee: 1_500_000n },
  ]);
  const reading = await rpc.getPriorityFee([A]);
  assert.equal(reading.value, DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS.toString());
  assert.equal(reading.value, '50000');
});

test('CR-1: two endpoints disagreeing uses the higher fee within the ceiling', async () => {
  // Endpoint 0 reports 0 (quiet accounts), endpoint 1 reports 25,000 -> picks 25,000 from endpoint 1.
  const quietVsMid = fixture(call =>
    call.endpoint === ENDPOINTS[0]
      ? [{ slot: 100, prioritizationFee: 0n }]
      : [{ slot: 101, prioritizationFee: 25_000n }],
  );
  const mid = await quietVsMid.rpc.getPriorityFee([A]);
  assert.equal(mid.value, '25000');
  assert.equal(mid.endpoint, ENDPOINTS[1]);
  assert.equal(mid.slot, 101);
  assert.deepEqual(new Set(quietVsMid.calls.map(c => c.endpoint)), new Set(ENDPOINTS));

  // Endpoint 0 reports 32,000, endpoint 1 reports 12,000 -> picks 32,000 from endpoint 0.
  const highVsLow = fixture(call =>
    call.endpoint === ENDPOINTS[0]
      ? [{ slot: 200, prioritizationFee: 32_000n }]
      : [{ slot: 201, prioritizationFee: 12_000n }],
  );
  const high = await highVsLow.rpc.getPriorityFee([A]);
  assert.equal(high.value, '32000');
  assert.equal(high.endpoint, ENDPOINTS[0]);

  // Endpoint 0 reports 15,000, endpoint 1 spikes to 900,000 -> uses higher capped at ceiling 50,000.
  const spike = fixture(call =>
    call.endpoint === ENDPOINTS[0]
      ? [{ slot: 300, prioritizationFee: 15_000n }]
      : [{ slot: 301, prioritizationFee: 900_000n }],
  );
  const capped = await spike.rpc.getPriorityFee([A]);
  assert.equal(capped.value, '50000');
  assert.equal(capped.endpoint, ENDPOINTS[1]);

  // One endpoint temporarily unavailable -> uses the healthy endpoint within [floor, ceiling].
  const degraded = fixture(call =>
    call.endpoint === ENDPOINTS[0]
      ? new Response('', { status: 503 })
      : [{ slot: 400, prioritizationFee: 18_000n }],
  );
  const healthy = await degraded.rpc.getPriorityFee([A]);
  assert.equal(healthy.value, '18000');
  assert.equal(healthy.endpoint, ENDPOINTS[1]);
});

test('CR-1: custom floor and ceiling options work at client and call level and reject invalid bounds locally', async () => {
  const { rpc } = fixture(() => [{ slot: 100, prioritizationFee: 5_000n }], {
    priorityFee: { floorMicroLamports: '12000', ceilingMicroLamports: '40000' },
  });
  assert.equal((await rpc.getPriorityFee([A])).value, '12000');
  assert.equal((await rpc.getPriorityFee([A], 75, { floorMicroLamports: 2_000n, ceilingMicroLamports: 4_000n })).value, '4000');
  assert.equal(clampPriorityFee('0'), 10_000n);
  assert.equal(clampPriorityFee('999999'), 50_000n);
  assert.equal(clampPriorityFee('25000'), 25_000n);

  assert.throws(() => new SolanaRpc(ENDPOINTS, { priorityFee: { floorMicroLamports: 60_000n, ceilingMicroLamports: 50_000n } }), /exceed ceiling/);
  assert.throws(() => clampPriorityFee('10.5' as never), /Invalid/);
  await assert.rejects(rpc.getPriorityFee([A], 75, { floorMicroLamports: -1n }), /Invalid/);
});

test('CR-1: expiry classification from recorded status responses distinguishes expired safe-to-rebuild, landed, failed, and pending', () => {
  // Recorded RPC getSignatureStatuses response for an unlanded expired tx: { context: { slot }, value: [null] }
  const recordedExpired = classifyConfirmationStatus({
    signature: SIG,
    status: null,
    desiredCommitment: 'confirmed',
    blockHeight: 455_000_200,
    lastValidBlockHeight: 455_000_050,
    everSeen: false,
  });
  assert.deepEqual(recordedExpired, {
    state: 'expired',
    safeToRebuild: true,
    resendAllowed: false,
    reason: 'expired, safe to rebuild',
    signature: SIG,
    lastValidBlockHeight: 455_000_050,
    blockHeight: 455_000_200,
  });

  // Previously observed landing must never be classified as expired on a transient null poll.
  const seenBefore = classifyConfirmationStatus({
    signature: SIG,
    status: null,
    desiredCommitment: 'finalized',
    blockHeight: 455_000_200,
    lastValidBlockHeight: 455_000_050,
    everSeen: true,
  });
  assert.deepEqual(seenBefore, { state: 'pending', landed: true });

  // Recorded confirmed status is confirmed (never expired).
  const recordedConfirmed = classifyConfirmationStatus({
    signature: SIG,
    status: { signature: SIG, slot: 477536844, confirmationStatus: 'confirmed', err: null },
    desiredCommitment: 'confirmed',
    blockHeight: 455_000_200,
    lastValidBlockHeight: 455_000_050,
  });
  assert.equal(recordedConfirmed.state, 'confirmed');

  // Recorded on-chain failure is failed (never safe-to-rebuild expiry).
  const recordedFailed = classifyConfirmationStatus({
    signature: SIG,
    status: { signature: SIG, slot: 477536844, confirmationStatus: 'confirmed', err: '{"InstructionError":[3,{"Custom":6004}]}' },
    desiredCommitment: 'confirmed',
    blockHeight: 455_000_200,
    lastValidBlockHeight: 455_000_050,
  });
  assert.equal(recordedFailed.state, 'failed');
});

test('CR-1: confirm and sendAndConfirm report unlanded expiry as TransactionExpiredError and never resend blindly', async () => {
  const { rpc, calls } = fixture(call => {
    if (call.method === 'sendTransaction') return SIG;
    if (call.method === 'getEpochInfo') return epochInfo(455_000_200, 477_536_450);
    if (call.method === 'getBlockHeight') return 455_000_200;
    return withContext([null], 477536450);
  });

  await assert.rejects(
    rpc.sendAndConfirm('AQID', { lastValidBlockHeight: 455_000_050, pollIntervalMs: 0, timeoutMs: 5_000 }),
    (error: unknown) => {
      assert.equal(TransactionExpiredError, ContractsTransactionExpiredError);
      assert.equal(isTransactionExpiredError(error), true);
      assert.equal(contractsIsTransactionExpiredError(error), true);
      assert.ok(error instanceof TransactionExpiredError);
      assert.ok(error instanceof ContractsTransactionExpiredError);
      assert.equal(error.code, 'TX_EXPIRED');
      assert.equal(error.safeToRebuild, true);
      assert.equal(error.resendAllowed, false);
      assert.equal(error.action, 'rebuild_with_fresh_blockhash');
      assert.equal(error.signature, SIG);
      assert.equal(error.lastValidBlockHeight, 455_000_050);
      assert.equal(error.blockHeight, 455_000_200);
      assert.match(error.message, /expired, safe to rebuild/i);
      return true;
    },
  );
  // Sent once only — never resent blindly after blockhash expiry.
  assert.equal(calls.filter(c => c.method === 'sendTransaction').length, 1);

  const feeOpts: PriorityFeeOptions = { floorMicroLamports: '10000', ceilingMicroLamports: 50_000n };
  const classified: ConfirmationClassification = classifyConfirmationStatus({
    signature: SIG,
    status: null,
    desiredCommitment: 'confirmed',
    blockHeight: 455_000_200,
    lastValidBlockHeight: 455_000_050,
  });
  assert.equal(feeOpts.floorMicroLamports, '10000');
  assert.equal(classified.state, 'expired');
});
