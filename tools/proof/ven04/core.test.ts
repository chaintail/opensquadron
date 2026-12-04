import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { AccountInfo, Address, BuildEnv, Ctx, VoteArgs } from '@opensquadron/contracts';
import { simulateExecute } from '@opensquadron/decode';
import { associatedTokenAddress, TOKEN_PROGRAM } from '@opensquadron/solana';
import { createSquadsCloseBuilders, createSquadsWriteBuilders, squadronSnapshot } from '@opensquadron/squads';
import { advance, fundVaultUsdc, loadSnapshot, makeSvm, setupMultisig, tokenAmount } from '@opensquadron/testkit';
import { ephemeralSignerPda, sha256Hex, transactionPda } from '@opensquadron/txcheck';
import {
  createPercolatorReader,
  createPercolatorWrite,
  PERCOLATOR_MARKETS,
  PERCOLATOR_PROGRAM_ID,
  PERCOLATOR_USDC,
} from '@opensquadron/venue-percolator';
// @ts-expect-error scripts/verify/files.mjs is plain JS without a .d.ts file
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  annotateTx,
  assertR1Squadron,
  buildBilateralCreateFallback,
  buildCounterpartyExitIxs,
  buildCounterpartySetupIxs,
  buildOuterCoSignerExecuteFallback,
  buildRefreshLegIx,
  buildSweepInnerPlan,
  CAPS,
  checkEndNetCap,
  checkPeakSpendingCap,
  compileVaultMessage,
  computeBilateralCounterpartyDeposit,
  computeExactNotionalUsdForQty,
  computePriorityFeeMicroLamports,
  decodeWithProductPackages,
  encodeBase58,
  isOnCurveAddress,
  parsePercolatorMarket,
  parsePercolatorPortfolio,
  R1,
  runSigningChecks,
  signCheckedBytes,
  SQUADS_PROGRAM_ID,
  tightenQuoteLimitInward,
  toSdkInstruction,
  verifyNativePrepared,
  verifyWithAllowedCoSigner,
} from './core.ts';
import type { SigningRpc } from './core.ts';

test('spending caps and priority fee calculations enforce binding limits', () => {
  checkPeakSpendingCap({ lamports: 20_000_000n, usdc: 3_000_000n }, { lamports: 20_000_000n, usdc: 1_000_000n });
  assert.throws(
    () => checkPeakSpendingCap({ lamports: 20_000_000n, usdc: 3_000_000n }, { lamports: 20_000_001n, usdc: 0n }),
    /PEAK_SOL_CAP_EXCEEDED/,
  );
  assert.throws(
    () => checkPeakSpendingCap({ lamports: 0n, usdc: 3_050_000n }, { lamports: 0n, usdc: 950_001n }),
    /PEAK_USDC_CAP_EXCEEDED/,
  );

  checkEndNetCap(10_000_000n, 50_000n);
  assert.throws(() => checkEndNetCap(10_000_001n, 0n), /END_SOL_CAP_EXCEEDED/);
  assert.throws(() => checkEndNetCap(0n, 50_001n), /END_USDC_CAP_EXCEEDED/);

  const fee = computePriorityFeeMicroLamports(400_000, 20_000n);
  assert.ok(fee.priorityFeeLamports <= CAPS.maxPriorityFeeLamports);
  assert.equal(computeExactNotionalUsdForQty(45_669_456_772n, 100n), '4.566946');

  const cp = computeBilateralCounterpartyDeposit({ markPrice: 45_669_456_772n, imBps: 1000n, tradeFeeBps: 2n }, 100n);
  assert.equal(cp.deposit, 950_000n);
  assert.ok(CAPS.vaultDepositUsdc + cp.deposit <= CAPS.peakUsdc);
});

test('runSigningChecks refuses two-endpoint mismatch and clock disagreement', async () => {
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

test('annotated signature records satisfy scripts/verify/files.mjs proofEntries', () => {
  const fakeSig = encodeBase58(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : (i * 19) % 251)));
  const doc = {
    executeTransactions: {
      open: annotateTx(fakeSig, SQUADS_PROGRAM_ID, R1.rig, null),
    },
    steps: {
      'cp-setup': annotateTx(fakeSig, PERCOLATOR_PROGRAM_ID, R1.rig, null),
    },
  };
  const entries = proofEntries(doc, 'proof/ven04.json');
  assert.equal(entries.length, 2);
  if (existsSync('proof/ven04.json')) {
    const liveDoc = JSON.parse(readFileSync('proof/ven04.json', 'utf8')) as unknown;
    const liveEntries = proofEntries(liveDoc, 'proof/ven04.json');
    assert.ok(liveEntries.length > 0, 'proof/ven04.json must contain annotated signatures');
  }
});

test('full R1 bilateral Percolator open -> close -> exit -> close-accounts -> sweep through product packages in LiteSVM', async () => {
  const snapshot = loadSnapshot('percolator');
  const svm = makeSvm({ snapshot: 'percolator' });
  const rig = Keypair.generate();
  svm.airdrop(rig.publicKey, 2_000_000_000n);

  const squad = setupMultisig(svm, {
    member: rig,
    threshold: 1,
    timeLock: 0,
    members: [{ key: rig.publicKey, permissions: { mask: 7 } }],
  });
  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const rigAddr = rig.publicKey.toBase58();

  // Set rentCollector = vaultPda to match R1 on mainnet: fund vault & rig USDC ATAs
  const vaultUsdcAta = fundVaultUsdc(svm, squad, 3_000_000n).toBase58();
  const rigUsdcAta = fundVaultUsdc(svm, { ...squad, vaultPda: rig.publicKey }, 2_000_000n).toBase58();
  const rentLamports = svm.minimumBalanceForRentExemption(BigInt(CAPS.portfolioSpace));
  // Ensure vault starts with exactly rentLamports for E0 portfolio creation
  svm.airdrop(squad.vaultPda, rentLamports);
  assert.equal(associatedTokenAddress(vault, PERCOLATOR_USDC, TOKEN_PROGRAM), vaultUsdcAta);
  assert.equal(associatedTokenAddress(rigAddr, PERCOLATOR_USDC, TOKEN_PROGRAM), rigUsdcAta);

  const knownPortfolios = new Set<Address>(Object.keys(snapshot.accounts));
  const confirmedSigs = new Map<string, number>();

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
            return {
              address,
              dataHash: sha256Hex(tagged),
              slot,
            };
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
    async getProgramAccounts(_program, filters) {
      const ownerFilter = filters.flatMap((f) => ('memcmp' in f && f.memcmp.offset === 56 ? [f.memcmp.bytesB58] : []))[0];
      return [...knownPortfolios]
        .map(readAcc)
        .filter((a): a is AccountInfo => {
          if (!a || a.owner !== PERCOLATOR_PROGRAM_ID) return false;
          const buf = Buffer.from(a.dataB64, 'base64');
          if (buf.length !== CAPS.portfolioSpace) return false;
          if (ownerFilter && new PublicKey(buf.subarray(56, 88)).toBase58() !== ownerFilter) return false;
          return true;
        });
    },
    async getLatestBlockhash() {
      return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999, slot: Number(svm.getClock().slot) };
    },
    async getPriorityFee() {
      return {
        value: '10000',
        source: 'chain',
        observedAt: Date.now(),
        slot: Number(svm.getClock().slot),
        endpoint: 'https://svm-a.example',
        stale: false,
      };
    },
    async simulate(txB64, opts) {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
      svm.inner.setSigverify(opts.sigVerify);
      try {
        const res = svm.inner.simulateVersionedTransaction(tx.serialize());
        const isFailed = 'err' in res && typeof res.err === 'function';
        const meta = res.meta();
        const postAccounts =
          opts.accounts && !isFailed && 'postAccounts' in res
            ? opts.accounts.map((addr) => {
                const found = res.postAccounts().find((entry) => new PublicKey(entry.address).toBase58() === addr);
                if (found) {
                  const a = found.account();
                  return {
                    address: addr,
                    owner: new PublicKey(a.owner()).toBase58(),
                    lamports: a.lamports().toString(),
                    executable: a.executable(),
                    dataB64: Buffer.from(a.data()).toString('base64'),
                    slot: Number(svm.getClock().slot),
                  };
                }
                return readAcc(addr);
              })
            : undefined;
        return {
          err: isFailed ? res.err().toString() : null,
          logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          slot: Number(svm.getClock().slot),
          ...(postAccounts ? { accounts: postAccounts } : {}),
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
      const sig = encodeBase58(tx.signatures[0]!);
      confirmedSigs.set(sig, Number(svm.getClock().slot));
      advance(svm);
      return sig;
    },
    async getSignatureStatuses(sigs) {
      return sigs.map((signature) => {
        const slot = confirmedSigs.get(signature);
        return slot !== undefined ? { signature, slot, err: null, confirmationStatus: 'finalized' as const } : null;
      });
    },
  };

  const ctx = (): Ctx => ({ rpc: svmRpc, now: Number(svm.getClock().unixTimestamp) * 1000 });
  const reader = createPercolatorReader();
  const builders = createSquadsWriteBuilders(svmRpc, undefined, { maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports });
  const closeBuilders = createSquadsCloseBuilders(svmRpc);

  // Check R1-equivalent squadron snapshot (note setupMultisig sets rentCollector = null; check threshold/member)
  const msSnap = squadronSnapshot(readAcc(multisig)!, [], [0], []);
  assert.equal(msSnap.threshold, 1);
  assert.equal(msSnap.timeLockSec, 0);
  assert.equal(msSnap.members[0]!.key, rigAddr);
  if (msSnap.rentCollector === vault) assertR1Squadron(msSnap, { multisig, vault, member: rigAddr });

  // 0. Check AMM close status via reader
  const readerStatus = await reader.status(ctx());
  assert.equal(readerStatus.closePath, false, 'Percolator snapshot should have AMM close refused');

  // 1. Counterparty portfolio setup (decoded by @opensquadron/decode before send)
  const cpKp = Keypair.generate();
  const cpAddr = cpKp.publicKey.toBase58();
  knownPortfolios.add(cpAddr);
  const btcAcc = readAcc(PERCOLATOR_MARKETS.BTC)!;
  const btcMkt = parsePercolatorMarket(Buffer.from(btcAcc.dataB64, 'base64'));
  const cpCalc = computeBilateralCounterpartyDeposit(btcMkt, CAPS.tradeQtyRaw);
  const cpSetupIxs = buildCounterpartySetupIxs(cpAddr, rigAddr, rigUsdcAta, rentLamports, cpCalc.deposit);
  const cpDecoded = decodeWithProductPackages(cpSetupIxs);
  assert.equal(cpDecoded.flags.length, 0);
  assert.deepEqual(
    cpDecoded.actions.map((a) => a.kind),
    ['account.create', 'perp.account', 'perp.collateral'],
  );
  {
    const bh = await svmRpc.getLatestBlockhash();
    const msg = new TransactionMessage({
      payerKey: rig.publicKey,
      recentBlockhash: bh.blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ...cpSetupIxs.map(toSdkInstruction),
      ],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([rig, cpKp]);
    await svmRpc.send(Buffer.from(tx.serialize()).toString('base64'));
  }

  // 2. Build bilateral open through @opensquadron/venue-percolator
  const venue = createPercolatorWrite({ bilateral: { portfolio: cpAddr, owner: rigAddr } });
  const notionalUsd = computeExactNotionalUsdForQty(btcMkt.markPrice, CAPS.tradeQtyRaw);
  const openQuote = await reader.quote(ctx(), {
    symbol: 'BTC',
    side: 'short',
    notionalUsd,
    collateralUsd: '3',
    maxSlippageBps: 200,
  });
  assert.equal(openQuote.sizeBase, '0.0001');

  const openIdx = '1';
  const openTxPda = transactionPda(multisig, 1n);
  const e0Addr = ephemeralSignerPda(openTxPda, 0);
  knownPortfolios.add(e0Addr);
  const openEnv: BuildEnv = {
    multisig,
    vault,
    vaultIndex: 0,
    transactionIndex: openIdx,
    transactionPda: openTxPda,
    ephemeralSigners: [e0Addr],
    timeLockSec: 0,
  };
  // Gap #0: reader.quote() floors short limitPrice (reader.ts:115) while buildOpen() requires ceil (builders.ts:65)
  let openPlan;
  try {
    openPlan = await venue.buildOpen(ctx(), openQuote, openEnv);
  } catch (err) {
    assert.match(err instanceof Error ? err.message : String(err), /Limit price outside quoted band/);
    openPlan = await venue.buildOpen(ctx(), tightenQuoteLimitInward(openQuote), openEnv);
  }
  assert.equal(openPlan.instructions.length, 4);
  assert.equal(openPlan.ephemeralSigners, 1);

  // Gap #1: @opensquadron/squads createProposal refuses bilateral counterparty inner signer
  await assert.rejects(
    builders.createProposal({ multisig, creator: rigAddr, plan: openPlan, alsoApprove: false }),
    /Inner signer .* is not the vault or this transaction's ephemeral signer/,
  );

  // Fallback create + Gap #3 check via verifyWithAllowedCoSigner
  const { prepared: openCreatePrep, vaultMessage: openVaultMsg } = await buildBilateralCreateFallback(svmRpc, {
    multisig,
    creator: rigAddr,
    plan: openPlan,
    index: openIdx,
    vault,
  });
  const openCreateCheck = verifyWithAllowedCoSigner(
    openCreatePrep,
    rigAddr,
    { action: 'vault.create', multisig, vaultIndex: 0, transactionIndex: openIdx, payloadHash: sha256Hex(openVaultMsg) },
    rigAddr,
  );
  assert.equal(openCreateCheck.summary.mode, 'txcheck-refused-then-audited-fallback');
  assert.equal(openCreateCheck.summary.refusal?.code, 'innerSignerNotVault');
  await svmRpc.send(signCheckedBytes(openCreateCheck.checkedBytes, rig).signedB64);

  // Decode on-chain proposal via @opensquadron/decode BEFORE voting!
  const openSrVote = await runSigningChecks(svmRpc, multisig, openIdx, { venueDecode: venue.decode });
  assert.equal(openSrVote.status, 'active');
  assert.equal(openSrVote.decoded.flags.length, 0);
  assert.equal(openSrVote.decoded.actions[3]!.kind, 'perp.open');
  // Gap #5: stock decode shows canonical long/cpAddr while venue.decode shows vault short/e0Addr
  if (openSrVote.decoded.actions[3]!.kind === 'perp.open') {
    assert.equal(openSrVote.decoded.actions[3]!.side, 'long');
    assert.equal(openSrVote.decoded.actions[3]!.account, cpAddr);
  }
  if (openSrVote.decoded.venueActions?.[3]?.kind === 'perp.open') {
    assert.equal(openSrVote.decoded.venueActions[3]!.side, 'short');
    assert.equal(openSrVote.decoded.venueActions[3]!.account, e0Addr);
  }

  // Native @opensquadron/squads vote + native @opensquadron/txcheck verifyPrepared!
  const openVotePrep = await builders.vote({
    multisig,
    index: openIdx,
    member: rigAddr,
    vote: 'approve',
    expectedTransactionHash: openSrVote.transactionAccountHash,
  } as VoteArgs);
  const openVoteCheck = verifyNativePrepared(
    openVotePrep,
    rigAddr,
    { action: 'approve', multisig, vaultIndex: 0, transactionIndex: openIdx, payloadHash: openSrVote.payloadHash },
    { transactionAccount: openSrVote.transactionAccount },
  );
  assert.equal(openVoteCheck.summary.mode, 'txcheck-native');
  await svmRpc.send(signCheckedBytes(openVoteCheck.checkedBytes, rig).signedB64);

  // Execute open: venue.buildOuterPrelude -> Gap #2 -> fallback execute -> Gap #4 -> simulateExecute -> send!
  const openSrExec = await runSigningChecks(svmRpc, multisig, openIdx, { venueDecode: venue.decode });
  assert.equal(openSrExec.status, 'approved');
  const openPrelude = await venue.buildOuterPrelude(ctx(), {
    multisig,
    transactionIndex: openIdx,
    actions: openSrExec.decoded.venueActions!,
  });
  assert.ok(openPrelude.instructions.length >= 1, 'LP RefreshLeg prelude expected');
  await assert.rejects(
    builders.execute({ multisig, index: openIdx, member: rigAddr, prelude: openPrelude }),
    /Remaining accounts cannot contain an outer signer/,
  );
  const openExecPrep = await buildOuterCoSignerExecuteFallback(svmRpc, {
    multisig,
    index: openIdx,
    member: rigAddr,
    transactionAccountBytes: openSrExec.transactionAccount,
    prelude: openPrelude,
  });
  const openExecCheck = verifyWithAllowedCoSigner(
    openExecPrep,
    rigAddr,
    { action: 'execute', multisig, vaultIndex: 0, transactionIndex: openIdx, payloadHash: openSrExec.payloadHash },
    rigAddr,
    { transactionAccount: openSrExec.transactionAccount },
  );
  assert.equal(openExecCheck.summary.refusal?.code, 'signerInRemainingAccounts');
  const openSimCheck = await simulateExecute(svmRpc, {
    read: openSrExec.readVerified,
    actions: openSrExec.decoded.venueActions!,
    transaction: openExecPrep,
  });
  assert.equal(openSimCheck.scope, 'execute');
  assert.equal(openSimCheck.error, undefined);
  const openExecSig = await svmRpc.send(signCheckedBytes(openExecCheck.checkedBytes, rig).signedB64);
  const openSettle = await venue.settlement(ctx(), { multisig, transactionIndex: openIdx, actions: openPlan.actions }, openExecSig);
  assert.deepEqual(openSettle, { state: 'filled', fillSig: openExecSig });

  // Verify E0 state & reader.positions
  const e0AfterOpen = parsePercolatorPortfolio(Buffer.from(readAcc(e0Addr)!.dataB64, 'base64'));
  assert.equal(e0AfterOpen.owner, vault);
  assert.equal(isOnCurveAddress(e0AfterOpen.owner), false);
  assert.equal(e0AfterOpen.legCount, 1);
  assert.equal(e0AfterOpen.legs[0]!.side, 2);
  const openPositions = await reader.positions(ctx(), vault);
  assert.equal(openPositions.length, 1);
  assert.equal(openPositions[0]!.account, e0Addr);
  assert.equal(openPositions[0]!.side, 'short');

  // 3. Build bilateral close from reader.positions() output through @opensquadron/venue-percolator!
  const closeIdx = '2';
  const closeEnv: BuildEnv = {
    multisig,
    vault,
    vaultIndex: 0,
    transactionIndex: closeIdx,
    transactionPda: transactionPda(multisig, 2n),
    ephemeralSigners: [],
    timeLockSec: 0,
  };
  const closePlan = await venue.buildClose(ctx(), openPositions[0]!, '1', 200, closeEnv);
  assert.equal(closePlan.instructions.length, 1);
  await assert.rejects(
    builders.createProposal({ multisig, creator: rigAddr, plan: closePlan, alsoApprove: false }),
    /Inner signer .* is not the vault or this transaction's ephemeral signer/,
  );
  const { prepared: closeCreatePrep, vaultMessage: closeVaultMsg } = await buildBilateralCreateFallback(svmRpc, {
    multisig,
    creator: rigAddr,
    plan: closePlan,
    index: closeIdx,
    vault,
  });
  const closeCreateCheck = verifyWithAllowedCoSigner(
    closeCreatePrep,
    rigAddr,
    { action: 'vault.create', multisig, vaultIndex: 0, transactionIndex: closeIdx, payloadHash: sha256Hex(closeVaultMsg) },
    rigAddr,
  );
  await svmRpc.send(signCheckedBytes(closeCreateCheck.checkedBytes, rig).signedB64);

  const closeSrVote = await runSigningChecks(svmRpc, multisig, closeIdx, { venueDecode: venue.decode });
  assert.equal(closeSrVote.decoded.flags.length, 0);
  const closeVotePrep = await builders.vote({
    multisig,
    index: closeIdx,
    member: rigAddr,
    vote: 'approve',
    expectedTransactionHash: closeSrVote.transactionAccountHash,
  } as VoteArgs);
  const closeVoteCheck = verifyNativePrepared(
    closeVotePrep,
    rigAddr,
    { action: 'approve', multisig, vaultIndex: 0, transactionIndex: closeIdx, payloadHash: closeSrVote.payloadHash },
    { transactionAccount: closeSrVote.transactionAccount },
  );
  await svmRpc.send(signCheckedBytes(closeVoteCheck.checkedBytes, rig).signedB64);

  const closeSrExec = await runSigningChecks(svmRpc, multisig, closeIdx, { venueDecode: venue.decode });
  const closePrelude = await venue.buildOuterPrelude(ctx(), {
    multisig,
    transactionIndex: closeIdx,
    actions: closeSrExec.decoded.venueActions!,
  });
  const closeExecPrep = await buildOuterCoSignerExecuteFallback(svmRpc, {
    multisig,
    index: closeIdx,
    member: rigAddr,
    transactionAccountBytes: closeSrExec.transactionAccount,
    prelude: closePrelude,
  });
  const closeExecCheck = verifyWithAllowedCoSigner(
    closeExecPrep,
    rigAddr,
    { action: 'execute', multisig, vaultIndex: 0, transactionIndex: closeIdx, payloadHash: closeSrExec.payloadHash },
    rigAddr,
    { transactionAccount: closeSrExec.transactionAccount },
  );
  const closeExecSig = await svmRpc.send(signCheckedBytes(closeExecCheck.checkedBytes, rig).signedB64);
  const closeSettle = await venue.settlement(ctx(), { multisig, transactionIndex: closeIdx, actions: closePlan.actions }, closeExecSig);
  assert.deepEqual(closeSettle, { state: 'filled', fillSig: closeExecSig });
  assert.deepEqual(await reader.positions(ctx(), vault), []);

  // Settle any flat leg before exits if needed
  for (const addr of [cpAddr, e0Addr]) {
    const p = parsePercolatorPortfolio(Buffer.from(readAcc(addr)!.dataB64, 'base64'));
    if (p.legs.length > 0) {
      const bh = await svmRpc.getLatestBlockhash();
      const msg = new TransactionMessage({
        payerKey: rig.publicKey,
        recentBlockhash: bh.blockhash,
        instructions: p.legs.map((l) => toSdkInstruction(buildRefreshLegIx(l.market, addr))),
      }).compileToV0Message();
      const tx = new VersionedTransaction(msg);
      tx.sign([rig]);
      await svmRpc.send(Buffer.from(tx.serialize()).toString('base64'));
    }
  }

  // 4. Counterparty exit
  const cpBeforeExit = parsePercolatorPortfolio(Buffer.from(readAcc(cpAddr)!.dataB64, 'base64'));
  const cpExitIxs = buildCounterpartyExitIxs(cpAddr, rigAddr, rigUsdcAta, cpBeforeExit.capital);
  assert.equal(decodeWithProductPackages(cpExitIxs).flags.length, 0);
  {
    const bh = await svmRpc.getLatestBlockhash();
    const msg = new TransactionMessage({
      payerKey: rig.publicKey,
      recentBlockhash: bh.blockhash,
      instructions: cpExitIxs.map(toSdkInstruction),
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([rig]);
    await svmRpc.send(Buffer.from(tx.serialize()).toString('base64'));
  }
  assert.equal(readAcc(cpAddr), null);

  // 5. VT-Exit: 100% NATIVE through venue-percolator + squads + decode + txcheck!
  const exitIdx = '3';
  const exitEnv: BuildEnv = {
    multisig,
    vault,
    vaultIndex: 0,
    transactionIndex: exitIdx,
    transactionPda: transactionPda(multisig, 3n),
    ephemeralSigners: [],
    timeLockSec: 0,
  };
  const exitPlan = await venue.buildExit!(ctx(), vault, exitEnv);
  const [exitCreatePrep] = await builders.createProposal({
    multisig,
    creator: rigAddr,
    plan: exitPlan,
    alsoApprove: false,
  });
  const exitCreateCheck = verifyNativePrepared(exitCreatePrep!, rigAddr, {
    action: 'vault.create',
    multisig,
    vaultIndex: 0,
    transactionIndex: exitIdx,
    payloadHash: sha256Hex(compileVaultMessage(exitPlan, vault)),
  });
  assert.equal(exitCreateCheck.summary.mode, 'txcheck-native');
  await svmRpc.send(signCheckedBytes(exitCreateCheck.checkedBytes, rig).signedB64);

  const exitSrVote = await runSigningChecks(svmRpc, multisig, exitIdx, { venueDecode: venue.decode });
  assert.equal(exitSrVote.decoded.flags.length, 0);
  assert.deepEqual(
    exitSrVote.decoded.actions.map((a) => a.kind),
    ['perp.collateral', 'perp.account'],
  );
  const exitVotePrep = await builders.vote({
    multisig,
    index: exitIdx,
    member: rigAddr,
    vote: 'approve',
    expectedTransactionHash: exitSrVote.transactionAccountHash,
  } as VoteArgs);
  const exitVoteCheck = verifyNativePrepared(
    exitVotePrep,
    rigAddr,
    { action: 'approve', multisig, vaultIndex: 0, transactionIndex: exitIdx, payloadHash: exitSrVote.payloadHash },
    { transactionAccount: exitSrVote.transactionAccount },
  );
  await svmRpc.send(signCheckedBytes(exitVoteCheck.checkedBytes, rig).signedB64);

  const exitSrExec = await runSigningChecks(svmRpc, multisig, exitIdx, { venueDecode: venue.decode });
  const exitPrelude = await venue.buildOuterPrelude(ctx(), {
    multisig,
    transactionIndex: exitIdx,
    actions: exitSrExec.decoded.actions,
  });
  assert.equal(exitPrelude.instructions.length, 0);
  const exitExecPrep = await builders.execute({
    multisig,
    index: exitIdx,
    member: rigAddr,
    prelude: exitPrelude,
  });
  const exitExecCheck = verifyNativePrepared(
    exitExecPrep,
    rigAddr,
    { action: 'execute', multisig, vaultIndex: 0, transactionIndex: exitIdx, payloadHash: exitSrExec.payloadHash },
    { transactionAccount: exitSrExec.transactionAccount },
  );
  assert.equal(exitExecCheck.summary.mode, 'txcheck-native');
  const exitSimCheck = await simulateExecute(svmRpc, {
    read: exitSrExec.readVerified,
    actions: exitSrExec.decoded.actions,
    transaction: exitExecPrep,
  });
  assert.equal(exitSimCheck.scope, 'execute');
  assert.equal(exitSimCheck.error, undefined);
  const exitExecSig = await svmRpc.send(signCheckedBytes(exitExecCheck.checkedBytes, rig).signedB64);
  assert.deepEqual(
    await venue.settlement(ctx(), { multisig, transactionIndex: exitIdx, actions: exitPlan.actions }, exitExecSig),
    { state: 'filled', fillSig: exitExecSig },
  );
  assert.equal(readAcc(e0Addr), null, 'Vault portfolio E0 must be closed');

  const vaultUsdcAfterExit = tokenAmount(svm, new PublicKey(vaultUsdcAta))!;
  assert.ok(
    vaultUsdcAfterExit >= CAPS.vaultDepositUsdc - CAPS.vaultReturnToleranceUsdc,
    `Vault USDC ${vaultUsdcAfterExit} outside tolerance`,
  );

  // 6. Sweep USDC + SOL back to rig: create + vote are 100% NATIVE; execute hits self-recipient outer signer gap
  const sweepIdx = '4';
  const vaultSolAfterExit = svm.getAccount(squad.vaultPda)!.lamports;
  const sweepPlan = buildSweepInnerPlan({
    vault,
    vaultUsdcAta,
    rig: rigAddr,
    rigUsdcAta,
    sweepUsdcRaw: vaultUsdcAfterExit,
    sweepSolLamports: vaultSolAfterExit,
  });
  const [sweepCreatePrep] = await builders.createProposal({
    multisig,
    creator: rigAddr,
    plan: sweepPlan,
    alsoApprove: false,
  });
  const sweepCreateCheck = verifyNativePrepared(sweepCreatePrep!, rigAddr, {
    action: 'vault.create',
    multisig,
    vaultIndex: 0,
    transactionIndex: sweepIdx,
    payloadHash: sha256Hex(compileVaultMessage(sweepPlan, vault)),
  });
  assert.equal(sweepCreateCheck.summary.mode, 'txcheck-native');
  await svmRpc.send(signCheckedBytes(sweepCreateCheck.checkedBytes, rig).signedB64);

  const sweepSrVote = await runSigningChecks(svmRpc, multisig, sweepIdx);
  assert.equal(sweepSrVote.decoded.flags.length, 0);
  assert.deepEqual(
    sweepSrVote.decoded.actions.map((a) => a.kind),
    ['transfer', 'transfer'],
  );
  const sweepVotePrep = await builders.vote({
    multisig,
    index: sweepIdx,
    member: rigAddr,
    vote: 'approve',
    expectedTransactionHash: sweepSrVote.transactionAccountHash,
  } as VoteArgs);
  const sweepVoteCheck = verifyNativePrepared(
    sweepVotePrep,
    rigAddr,
    { action: 'approve', multisig, vaultIndex: 0, transactionIndex: sweepIdx, payloadHash: sweepSrVote.payloadHash },
    { transactionAccount: sweepSrVote.transactionAccount },
  );
  await svmRpc.send(signCheckedBytes(sweepVoteCheck.checkedBytes, rig).signedB64);

  const sweepSrExec = await runSigningChecks(svmRpc, multisig, sweepIdx);
  await assert.rejects(
    builders.execute({ multisig, index: sweepIdx, member: rigAddr }),
    /Remaining accounts cannot contain an outer signer/,
  );
  const sweepExecPrep = await buildOuterCoSignerExecuteFallback(svmRpc, {
    multisig,
    index: sweepIdx,
    member: rigAddr,
    transactionAccountBytes: sweepSrExec.transactionAccount,
  });
  const sweepExecCheck = verifyWithAllowedCoSigner(
    sweepExecPrep,
    rigAddr,
    { action: 'execute', multisig, vaultIndex: 0, transactionIndex: sweepIdx, payloadHash: sweepSrExec.payloadHash },
    rigAddr,
    { transactionAccount: sweepSrExec.transactionAccount },
  );
  assert.equal(sweepExecCheck.summary.refusal?.code, 'signerInRemainingAccounts');
  await svmRpc.send(signCheckedBytes(sweepExecCheck.checkedBytes, rig).signedB64);

  assert.equal(tokenAmount(svm, new PublicKey(vaultUsdcAta)), 0n);
  assert.equal(svm.getAccount(squad.vaultPda)?.lamports ?? 0n, 0n);

  // 7. Close our 3 executed Percolator Squads accounts natively via @opensquadron/squads + @opensquadron/txcheck!
  for (const idx of [openIdx, closeIdx, exitIdx]) {
    const txAddr = transactionPda(multisig, BigInt(idx));
    const txAccountBytes = Buffer.from(readAcc(txAddr)!.dataB64, 'base64');
    const decodedTx = await runSigningChecks(svmRpc, multisig, idx, { venueDecode: venue.decode });
    assert.equal(decodedTx.status, 'executed');
    const closePrep = await closeBuilders.close({ multisig, index: idx, payer: rigAddr });
    const closeCheck = verifyNativePrepared(
      closePrep,
      rigAddr,
      { action: 'close', multisig, vaultIndex: 0, transactionIndex: idx, payloadHash: decodedTx.payloadHash },
      { transactionAccount: txAccountBytes },
    );
    assert.equal(closeCheck.summary.mode, 'txcheck-native');
    await svmRpc.send(signCheckedBytes(closeCheck.checkedBytes, rig).signedB64);
    assert.equal(readAcc(txAddr), null, `Squads tx #${idx} should be closed`);
  }
});
