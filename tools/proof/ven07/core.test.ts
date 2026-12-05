import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
} from '@solana/spl-token';
import type { AccountInfo, Address, InnerPlan, Ix, VoteArgs } from '@opensquadron/contracts';
import {
  createSquadsCloseBuilders,
  createSquadsWriteBuilders,
  decodeSquadsAccount,
  squadronSnapshot,
} from '@opensquadron/squads';
import { advance, fundVaultUsdc, makeSvm, setupMultisig, tokenAmount } from '@opensquadron/testkit';
import { associatedTokenAddress, TOKEN_PROGRAM } from '@opensquadron/solana';
import { sha256Hex } from '@opensquadron/txcheck';
import {
  PHOENIX_ATB_HEADER,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_STATE,
  PHOENIX_GTI_HEADER,
  PHOENIX_MARKETS,
  PHOENIX_ORDER_FLAGS,
  PHOENIX_ORDER_SIDE,
  PHOENIX_SELF_TRADE,
  PhoenixWriteError,
  buildCreateAssociatedTokenAccountKitIx,
  buildDepositFundsKitIx,
  buildEmberDepositKitIx,
  buildEmberWithdrawKitIx,
  buildPlaceMarketOrderKitIx,
  buildSplTokenApproveKitIx,
  buildWithdrawFundsKitIx,
  kitToIx,
  phoenixSplineCollectionAddress,
  web3ToIx,
} from '@opensquadron/venue-phoenix';
// @ts-expect-error scripts/verify/files.mjs is plain JS without a .d.ts file
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  CAPS,
  PHOENIX_USDC_MINT,
  R1,
  SQUADS_PROGRAM_ID,
  annotateTx,
  assertR1Squadron,
  buildSweepPlan,
  checkFinalCap,
  checkPeakCap,
  compileVaultMessage,
  computeOneLotNotionalUsd,
  decodeBase58,
  decodePlanActions,
  decodeVaultPayload,
  encodeBase58,
  runSigningChecks,
  signCheckedBytes,
  verifyMemberAction,
  verifyVaultCreate,
  withExchangeVerifyRetry,
} from './core.ts';
import type { SigningRpc } from './core.ts';

test('R1 identities match proof/rig.json and proof/gates/x1a.json', () => {
  assert.equal(R1.traderPda, 'BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts');
  assert.equal(R1.vaultUsdcAta, 'FPy8V16BuTt1AQBny54aFg1JTDZbeBs7BEnkZhxWTKwS');
  assert.equal(R1.vaultPhoenixAta, 'A8sZej1jzvdp8DVHjGcLRVmCWDKsDQkvQRVfWWnExiXM');
  assert.equal(CAPS.peakRigSolLamports, 40_000_000n);
  assert.equal(CAPS.peakRigUsdcRaw, 5_500_000n);
  assert.equal(CAPS.finalRigSolLamports, 10_000_000n);
  assert.equal(CAPS.finalRigUsdcRaw, 100_000n);
  assert.equal(CAPS.maxPriorityFeeLamports, 20_000n);
});

test('computeOneLotNotionalUsd targets 1 base lot (0.01 SOL) using exact decimals', () => {
  assert.equal(computeOneLotNotionalUsd('56.66'), '0.85');
  assert.equal(computeOneLotNotionalUsd('61.66'), '0.93');
  assert.equal(computeOneLotNotionalUsd('100'), '1.5');
  assert.equal(computeOneLotNotionalUsd('200.01'), '3.01');
});

test('base58 encode/decode round trips 64-byte signatures with leading zeros', () => {
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i < 2 ? 0 : (i * 41) % 256));
  assert.deepEqual(decodeBase58(encodeBase58(bytes)), bytes);
});

test('peak and final spending caps refuse outflows over the binding limits', () => {
  checkPeakCap(30_000_000n, 5_000_000n, 10_000_000n, 500_000n);
  assert.throws(
    () => checkPeakCap(30_000_000n, 5_000_000n, 10_000_001n, 0n),
    /CAP_PEAK_SOL_EXCEEDED/,
  );
  assert.throws(
    () => checkPeakCap(0n, 5_000_000n, 0n, 500_001n),
    /CAP_PEAK_USDC_EXCEEDED/,
  );
  checkFinalCap(10_000_000n, 100_000n);
  assert.throws(() => checkFinalCap(10_000_001n, 0n), /CAP_FINAL_SOL_EXCEEDED/);
  assert.throws(() => checkFinalCap(0n, 100_001n), /CAP_FINAL_USDC_EXCEEDED/);
});

test('withExchangeVerifyRetry retries PhoenixWriteError(endpointMismatch) only', async () => {
  let calls = 0;
  const ok = await withExchangeVerifyRetry(
    'retry-test',
    async () => {
      calls++;
      if (calls < 3) throw new PhoenixWriteError('endpointMismatch', 'slot skew');
      return 'aligned';
    },
    { maxAttempts: 5, delayMs: 1 },
  );
  assert.equal(ok.result, 'aligned');
  assert.equal(ok.retries, 2);

  await assert.rejects(
    withExchangeVerifyRetry(
      'non-retryable',
      async () => {
        throw new PhoenixWriteError('insufficientUsdc', 'not enough');
      },
      { maxAttempts: 3, delayMs: 1 },
    ),
    /not enough/,
  );
});

test('Phoenix deposit, open, close, withdraw decode cleanly and render wording; bad delegate raises TOKEN_DELEGATE_OR_CLOSE', () => {
  const depositIxs: Ix[] = [
    kitToIx(
      buildCreateAssociatedTokenAccountKitIx({
        payer: R1.vault,
        owner: R1.vault,
        mint: PHOENIX_CANONICAL_MINT,
        ata: R1.vaultPhoenixAta,
      }),
    ),
    kitToIx(buildEmberDepositKitIx({ owner: R1.vault, amount: 5_000_000n })),
    kitToIx(
      buildDepositFundsKitIx({
        trader: R1.vault,
        traderAccount: R1.traderPda,
        amount: 5_000_000n,
        globalTraderIndex: [PHOENIX_GTI_HEADER],
        activeTraderBuffer: [PHOENIX_ATB_HEADER],
      }),
    ),
  ];
  const depositDecoded = decodePlanActions(depositIxs);
  assert.equal(depositDecoded.decoderUsed, 'phoenix-sequence');
  assert.deepEqual(depositDecoded.flags, []);
  assert.deepEqual(
    depositDecoded.actions.map((a) => a.kind),
    ['token.account.create', 'perp.collateral'],
  );
  assert.match(depositDecoded.wording[1]!.title, /Add 5 USDC to the Phoenix account/);

  const openIx = kitToIx(
    buildPlaceMarketOrderKitIx({
      trader: R1.vault,
      traderAccount: R1.traderPda,
      orderbook: PHOENIX_MARKETS.SOL,
      splineCollection: phoenixSplineCollectionAddress(PHOENIX_MARKETS.SOL),
      globalTraderIndex: [PHOENIX_GTI_HEADER],
      activeTraderBuffer: [PHOENIX_ATB_HEADER],
      orderPacket: {
        side: PHOENIX_ORDER_SIDE.Ask,
        priceInTicks: 5510n,
        numBaseLots: 1n,
        numQuoteLots: null,
        minBaseLotsToFill: 1n,
        minQuoteLotsToFill: 1n,
        selfTradeBehavior: PHOENIX_SELF_TRADE.Abort,
        matchLimit: null,
        clientOrderId: 1n,
        lastValidSlot: null,
        orderFlags: PHOENIX_ORDER_FLAGS.None,
        cancelExisting: false,
      },
    }),
  );
  const openDecoded = decodePlanActions([openIx]);
  assert.deepEqual(openDecoded.flags, []);
  assert.match(openDecoded.wording[0]!.title, /Open a short SOL position on Phoenix/);

  const closeIx = kitToIx(
    buildPlaceMarketOrderKitIx({
      trader: R1.vault,
      traderAccount: R1.traderPda,
      orderbook: PHOENIX_MARKETS.SOL,
      splineCollection: phoenixSplineCollectionAddress(PHOENIX_MARKETS.SOL),
      globalTraderIndex: [PHOENIX_GTI_HEADER],
      activeTraderBuffer: [PHOENIX_ATB_HEADER],
      orderPacket: {
        side: PHOENIX_ORDER_SIDE.Bid,
        priceInTicks: 5850n,
        numBaseLots: 1n,
        numQuoteLots: null,
        minBaseLotsToFill: 1n,
        minQuoteLotsToFill: 1n,
        selfTradeBehavior: PHOENIX_SELF_TRADE.Abort,
        matchLimit: null,
        clientOrderId: 2n,
        lastValidSlot: null,
        orderFlags: PHOENIX_ORDER_FLAGS.ReduceOnly,
        cancelExisting: false,
      },
    }),
  );
  const closeDecoded = decodePlanActions([closeIx]);
  assert.deepEqual(closeDecoded.flags, []);
  assert.match(closeDecoded.wording[0]!.title, /Close a short SOL position on Phoenix/);

  const withdrawIxs: Ix[] = [
    kitToIx(
      buildSplTokenApproveKitIx({
        owner: R1.vault,
        tokenAccount: R1.vaultPhoenixAta,
        delegate: PHOENIX_EMBER_STATE,
        amount: 5_000_000n,
      }),
    ),
    kitToIx(
      buildWithdrawFundsKitIx({
        trader: R1.vault,
        traderAccount: R1.traderPda,
        amount: 5_000_000n,
        globalTraderIndex: [PHOENIX_GTI_HEADER],
        activeTraderBuffer: [PHOENIX_ATB_HEADER],
      }),
    ),
    kitToIx(buildEmberWithdrawKitIx({ owner: R1.vault, amount: 5_000_000n })),
  ];
  const withdrawDecoded = decodePlanActions(withdrawIxs);
  assert.deepEqual(withdrawDecoded.flags, []);
  assert.equal(withdrawDecoded.actions.length, 1);
  assert.match(withdrawDecoded.wording[0]!.title, /Take 5 USDC out of the Phoenix account/);

  // Non-Ember delegate must raise TOKEN_DELEGATE_OR_CLOSE
  const badDelegateIxs: Ix[] = [
    kitToIx(
      buildSplTokenApproveKitIx({
        owner: R1.vault,
        tokenAccount: R1.vaultPhoenixAta,
        delegate: Keypair.generate().publicKey.toBase58(),
        amount: 5_000_000n,
      }),
    ),
    withdrawIxs[1]!,
    withdrawIxs[2]!,
  ];
  const badDecoded = decodePlanActions(badDelegateIxs);
  assert.ok(badDecoded.flags.some((f) => f.code === 'TOKEN_DELEGATE_OR_CLOSE'));

  // Compact vault message round trip fits well under Squads inline limit
  for (const [name, ixs] of [
    ['deposit', depositIxs],
    ['open', [openIx]],
    ['close', [closeIx]],
    ['withdraw', withdrawIxs],
  ] as const) {
    const plan: InnerPlan = {
      vaultIndex: 0,
      instructions: [...ixs],
      lookupTables: [],
      ephemeralSigners: 0,
      actions: decodePlanActions(ixs).actions,
    };
    const compact = compileVaultMessage(plan, R1.vault);
    assert.ok(compact.length > 0 && compact.length < 850, `${name} compact size ${compact.length}`);
    // Raw decode without compiled-flag normalization: the Phoenix decoder accepts the privileges a
    // compiled Squads message promotes (payerKey = vault writable signer), so it decodes clean too.
    const rawRoundTrip = decodeVaultPayload(compact);
    assert.deepEqual(rawRoundTrip.flags, [], `${name} raw compiled decode`);
    const roundTrip = decodeVaultPayload(compact, [], undefined, R1.vault);
    // Nothing to normalize: the raw decode above is already clean.
    assert.equal(roundTrip.compiledFlagNormalizationApplied, false);
    assert.deepEqual(roundTrip.flags, []);
  }
  // Tampered delegate must STILL raise TOKEN_DELEGATE_OR_CLOSE after Squads compilation + normalization
  const badCompact = compileVaultMessage(
    {
      vaultIndex: 0,
      instructions: badDelegateIxs,
      lookupTables: [],
      ephemeralSigners: 0,
      actions: badDecoded.actions,
    },
    R1.vault,
  );
  const badRoundTrip = decodeVaultPayload(badCompact, [], undefined, R1.vault);
  assert.ok(badRoundTrip.flags.some((f) => f.code === 'TOKEN_DELEGATE_OR_CLOSE'));
});

test('runSigningChecks refuses two-endpoint mismatch', async () => {
  const mismatchRpc: SigningRpc = {
    endpoint: 'https://a.example',
    async getAccount() { return null; },
    async getAccounts() { return []; },
    async readVerified() {
      return { accounts: [], read: { match: false, endpoints: ['https://a.example', 'https://b.example'], accounts: [] } };
    },
    async readClock() {
      return { clock: null, read: { match: false, endpoints: ['https://a.example', 'https://b.example'], slots: [1, 1] } };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1, slot: 1 }; },
    async simulate() { return { err: null, logs: [], slot: 1 }; },
    async send() { throw new Error('unused'); },
    async getSignatureStatuses() { return []; },
  };
  await assert.rejects(runSigningChecks(mismatchRpc, R1.multisig, '1'), /readVerified mismatch/);
});

test('1-of-1 Squads v4 lifecycle + WSOL rent-reclaim sweep works end-to-end in LiteSVM and direct native transfer to member is refused', async () => {
  const svm = makeSvm();
  const rig = Keypair.generate();
  const rigAddr = rig.publicKey.toBase58();
  svm.airdrop(rig.publicKey, 2_000_000_000n);

  const squad = setupMultisig(svm, {
    member: rig,
    threshold: 1,
    timeLock: 0,
    members: [{ key: rig.publicKey, permissions: { mask: 7 } }],
  });
  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const vaultUsdcAta = fundVaultUsdc(svm, squad, 5_000_000n).toBase58();
  svm.airdrop(squad.vaultPda, 20_000_000n);

  // Seed NATIVE_MINT (WSOL) as an initialized 9-decimal SPL mint in LiteSVM (present on mainnet)
  const wsolMintData = Buffer.alloc(82);
  wsolMintData[44] = 9; // decimals
  wsolMintData[45] = 1; // is_initialized
  svm.setAccount(NATIVE_MINT, {
    lamports: 1_461_600n,
    data: wsolMintData,
    owner: new PublicKey(TOKEN_PROGRAM),
    executable: false,
  });

  // Create rig USDC ATA and rig WSOL ATA at top level
  const rigUsdcAta = associatedTokenAddress(rigAddr, PHOENIX_USDC_MINT, TOKEN_PROGRAM);
  const rigWsolAta = associatedTokenAddress(rigAddr, NATIVE_MINT.toBase58(), TOKEN_PROGRAM);
  const initMsg = new TransactionMessage({
    payerKey: rig.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [
      createAssociatedTokenAccountIdempotentInstruction(
        rig.publicKey,
        new PublicKey(rigUsdcAta),
        rig.publicKey,
        new PublicKey(PHOENIX_USDC_MINT),
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        rig.publicKey,
        new PublicKey(rigWsolAta),
        rig.publicKey,
        NATIVE_MINT,
      ),
    ],
  }).compileToV0Message();
  const initTx = new VersionedTransaction(initMsg);
  initTx.sign([rig]);
  const initRes = svm.sendTransaction(initTx);
  assert.equal('err' in initRes && typeof initRes.err === 'function', false);
  advance(svm);

  const readAcc = (address: Address): AccountInfo | null => {
    const acc = svm.getAccount(new PublicKey(address));
    if (!acc) return null;
    return {
      address,
      owner: acc.owner.toBase58(),
      lamports: acc.lamports.toString(),
      executable: acc.executable,
      dataB64: Buffer.from(acc.data).toString('base64'),
      slot: Number(svm.getClock().slot),
    };
  };

  const svmRpc: SigningRpc = {
    endpoint: 'https://svm-a.example',
    async getAccount(key) { return readAcc(key); },
    async getAccounts(keys) { return keys.map(readAcc); },
    async readVerified(keys) {
      const slot = Number(svm.getClock().slot);
      const accounts = keys.map(readAcc);
      return {
        accounts,
        read: {
          match: true,
          endpoints: ['https://svm-a.example', 'https://svm-b.example'],
          accounts: keys.map((address, i) => {
            const raw = accounts[i] ? Buffer.from(accounts[i]!.dataB64, 'base64') : Buffer.alloc(0);
            const tagged = new Uint8Array(raw.length + 1);
            tagged[0] = accounts[i] ? 1 : 0;
            tagged.set(raw, 1);
            return { address, dataHash: sha256Hex(tagged), slot };
          }),
        },
      };
    },
    async readClock() {
      const c = svm.getClock();
      const slot = Number(c.slot);
      return {
        clock: { slot, epoch: Number(c.epoch), unixTimestamp: Number(c.unixTimestamp) },
        read: { match: true, endpoints: ['https://svm-a.example', 'https://svm-b.example'], slots: [slot, slot] },
      };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() {
      return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999, slot: Number(svm.getClock().slot) };
    },
    async simulate(txB64, opts) {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
      svm.inner.setSigverify(opts.sigVerify);
      try {
        const res = svm.inner.simulateVersionedTransaction(tx.serialize());
        const isFailed = 'err' in res && typeof res.err === 'function';
        const meta = res.meta();
        return {
          err: isFailed ? res.err().toString() : null,
          logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          slot: Number(svm.getClock().slot),
        };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
    async send(txB64) {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
      const res = svm.sendTransaction(tx);
      if ('err' in res && typeof res.err === 'function') {
        throw new Error(`SVM send failed: ${res.err().toString()}\n${res.meta().logs().join('\n')}`);
      }
      advance(svm);
      return encodeBase58(tx.signatures[0]!);
    },
    async getSignatureStatuses() { return []; },
  };

  // Sanity check squadronSnapshot helper (assertR1Squadron fails on random multisig as expected)
  const snap = squadronSnapshot(readAcc(multisig)!, [], [0], []);
  assert.throws(() => assertR1Squadron(snap), /Unexpected multisig/);

  const builders = createSquadsWriteBuilders(svmRpc, undefined, {
    maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
  });
  const closeBuilders = createSquadsCloseBuilders(svmRpc);

  // Proposal 1: direct native SOL transfer from vault -> rig (outer signer) is refused at execute by packages/squads
  const directSolIx = web3ToIx(
    SystemProgram.transfer({
      fromPubkey: squad.vaultPda,
      toPubkey: rig.publicKey,
      lamports: 1_000_000,
    }),
  );
  const directPlan: InnerPlan = {
    vaultIndex: 0,
    instructions: [directSolIx],
    lookupTables: [],
    ephemeralSigners: 0,
    actions: decodePlanActions([directSolIx]).actions,
  };
  const [directCreate] = await builders.createProposal({
    multisig,
    creator: rigAddr,
    plan: directPlan,
    alsoApprove: false,
  });
  const checkedDirectCreate = verifyVaultCreate(
    directCreate!,
    rigAddr,
    multisig,
    0,
    '1',
    compileVaultMessage(directPlan, vault),
  );
  await svmRpc.send(signCheckedBytes(checkedDirectCreate.checkedBytes, rig).signedB64);
  const srDirect = await runSigningChecks(svmRpc, multisig, '1');
  const directVote = await builders.vote({
    multisig,
    index: '1',
    member: rigAddr,
    vote: 'approve',
    expectedTransactionHash: srDirect.transactionAccountHash,
  } as VoteArgs);
  await svmRpc.send(signCheckedBytes(verifyMemberAction(directVote, rigAddr, 'approve', srDirect).checkedBytes, rig).signedB64);
  await assert.rejects(
    builders.execute({ multisig, index: '1', member: rigAddr }),
    /Remaining accounts cannot contain an outer signer/,
  );

  // Proposal 2: WSOL rent-reclaim sweep passes packages/squads + packages/txcheck + @opensquadron/decode
  const reclaimLamports = 12_000_000n;
  const sweepPlan = buildSweepPlan({
    vault,
    vaultIndex: 0,
    vaultUsdcAta,
    rigUsdcAta,
    usdcAmountRaw: 5_000_000n,
    vaultPhoenixAta: null,
    rigWsolAta,
    reclaimSolLamports: reclaimLamports,
  });
  const [sweepCreate] = await builders.createProposal({
    multisig,
    creator: rigAddr,
    plan: sweepPlan,
    alsoApprove: false,
  });
  const checkedSweepCreate = verifyVaultCreate(
    sweepCreate!,
    rigAddr,
    multisig,
    0,
    '2',
    compileVaultMessage(sweepPlan, vault),
  );
  assert.equal(checkedSweepCreate.verifyPreparedResult.ok, true);
  await svmRpc.send(signCheckedBytes(checkedSweepCreate.checkedBytes, rig).signedB64);

  const srSweep = await runSigningChecks(svmRpc, multisig, '2');
  assert.equal(srSweep.status, 'active');
  assert.equal(srSweep.decoderUsed, 'core-registry');
  assert.equal(srSweep.actions.length, 2);
  assert.match(srSweep.wording[0]!.title, /Send 5 USDC/);
  assert.match(srSweep.wording[1]!.title, /Send 0\.012 SOL/);

  const sweepVote = await builders.vote({
    multisig,
    index: '2',
    member: rigAddr,
    vote: 'approve',
    expectedTransactionHash: srSweep.transactionAccountHash,
  } as VoteArgs);
  await svmRpc.send(signCheckedBytes(verifyMemberAction(sweepVote, rigAddr, 'approve', srSweep).checkedBytes, rig).signedB64);

  const srSweepExec = await runSigningChecks(svmRpc, multisig, '2');
  assert.equal(srSweepExec.status, 'approved');
  const sweepExec = await builders.execute({ multisig, index: '2', member: rigAddr });
  await svmRpc.send(signCheckedBytes(verifyMemberAction(sweepExec, rigAddr, 'execute', srSweepExec).checkedBytes, rig).signedB64);

  // Close proposal 2 accounts (rent reclaimed to vault)
  const srSweepClose = await runSigningChecks(svmRpc, multisig, '2');
  assert.equal(srSweepClose.status, 'executed');
  const sweepClose = await closeBuilders.close({ multisig, index: '2', payer: rigAddr });
  await svmRpc.send(signCheckedBytes(verifyMemberAction(sweepClose, rigAddr, 'close', srSweepClose).checkedBytes, rig).signedB64);

  // Unwrap rigWsolAta back to rig native SOL
  const rigSolBeforeUnwrap = svm.getAccount(rig.publicKey)!.lamports;
  const wsolLamports = svm.getAccount(new PublicKey(rigWsolAta))!.lamports;
  const unwrapMsg = new TransactionMessage({
    payerKey: rig.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [
      createSyncNativeInstruction(new PublicKey(rigWsolAta)),
      createCloseAccountInstruction(new PublicKey(rigWsolAta), rig.publicKey, rig.publicKey),
    ],
  }).compileToV0Message();
  const unwrapTx = new VersionedTransaction(unwrapMsg);
  unwrapTx.sign([rig]);
  const unwrapRes = svm.sendTransaction(unwrapTx);
  assert.equal('err' in unwrapRes && typeof unwrapRes.err === 'function', false);
  advance(svm);

  assert.equal(svm.getAccount(new PublicKey(rigWsolAta)), null);
  assert.equal(tokenAmount(svm, new PublicKey(rigUsdcAta)), 5_000_000n);
  assert.equal(tokenAmount(svm, new PublicKey(vaultUsdcAta)), 0n);
  const rigSolAfterUnwrap = svm.getAccount(rig.publicKey)!.lamports;
  assert.equal(rigSolAfterUnwrap - rigSolBeforeUnwrap, wsolLamports - 5_000n);
  assert.ok(wsolLamports > reclaimLamports && wsolLamports - reclaimLamports >= 1_000_000n);

  // Keep decodeSquadsAccount exercised
  const msFinal = decodeSquadsAccount(readAcc(multisig)!, 'Multisig');
  assert.equal(msFinal.transactionIndex.toString(), '2');
});

test('annotated proof entries (including settlement fillSig) pass scripts/verify/files.mjs', () => {
  const sig = encodeBase58(Uint8Array.from({ length: 64 }, (_, i) => (i + 13) % 251));
  const doc = {
    steps: {
      fund: annotateTx(sig, TOKEN_PROGRAM, R1.rig, null),
      'create-rig-wsol': annotateTx(sig, ASSOCIATED_TOKEN_PROGRAM_ID, R1.rig, null),
      'deposit-execute': annotateTx(sig, SQUADS_PROGRAM_ID, R1.rig, null),
    },
    proposals: {
      open: {
        settlement: {
          state: 'filled',
          fillSig: sig,
          programId: SQUADS_PROGRAM_ID,
          signer: R1.rig,
          expectedError: null,
        },
      },
    },
  };
  const entries = proofEntries(doc, 'proof/ven07.json');
  assert.equal(entries.length, 4);
  assert.equal(entries[3]!.programId, SQUADS_PROGRAM_ID);

  if (existsSync('proof/ven07.json')) {
    const liveDoc = JSON.parse(readFileSync('proof/ven07.json', 'utf8'));
    const liveEntries = proofEntries(liveDoc, 'proof/ven07.json');
    assert.ok(liveEntries.length >= 16, `expected >= 16 annotated signatures, got ${liveEntries.length}`);
  }
});
