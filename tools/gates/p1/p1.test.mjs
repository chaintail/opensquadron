// Offline tests for G-P1: pure helpers, spending/fee cap guards, verifier & venue-registry compatibility,
// and an end-to-end LiteSVM rehearsal of the exact bilateral R1 sequence (including Squads rent close & sweep).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import * as multisig from '@sqds/multisig';
import {
  advance,
  makeSvm,
  PERC as TK_PERC,
  requireSuccess,
  sendV0,
  shimConnection,
  SQUADS as TK_SQUADS,
  tokenAmount,
} from '@opensquadron/testkit';
import { createVenueRegistry } from '@opensquadron/venues';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  CAPS,
  PERC,
  RIG_DEFAULTS,
  SIDE_LONG,
  SIDE_SHORT,
  SQUADS_PROGRAM,
  TRADE_MODE_CLOSE,
  TRADE_MODE_OPEN,
  USDC_MINT,
  bilateralTradeIx,
  buildAnnotatedTxRecord,
  checkSpendingCap,
  closeAccountIx,
  computeBilateralCounterpartyDeposit,
  computePriorityFeeMicroLamports,
  depositCollateralIx,
  formatMarketSummary,
  initPortfolioIx,
  isOnCurveAddress,
  legCloseCap,
  parseAmmCtx,
  parseMarket,
  parsePortfolio,
  summarizeOwnerScan,
  withdrawCollateralIx,
} from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROOF_PATH = resolve(HERE, '../../../proof/gates/p1.json');

test('spending cap and priority fee cap enforce hard limits', () => {
  assert.doesNotThrow(() => checkSpendingCap({ lamports: 30_000_000n, usdc: 3_000_000n }, { lamports: 10_000_000n, usdc: 1_000_000n }));
  assert.throws(() => checkSpendingCap({ lamports: 35_000_000n, usdc: 0n }, { lamports: 5_000_001n, usdc: 0n }), /lamports/);
  assert.throws(() => checkSpendingCap({ lamports: 0n, usdc: 3_000_000n }, { lamports: 0n, usdc: 1_000_001n }), /usdc/);

  const fee = computePriorityFeeMicroLamports(180_000, 10_000n);
  assert.ok(fee.priorityFeeLamports <= CAPS.priorityFeeLamports);
  const capped = computePriorityFeeMicroLamports(200_000, 999_999n);
  assert.ok(capped.priorityFeeLamports <= CAPS.priorityFeeLamports);
});

test('bilateral counterparty deposit stays under 4 USDC peak cap and covers IM + fee', () => {
  const mkt = { markPrice: 48_500_000_000n, imBps: 1000n, tradeFeeBps: 2n };
  const calc = computeBilateralCounterpartyDeposit(mkt, 100n);
  assert.equal(calc.deposit, 950_000n);
  assert.ok(CAPS.vaultDepositUsdc + calc.deposit <= CAPS.usdc);
  assert.ok(calc.deposit > calc.minRequired + 250_000n);

  assert.throws(() => computeBilateralCounterpartyDeposit({ markPrice: 120_000_000_000n, imBps: 1000n, tradeFeeBps: 2n }, 100n));
});

test('off-curve owner scanner distinguishes vault PDA from ed25519 keys', () => {
  assert.equal(isOnCurveAddress(RIG_DEFAULTS.rig.toBase58()), true);
  assert.equal(isOnCurveAddress(RIG_DEFAULTS.r1Vault.toBase58()), false);
  const scan = summarizeOwnerScan([
    { portfolio: Keypair.generate().publicKey.toBase58(), owner: RIG_DEFAULTS.rig.toBase58() },
    { portfolio: Keypair.generate().publicKey.toBase58(), owner: RIG_DEFAULTS.r1Vault.toBase58() },
  ]);
  assert.equal(scan.portfolioCount, 2);
  assert.equal(scan.uniqueOwnerCount, 2);
  assert.equal(scan.offCurveCount, 1);
  assert.equal(scan.offCurve[0].owner, RIG_DEFAULTS.r1Vault.toBase58());
});

test('LiteSVM end-to-end rehearsal of exact G-P1 bilateral flow stays within caps and leaves zero leftovers', async () => {
  const svm = makeSvm({ snapshot: 'percolator', programs: [TK_SQUADS.program, TK_PERC.core, TK_PERC.matcher] });
  const rig = Keypair.generate();
  const createKey = Keypair.generate();
  svm.airdrop(rig.publicKey, 1_000_000_000n);

  // Create R1-like 1-of-1 multisig with rentCollector = vault 0, threshold = 1, timeLock = 0.
  const cfg = svm.getAccount(TK_SQUADS.programConfig);
  const treasury = new PublicKey(cfg.data.subarray(48, 80));
  if (!svm.getAccount(treasury)) svm.airdrop(treasury, 1_000_000_000n);
  const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [vaultPda] = multisig.getVaultPda({ multisigPda: msPda, index: 0 });
  requireSuccess(
    sendV0(svm, rig, [rig, createKey], [
      multisig.instructions.multisigCreateV2({
        treasury,
        createKey: createKey.publicKey,
        creator: rig.publicKey,
        multisigPda: msPda,
        configAuthority: null,
        threshold: 1,
        members: [{ key: rig.publicKey, permissions: multisig.types.Permissions.all() }],
        timeLock: 0,
        rentCollector: vaultPda,
      }),
    ]),
  );
  advance(svm);

  // Pre-create rig USDC ATA (25 USDC) and vault USDC ATA (0 USDC) like mainnet after F-06b.
  const rigAta = getAssociatedTokenAddressSync(USDC_MINT, rig.publicKey);
  const vaultAta = getAssociatedTokenAddressSync(USDC_MINT, vaultPda, true);
  requireSuccess(
    sendV0(svm, rig, [rig], [
      createAssociatedTokenAccountIdempotentInstruction(rig.publicKey, rigAta, rig.publicKey, USDC_MINT),
      createAssociatedTokenAccountIdempotentInstruction(rig.publicKey, vaultAta, vaultPda, USDC_MINT),
    ]),
  );
  const rigAtaAcc = svm.getAccount(rigAta);
  const rigAtaData = Buffer.from(rigAtaAcc.data);
  rigAtaData.writeBigUInt64LE(25_000_000n, 64);
  svm.setAccount(rigAta, { ...rigAtaAcc, data: rigAtaData });
  advance(svm);

  // Verify snapshot AMM close path is false via our parsers.
  const btcMkt0 = parseMarket(svm.getAccount(PERC.btcMarket).data);
  const lp0 = parsePortfolio(svm.getAccount(PERC.lpPortfolio).data);
  const ctx0 = parseAmmCtx(svm.getAccount(PERC.ammCtx).data);
  const summary0 = formatMarketSummary(btcMkt0, svm.getClock().slot, lp0, ctx0.paused);
  assert.equal(summary0.closeOfShortAllowed, false);

  const startRigLamports = svm.getAccount(rig.publicKey).lamports;
  const startRigUsdc = tokenAmount(svm, rigAta);
  let peakLamportsOut = 0n;
  let peakUsdcOut = 0n;
  const track = () => {
    const outL = startRigLamports - svm.getAccount(rig.publicKey).lamports;
    const outU = startRigUsdc - tokenAmount(svm, rigAta);
    if (outL > peakLamportsOut) peakLamportsOut = outL;
    if (outU > peakUsdcOut) peakUsdcOut = outU;
    assert.ok(outL <= CAPS.lamports, `SOL outflow ${outL} exceeded cap ${CAPS.lamports}`);
    assert.ok(outU <= CAPS.usdc, `USDC outflow ${outU} exceeded cap ${CAPS.usdc}`);
  };

  const rent = svm.minimumBalanceForRentExemption(BigInt(CAPS.portfolioSpace));
  const cpCalc = computeBilateralCounterpartyDeposit(btcMkt0, CAPS.tradeQty);

  // 1. Fund R1 vault with rent SOL + 3 USDC
  requireSuccess(
    sendV0(svm, rig, [rig], [
      SystemProgram.transfer({ fromPubkey: rig.publicKey, toPubkey: vaultPda, lamports: Number(rent) }),
      createTransferCheckedInstruction(rigAta, USDC_MINT, vaultAta, rig.publicKey, CAPS.vaultDepositUsdc, 6),
    ]),
  );
  advance(svm);
  track();

  // 2. Rig-owned counterparty portfolio setup
  const cpKp = Keypair.generate();
  requireSuccess(
    sendV0(svm, rig, [rig, cpKp], [
      SystemProgram.createAccount({
        fromPubkey: rig.publicKey,
        newAccountPubkey: cpKp.publicKey,
        lamports: Number(rent),
        space: CAPS.portfolioSpace,
        programId: PERC.core,
      }),
      initPortfolioIx(cpKp.publicKey, rig.publicKey),
      depositCollateralIx(cpKp.publicKey, rig.publicKey, rigAta, cpCalc.deposit),
    ]),
  );
  advance(svm);
  track();

  let txIndex = 0n;
  const runVt = async (inner, ephemeralSigners = 0) => {
    txIndex += 1n;
    const [txPda] = multisig.getTransactionPda({ multisigPda: msPda, index: txIndex });
    const [propPda] = multisig.getProposalPda({ multisigPda: msPda, transactionIndex: txIndex });
    const msg = new TransactionMessage({
      payerKey: vaultPda,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: inner,
    });
    requireSuccess(
      sendV0(svm, rig, [rig], [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 180_000 }),
        multisig.instructions.vaultTransactionCreate({
          multisigPda: msPda,
          transactionIndex: txIndex,
          creator: rig.publicKey,
          rentPayer: rig.publicKey,
          vaultIndex: 0,
          ephemeralSigners,
          transactionMessage: msg,
          addressLookupTableAccounts: [],
        }),
        multisig.instructions.proposalCreate({
          multisigPda: msPda,
          transactionIndex: txIndex,
          creator: rig.publicKey,
          rentPayer: rig.publicKey,
        }),
        multisig.instructions.proposalApprove({
          multisigPda: msPda,
          transactionIndex: txIndex,
          member: rig.publicKey,
        }),
      ]),
    );
    advance(svm);
    track();

    const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({
      connection: shimConnection(svm),
      multisigPda: msPda,
      transactionIndex: txIndex,
      member: rig.publicKey,
    });
    const execRes = requireSuccess(
      sendV0(svm, rig, [rig], [ComputeBudgetProgram.setComputeUnitLimit({ units: 180_000 }), instruction], 'execute', lookupTableAccounts),
    );
    advance(svm);
    track();
    return { idx: txIndex, txPda, propPda, execRes };
  };

  // 3. VT-open
  const [e0Pda] = multisig.getEphemeralSignerPda({
    transactionPda: multisig.getTransactionPda({ multisigPda: msPda, index: 1n })[0],
    ephemeralSignerIndex: 0,
  });
  const vtOpen = await runVt(
    [
      SystemProgram.createAccount({
        fromPubkey: vaultPda,
        newAccountPubkey: e0Pda,
        lamports: Number(rent),
        space: CAPS.portfolioSpace,
        programId: PERC.core,
      }),
      initPortfolioIx(e0Pda, vaultPda),
      depositCollateralIx(e0Pda, vaultPda, vaultAta, CAPS.vaultDepositUsdc),
      bilateralTradeIx({
        market: PERC.btcMarket,
        longPortfolio: cpKp.publicKey,
        longOwner: rig.publicKey,
        shortPortfolio: e0Pda,
        shortOwner: vaultPda,
        mode: TRADE_MODE_OPEN,
        qty: CAPS.tradeQty,
        execPrice: 0n,
      }),
    ],
    1,
  );
  const e0AfterOpen = parsePortfolio(svm.getAccount(e0Pda).data);
  assert.equal(e0AfterOpen.owner, vaultPda.toBase58());
  assert.equal(isOnCurveAddress(e0AfterOpen.owner), false);
  assert.equal(e0AfterOpen.legCount, 1);
  assert.equal(e0AfterOpen.legs[0].side, SIDE_SHORT);

  // 4. VT-close
  const btcMkt1 = parseMarket(svm.getAccount(PERC.btcMarket).data);
  const cpAfterOpen = parsePortfolio(svm.getAccount(cpKp.publicKey).data);
  const capVault = legCloseCap(btcMkt1, e0AfterOpen, PERC.btcMarket.toBase58(), SIDE_SHORT);
  const capCp = legCloseCap(btcMkt1, cpAfterOpen, PERC.btcMarket.toBase58(), SIDE_LONG);
  const closeQty = capVault < capCp ? capVault : capCp;
  assert.equal(closeQty, 100n);

  const vtClose = await runVt([
    bilateralTradeIx({
      market: PERC.btcMarket,
      longPortfolio: cpKp.publicKey,
      longOwner: rig.publicKey,
      shortPortfolio: e0Pda,
      shortOwner: vaultPda,
      mode: TRADE_MODE_CLOSE,
      qty: closeQty,
      execPrice: 0n,
    }),
  ]);
  assert.equal(parsePortfolio(svm.getAccount(e0Pda).data).legCount, 0);

  // 5. Counterparty exit before VT-exit
  const cpAfterClose = parsePortfolio(svm.getAccount(cpKp.publicKey).data);
  requireSuccess(
    sendV0(svm, rig, [rig], [
      withdrawCollateralIx(cpKp.publicKey, rig.publicKey, rigAta, cpAfterClose.capital, []),
      closeAccountIx(cpKp.publicKey, rig.publicKey, rig.publicKey),
    ]),
  );
  advance(svm);
  track();
  assert.equal(svm.getAccount(cpKp.publicKey), null);

  // 6. VT-exit
  const e0AfterClose = parsePortfolio(svm.getAccount(e0Pda).data);
  const vtExit = await runVt([
    withdrawCollateralIx(e0Pda, vaultPda, vaultAta, e0AfterClose.capital, []),
    closeAccountIx(e0Pda, vaultPda, vaultPda),
  ]);
  assert.equal(svm.getAccount(e0Pda), null);
  assert.equal(tokenAmount(svm, vaultAta), e0AfterClose.capital);
  assert.ok(CAPS.vaultDepositUsdc - e0AfterClose.capital <= CAPS.vaultReturnToleranceUsdc);

  // 7. Close the 3 executed Squads VaultTransaction + Proposal pairs -> rent returns to vaultPda
  let reclaimedLamports = 0n;
  for (const vt of [vtOpen, vtClose, vtExit]) {
    reclaimedLamports += svm.getAccount(vt.txPda).lamports + svm.getAccount(vt.propPda).lamports;
  }
  requireSuccess(
    sendV0(
      svm,
      rig,
      [rig],
      [vtOpen, vtClose, vtExit].map((vt) =>
        multisig.instructions.vaultTransactionAccountsClose({
          multisigPda: msPda,
          rentCollector: vaultPda,
          transactionIndex: vt.idx,
        }),
      ),
    ),
  );
  advance(svm);
  track();

  // 8. VT-sweep USDC + reclaimed SOL back to rig
  const sweepSol = rent + reclaimedLamports;
  assert.equal(svm.getAccount(vaultPda).lamports, sweepSol);
  await runVt([
    createTransferCheckedInstruction(vaultAta, USDC_MINT, rigAta, vaultPda, e0AfterClose.capital, 6),
    SystemProgram.transfer({ fromPubkey: vaultPda, toPubkey: rig.publicKey, lamports: Number(sweepSol) }),
  ]);

  // Verify zero leftovers in vault and Percolator, and final rig outflow well under caps.
  assert.equal(svm.getAccount(vaultPda), null);
  assert.equal(tokenAmount(svm, vaultAta), 0n);
  assert.equal(svm.getAccount(e0Pda), null);
  assert.equal(svm.getAccount(cpKp.publicKey), null);
  const netLamportsOut = startRigLamports - svm.getAccount(rig.publicKey).lamports;
  const netUsdcOut = startRigUsdc - tokenAmount(svm, rigAta);
  assert.ok(peakLamportsOut < 35_000_000n, `expected peak SOL < 0.035 SOL, got ${peakLamportsOut}`);
  assert.ok(netLamportsOut < 7_000_000n, `expected net SOL < 0.007 SOL, got ${netLamportsOut}`);
  assert.ok(netUsdcOut < 5_000n, `expected net USDC < 0.005 USDC, got ${netUsdcOut}`);
});

test('proof/gates/p1.json (when present) passes verifier annotation rules and venue gate parser', async () => {
  if (!existsSync(PROOF_PATH)) return;
  const text = readFileSync(PROOF_PATH, 'utf8');
  const doc = JSON.parse(text);
  const entries = proofEntries(doc, PROOF_PATH);
  if (doc.status === 'pass') {
    assert.ok(entries.length >= 4, 'passing proof must contain annotated execute signatures');
    const stubVenue = {
      id: 'percolator',
      capabilities: {
        maturity: 'experimental',
        markets: ['BTC-PERP', 'ETH-PERP'],
        onboarding: 'none',
        carryModel: 'funding',
        settle: 'sync',
        collateralMint: USDC_MINT.toBase58(),
      },
      status: async () => ({ ok: true, tradable: true, closePath: true, reasons: [], pins: {} }),
      markets: async () => [],
      positions: async () => [],
      quote: async () => { throw new Error('unused'); },
      buildOpen: async () => { throw new Error('unused'); },
      buildClose: async () => { throw new Error('unused'); },
      buildOuterPrelude: async () => { throw new Error('unused'); },
      decode: () => null,
      explainError: () => null,
      settlement: async () => ({ state: 'filled' }),
    };
    const registry = createVenueRegistry({
      venues: [stubVenue],
      readGateFile: async (p) => (p === 'proof/gates/p1.json' ? text : null),
    });
    const status = await registry.status({}, 'percolator');
    assert.equal(status.tradable, true);
    assert.deepEqual(status.reasons, []);
    assert.equal(doc.acceptanceChecks?.afterOpenOwnerEqualsVault, true);
    assert.equal(doc.acceptanceChecks?.afterExitVaultPortfolioClosed, true);
    assert.equal(doc.acceptanceChecks?.vaultUsdcBackWithinTolerance, true);
  }
});

test('buildAnnotatedTxRecord satisfies verifier proofEntries schema', () => {
  const sig = '24FhfeYD5j6o2oJ7LbXYHtNAbU6Vj9ZW2aB6FoqSDaVvdUaCp4axHXNkfs68EmnunxhQXERwecDaicCCrc7ziMrZ';
  const rec = buildAnnotatedTxRecord({
    name: 'vt-open-execute',
    signature: sig,
    programId: SQUADS_PROGRAM.toBase58(),
    signer: RIG_DEFAULTS.rig.toBase58(),
    expectedError: null,
    slot: 477500000,
    txBytes: 683,
    accountCount: 17,
    computeUnits: 50525,
    maxInvokeDepth: 3,
    feeLamports: 15000n,
    priorityFeeLamports: 10000n,
    rigOutflowLamports: 15000n,
    rigOutflowUsdc: 0n,
    before: null,
    after: null,
    simulation: { error: null, unitsConsumed: 50525 },
  });
  const entries = proofEntries({ transactions: [rec] }, 'p1.json');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].signature, sig);
});
