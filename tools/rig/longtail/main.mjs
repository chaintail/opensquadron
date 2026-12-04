import assert from 'node:assert/strict';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import {
  CAPS,
  DEFAULT_PRIORITY_MICRO_LAMPORTS,
  DEFAULT_SWAP_CU_LIMIT,
  DEFAULT_TRANSFER_CU_LIMIT,
  ENDPOINTS,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  KEYLESS_JUPITER_HOST,
  MAX_JUPITER_REQUESTS,
  MAX_PRICE_IMPACT_FRACTION,
  MAX_PRIORITY_FEE_LAMPORTS,
  REHEARSAL_VAULT,
  RIG_ADDRESS,
  SLIPPAGE_BPS,
  SWAP_USDC_RAW,
  TOKEN_PROGRAM,
  TOKEN_PROGRAM_ID,
  USDC_DECIMALS,
  USDC_MINT,
  assertTransactionsEqual,
  associatedTokenAddress,
  buildPlainWalletSwap,
  buildSkippedProof,
  buildVaultTransferInstructions,
  compileBoundedV0Tx,
  createJupiterClient,
  decodeTokenAccount,
  encodeBase58,
  exact,
  extractTokenDeltaFromMeta,
  hash,
  rawToExact,
  readBoth,
  rpc,
  selectLongtailTarget,
  sleep,
  stringify,
  verifiedLookupTables,
  verifiedRent,
  verifyLongtailMintForPurchase,
  withinCap,
} from './core.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../../..');
const statePath = resolve(directory, 'state.json');
const journalPath = resolve(directory, 'journal.ndjson');
const lockPath = resolve(directory, '.running');
const proofPath = resolve(root, 'proof/rig-longtail.json');
const lt1Path = resolve(root, 'proof/gates/lt1.json');
const rigProofPath = resolve(root, 'proof/rig.json');
const rigKeysPath = resolve(root, 'proof/rig-keys.json');
const rigKeySecretPath = '/home/claude/.secrets/opensquadron/project-wallet.json';

const clients = ENDPOINTS.map((endpoint) => rpc(endpoint));

function save(path, value) {
  const temporary = `${path}.next`;
  const fd = openSync(temporary, 'w', 0o600);
  writeFileSync(fd, stringify(value));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(temporary, path);
}

function appendJournal(record) {
  const fd = openSync(journalPath, 'a', 0o600);
  appendFileSync(fd, `${JSON.stringify(record, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`);
  fsyncSync(fd);
  closeSync(fd);
}

function loadConfig() {
  const rigKeys = JSON.parse(readFileSync(rigKeysPath, 'utf8')).keys;
  const rigKeyEntry = rigKeys.find((k) => k.role === 'rig');
  assert(rigKeyEntry && rigKeyEntry.address === RIG_ADDRESS, 'rig address mismatch in proof/rig-keys.json');

  const rigProofBytes = readFileSync(rigProofPath);
  const rigProof = JSON.parse(rigProofBytes.toString('utf8'));
  assert.equal(rigProof.rig, RIG_ADDRESS, 'rig address mismatch in proof/rig.json');
  const rehearsal = rigProof.squadrons.find((s) => s.name === 'rehearsal');
  assert(rehearsal && rehearsal.vault === REHEARSAL_VAULT, 'rehearsal vault mismatch in proof/rig.json');

  const lt1Bytes = existsSync(lt1Path) ? readFileSync(lt1Path) : null;
  const lt1Doc = lt1Bytes ? JSON.parse(lt1Bytes.toString('utf8')) : null;

  return {
    rigAddress: RIG_ADDRESS,
    rehearsalMultisig: rehearsal.multisig,
    rehearsalVault: REHEARSAL_VAULT,
    rehearsalUsdcAta: rehearsal.usdcTokenAccount,
    rigUsdcAta: associatedTokenAddress(RIG_ADDRESS, USDC_MINT, TOKEN_PROGRAM),
    rigProofSha256: hash(rigProofBytes),
    lt1Sha256: lt1Bytes ? hash(lt1Bytes) : null,
    lt1Doc,
  };
}

async function readRigBalances(cfg, tokenMint = null) {
  const rigOtkAta = tokenMint ? associatedTokenAddress(cfg.rigAddress, tokenMint, TOKEN_PROGRAM) : null;
  const addrs = rigOtkAta ? [cfg.rigAddress, cfg.rigUsdcAta, rigOtkAta] : [cfg.rigAddress, cfg.rigUsdcAta];
  const { accounts, slots } = await readBoth(clients, addrs);
  assert(accounts[0]?.owner === SystemProgram.programId.toBase58(), 'rig must be system-owned');
  const usdc = decodeTokenAccount(accounts[1], USDC_MINT, cfg.rigAddress, TOKEN_PROGRAM).amount;
  const otk = rigOtkAta && accounts[2]
    ? decodeTokenAccount(accounts[2], tokenMint, cfg.rigAddress, TOKEN_PROGRAM).amount
    : 0n;
  return {
    lamports: exact(accounts[0].lamports).toString(),
    usdc: usdc.toString(),
    ...(tokenMint ? { otk: otk.toString(), rigOtkAccountExists: Boolean(accounts[2]) } : {}),
    slots,
  };
}

async function readFinalizedStatus(signature, { wait = false, wire = null, lastValidBlockHeight = null } = {}) {
  const maxAttempts = wait ? 90 : 1;
  let rebroadcastDone = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const results = await Promise.all(
      clients.map((call) => call('getSignatureStatuses', [[signature], { searchTransactionHistory: true }])),
    );
    const s0 = results[0].value[0];
    const s1 = results[1].value[0];
    if (s0?.confirmationStatus === 'finalized' && s1?.confirmationStatus === 'finalized') {
      assert.deepEqual(s0.err, s1.err, 'ENDPOINT_MISMATCH: signature status err mismatch');
      return s0;
    }
    if (wait) {
      if (wire && !rebroadcastDone && attempt === 8 && !s0 && !s1 && lastValidBlockHeight !== null) {
        const heights = await Promise.all(clients.map((call) => call('getBlockHeight', [{ commitment: 'finalized' }])));
        if (exact(heights[0]) <= exact(lastValidBlockHeight) && exact(heights[1]) <= exact(lastValidBlockHeight)) {
          try {
            await clients[0]('sendTransaction', [
              wire,
              { encoding: 'base64', skipPreflight: true, maxRetries: 2 },
            ]);
          } catch {}
          rebroadcastDone = true;
        }
      }
      await sleep(2000);
    }
  }
  return null;
}

async function fetchAgreedTransaction(signature) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const txs = await Promise.all(
      clients.map((call) =>
        call('getTransaction', [
          signature,
          { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 },
        ]),
      ),
    );
    if (txs[0] && txs[1]) {
      const canonical = assertTransactionsEqual(txs[0], txs[1], `getTransaction(${signature})`);
      return { raw: txs[0], canonical };
    }
    await sleep(2000);
  }
  throw new Error(`finalized transaction ${signature} unavailable on both endpoints`);
}

function spent(state) {
  return state.steps.reduce(
    (total, step) => ({
      lamports: total.lamports + exact(step.outflow.lamports),
      usdc: total.usdc + exact(step.outflow.usdc),
    }),
    { lamports: 0n, usdc: 0n },
  );
}

async function finishPending(cfg, state, token) {
  const pending = state.pending;
  assert(pending, 'no pending transaction');
  const status = await readFinalizedStatus(pending.signature, {
    wait: true,
    wire: pending.wire,
    lastValidBlockHeight: pending.lastValidBlockHeight,
  });
  assert(status, `pending transaction ${pending.name} (${pending.signature}) not finalized: stop; rerun reconciles this exact signature`);
  const { raw: tx, canonical } = await fetchAgreedTransaction(pending.signature);
  const allKeys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  assert.equal(allKeys[0], cfg.rigAddress, 'fee payer mismatch in finalized transaction');

  const lamportsOutflow = exact(tx.meta.preBalances[0]) - exact(tx.meta.postBalances[0]);
  const usdcDelta = extractTokenDeltaFromMeta(tx.meta, allKeys, cfg.rigUsdcAta);
  const usdcOutflow = -usdcDelta.delta;
  const rigOtkAta = associatedTokenAddress(cfg.rigAddress, token.mint, TOKEN_PROGRAM);
  const vaultOtkAta = associatedTokenAddress(cfg.rehearsalVault, token.mint, TOKEN_PROGRAM);
  const rigOtkDelta = extractTokenDeltaFromMeta(tx.meta, allKeys, rigOtkAta);
  const vaultOtkDelta = extractTokenDeltaFromMeta(tx.meta, allKeys, vaultOtkAta);

  assert(usdcOutflow >= 0n, `unexpected USDC inflow ${(-usdcOutflow).toString()} in ${pending.name}`);

  const after = await readRigBalances(cfg, token.mint);
  const step = {
    name: pending.name,
    signature: pending.signature,
    programId: pending.programId,
    signer: cfg.rigAddress,
    expectedError: tx.meta.err,
    slot: tx.slot,
    feeLamports: exact(tx.meta.fee).toString(),
    priorityFeeLamports: pending.priorityFeeLamports,
    computeUnitLimit: pending.computeUnitLimit,
    serializedBytes: pending.serializedBytes,
    before: pending.before,
    after,
    outflow: {
      lamports: lamportsOutflow.toString(),
      usdc: usdcOutflow.toString(),
    },
    tokenDeltas: {
      rigOtk: rigOtkDelta.delta.toString(),
      vaultOtk: vaultOtkDelta.delta.toString(),
    },
    simulation: pending.simulation,
    ...(pending.metadata ? { metadata: pending.metadata } : {}),
    transactionSha256: hash(stringify(canonical)),
  };

  state.steps.push(step);
  delete state.pending;
  save(statePath, state);
  appendJournal(step);

  const running = spent(state);
  withinCap({ lamports: 0n, usdc: 0n }, { lamports: running.lamports < 0n ? 0n : running.lamports, usdc: running.usdc });
  assert.equal(status.err, null, `on-chain failure for ${pending.name}: ${JSON.stringify(status.err)}; diagnose before continuing`);
  return step;
}

async function simulateAndSend({
  cfg,
  state,
  rig,
  token,
  name,
  instructions,
  lookupTables = [],
  programId,
  computeUnitLimit,
  microLamports = DEFAULT_PRIORITY_MICRO_LAMPORTS,
  simCommitment = 'finalized',
  reserve,
  watchedAddresses,
  checkSimulation,
  metadata = null,
}) {
  const existing = state.steps.find((s) => s.name === name);
  if (existing) {
    assert.equal(existing.expectedError, null, `previous failed send ${name} requires diagnosis`);
    assert(await readFinalizedStatus(existing.signature), `completed signature missing for ${name}`);
    return existing;
  }
  assert(!state.pending, 'pending send must be reconciled first');

  const running = spent(state);
  const effectiveSpent = { lamports: running.lamports < 0n ? 0n : running.lamports, usdc: running.usdc };
  withinCap(effectiveSpent, reserve);

  let before = await readRigBalances(cfg, token.mint);
  assert(
    exact(before.lamports) >= reserve.lamports && exact(before.usdc) >= reserve.usdc,
    `insufficient rig balance for ${name}: have ${before.lamports} lamports / ${before.usdc} USDC, need ${reserve.lamports} / ${reserve.usdc}`,
  );

  let compiled;
  let wire;
  let signature;
  let simulation;
  let recent;

  for (let simAttempt = 0; simAttempt < 2; simAttempt++) {
    recent = await clients[0]('getLatestBlockhash', [{ commitment: 'finalized' }]);
    compiled = compileBoundedV0Tx({
      payerKey: rig.publicKey,
      recentBlockhash: recent.value.blockhash,
      instructions,
      lookupTables,
      computeUnitLimit,
      microLamports,
    });
    compiled.transaction.sign([rig]);
    wire = Buffer.from(compiled.transaction.serialize()).toString('base64');
    signature = encodeBase58(compiled.transaction.signatures[0]);

    const preSimSnap = await clients[0]('getMultipleAccounts', [
      [cfg.rigAddress, cfg.rigUsdcAta],
      { encoding: 'base64', commitment: simCommitment },
    ]);
    assert(preSimSnap.value?.[0] && preSimSnap.value?.[1], `${name}: missing pre-simulation rig accounts`);
    const preSimLamports = exact(preSimSnap.value[0].lamports);
    const preSimUsdc = decodeTokenAccount(preSimSnap.value[1], USDC_MINT, cfg.rigAddress, TOKEN_PROGRAM).amount;

    simulation = await clients[0]('simulateTransaction', [
      wire,
      {
        encoding: 'base64',
        commitment: simCommitment,
        sigVerify: true,
        accounts: { encoding: 'base64', addresses: watchedAddresses },
      },
    ]);
    assert.equal(
      simulation.value.err,
      null,
      `${name} simulation failed: ${JSON.stringify(simulation.value.err)}\n${(simulation.value.logs ?? []).slice(-10).join('\n')}`,
    );

    const postRig = simulation.value.accounts[0];
    const postRigUsdc = simulation.value.accounts[1];
    assert(postRig && postRigUsdc, `${name}: missing post-simulation rig accounts`);

    const lamportsDebit = preSimLamports - exact(postRig.lamports);
    const usdcAfter = decodeTokenAccount(postRigUsdc, USDC_MINT, cfg.rigAddress, TOKEN_PROGRAM).amount;
    const usdcDebit = preSimUsdc - usdcAfter;

    // Concurrent rig spending between preSimSnap and simulation can inflate preSim - postSim.
    // Re-read and re-simulate once if the delta looks larger than our declared reservation.
    if ((lamportsDebit > reserve.lamports || usdcDebit > reserve.usdc) && simAttempt === 0) {
      before = await readRigBalances(cfg, token.mint);
      assert(
        exact(before.lamports) >= reserve.lamports && exact(before.usdc) >= reserve.usdc,
        `insufficient rig balance after concurrent update for ${name}`,
      );
      continue;
    }

    assert(
      lamportsDebit <= reserve.lamports,
      `${name}: simulated lamports debit ${lamportsDebit} exceeds reservation ${reserve.lamports}`,
    );
    assert(
      usdcDebit <= reserve.usdc,
      `${name}: simulated USDC debit ${usdcDebit} exceeds reservation ${reserve.usdc}`,
    );
    checkSimulation(simulation.value.accounts, before);
    break;
  }

  withinCap(effectiveSpent, reserve);

  state.pending = {
    name,
    signature,
    programId,
    before,
    reserve,
    wire,
    lastValidBlockHeight: recent.value.lastValidBlockHeight,
    computeUnitLimit: compiled.computeUnitLimit,
    priorityFeeLamports: compiled.priorityFeeLamports.toString(),
    serializedBytes: compiled.serializedSize,
    simulation: {
      error: null,
      commitment: simCommitment,
      unitsConsumed: simulation.value.unitsConsumed ?? null,
      slot: simulation.context.slot,
      wireSha256: hash(Buffer.from(wire, 'base64')),
    },
    ...(metadata ? { metadata } : {}),
  };
  save(statePath, state);

  const submitted = await clients[0]('sendTransaction', [
    wire,
    { encoding: 'base64', skipPreflight: false, preflightCommitment: simCommitment, maxRetries: 3 },
  ]);
  assert.equal(submitted, signature, `submitted signature mismatch for ${name}`);

  return finishPending(cfg, state, token);
}

async function inspect(cfg) {
  const target = selectLongtailTarget(cfg.lt1Doc);
  if (target.skip) {
    console.log(stringify({ mode: 'inspect', status: 'SKIPPED', reason: target.reason }));
    return;
  }
  const { token } = target;
  const rigOtkAta = associatedTokenAddress(cfg.rigAddress, token.mint, TOKEN_PROGRAM);
  const vaultOtkAta = associatedTokenAddress(cfg.rehearsalVault, token.mint, TOKEN_PROGRAM);

  const { accounts, slots } = await readBoth(clients, [
    token.mint,
    cfg.rigAddress,
    cfg.rigUsdcAta,
    rigOtkAta,
    cfg.rehearsalVault,
    vaultOtkAta,
  ]);
  const mintCheck = verifyLongtailMintForPurchase(accounts[0], token);
  const rigLamports = exact(accounts[1].lamports).toString();
  const rigUsdc = decodeTokenAccount(accounts[2], USDC_MINT, cfg.rigAddress, TOKEN_PROGRAM).amount.toString();
  const rigOtk = accounts[3]
    ? decodeTokenAccount(accounts[3], token.mint, cfg.rigAddress, TOKEN_PROGRAM).amount.toString()
    : '0';
  const vaultLamports = exact(accounts[4].lamports).toString();
  const vaultOtk = accounts[5]
    ? decodeTokenAccount(accounts[5], token.mint, cfg.rehearsalVault, TOKEN_PROGRAM).amount.toString()
    : '0';

  const jupClient = createJupiterClient({ maxRequests: 6, minIntervalMs: 1050 });
  let quotePreview = null;
  let quoteError = null;
  try {
    const plan = await buildPlainWalletSwap({
      client: jupClient,
      userAddress: cfg.rigAddress,
      token,
      sellAmountRaw: SWAP_USDC_RAW,
      slippageBps: SLIPPAGE_BPS,
      maxPriceImpactFraction: MAX_PRICE_IMPACT_FRACTION,
    });
    quotePreview = {
      attempt: plan.attempt,
      routeLabels: plan.routeLabels,
      quotedOutRaw: plan.quotedOutRaw,
      quotedOutExact: rawToExact(plan.quotedOutRaw, token.decimals),
      frozenMinOutRaw: plan.frozenMinOutRaw,
      impact: plan.impact,
      decodedVariant: plan.decoded.variant,
      decodedVenues: plan.decoded.venues,
      lookupTables: plan.prepared.lookupTables,
      distinctAccounts: plan.prepared.distinctAccounts,
      requestsUsed: plan.requestsUsed,
    };
  } catch (error) {
    quoteError = { code: error?.code ?? 'ERROR', message: error instanceof Error ? error.message : String(error) };
  }

  console.log(
    stringify({
      mode: 'inspect',
      token,
      slots,
      mintCheck,
      rig: { address: cfg.rigAddress, lamports: rigLamports, usdc: rigUsdc, otk: rigOtk, otkAtaExists: Boolean(accounts[3]) },
      vault: {
        address: cfg.rehearsalVault,
        lamports: vaultLamports,
        otkAta: vaultOtkAta,
        otk: vaultOtk,
        otkAtaExists: Boolean(accounts[5]),
      },
      quotePreview,
      quoteError,
    }),
  );
}

async function verifyRun(cfg) {
  assert(existsSync(proofPath), 'proof/rig-longtail.json does not exist');
  const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
  assert.equal(proof.task, 'F-06d', 'proof task mismatch');

  if (proof.status === 'SKIPPED') {
    assert(typeof proof.reason === 'string' && proof.reason.length > 0, 'SKIPPED proof must record reason');
    console.log(stringify({ status: 'SKIPPED', reason: proof.reason }));
    return;
  }

  assert.equal(proof.status, 'PASS', `unexpected proof status: ${proof.status}`);
  assert.equal(proof.rig, cfg.rigAddress);
  assert.equal(proof.squadron.vault, cfg.rehearsalVault);

  const mint = proof.token.mint;
  const vaultOtkAta = associatedTokenAddress(cfg.rehearsalVault, mint, TOKEN_PROGRAM);
  assert.equal(proof.vaultPosition.tokenAccount, vaultOtkAta, 'vault token account mismatch');

  const { accounts, slots } = await readBoth(clients, [mint, vaultOtkAta]);
  const mintCheck = verifyLongtailMintForPurchase(accounts[0], proof.token);
  assert(mintCheck.ok, `mint check failed during verify: ${mintCheck.reasons.join('; ')}`);
  const vaultToken = decodeTokenAccount(accounts[1], mint, cfg.rehearsalVault, TOKEN_PROGRAM);
  assert(vaultToken.amount > 0n, 'rehearsal vault OTK balance must be positive');
  assert.equal(vaultToken.amount.toString(), proof.vaultPosition.amountRaw, 'vault OTK balance differs from proof');

  for (const tx of proof.transactions) {
    const status = await readFinalizedStatus(tx.signature);
    assert(status && status.err === null, `transaction ${tx.name} (${tx.signature}) not finalized cleanly`);
    await fetchAgreedTransaction(tx.signature);
  }

  withinCap(
    { lamports: 0n, usdc: 0n },
    { lamports: exact(proof.spent.lamports) < 0n ? 0n : exact(proof.spent.lamports), usdc: exact(proof.spent.usdc) },
  );

  console.log(
    stringify({
      status: 'PASS',
      mint,
      symbol: proof.token.symbol,
      vaultTokenAccount: vaultOtkAta,
      vaultOtkRaw: vaultToken.amount.toString(),
      vaultOtkExact: rawToExact(vaultToken.amount, proof.token.decimals),
      slots,
      spent: proof.spent,
      signatures: proof.transactions.map((t) => ({ name: t.name, signature: t.signature })),
    }),
  );
}

function resolveSwapCuLimit(swapInstructions) {
  let suggested = Number(swapInstructions.computeUnitLimit ?? 0);
  if (!Number.isInteger(suggested) || suggested <= 0) {
    for (const ix of swapInstructions.computeBudgetInstructions ?? []) {
      const buf = Buffer.from(ix.data, 'base64');
      if (buf.length === 5 && buf[0] === 2) {
        suggested = buf.readUInt32LE(1);
        break;
      }
    }
  }
  if (!Number.isInteger(suggested) || suggested <= 0) return DEFAULT_SWAP_CU_LIMIT;
  return Math.min(800_000, Math.max(400_000, suggested));
}

async function execute(cfg) {
  const target = selectLongtailTarget(cfg.lt1Doc);
  if (target.skip) {
    const skipped = buildSkippedProof({
      reason: target.reason,
      lt1Sha256: cfg.lt1Sha256,
      rigProofSha256: cfg.rigProofSha256,
      rigAddress: cfg.rigAddress,
      rehearsalVault: cfg.rehearsalVault,
    });
    save(proofPath, skipped);
    console.log(stringify({ status: 'SKIPPED', reason: target.reason, proofSha256: hash(readFileSync(proofPath)) }));
    return;
  }

  const { token } = target;
  const rigOtkAta = associatedTokenAddress(cfg.rigAddress, token.mint, TOKEN_PROGRAM);
  const vaultOtkAta = associatedTokenAddress(cfg.rehearsalVault, token.mint, TOKEN_PROGRAM);

  // Only the authorized rig key file is loaded, solely by path, and never printed or written.
  const rig = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(rigKeySecretPath, 'utf8'))));
  assert.equal(rig.publicKey.toBase58(), cfg.rigAddress, 'rig secret key does not match expected rig address');

  let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
  if (!state) {
    const initial = await readRigBalances(cfg, token.mint);
    state = {
      version: 1,
      task: 'F-06d',
      rig: cfg.rigAddress,
      rehearsalVault: cfg.rehearsalVault,
      token,
      initial,
      jupiterRequestsUsed: 0,
      preBuyMintCheck: null,
      steps: [],
      complete: false,
    };
    save(statePath, state);
  }
  assert.equal(state.rig, cfg.rigAddress, 'state rig address mismatch');
  assert.equal(state.rehearsalVault, cfg.rehearsalVault, 'state rehearsal vault mismatch');
  assert.equal(state.token.mint, token.mint, 'state token mint mismatch');

  // Reconcile any in-flight transaction before any new work.
  if (state.pending) {
    await finishPending(cfg, state, token);
  }

  const ataRent = await verifiedRent(clients, 165);

  // Step 1: Swap 10 USDC -> OTK on the rig key.
  let swapStep = state.steps.find((s) => s.name === 'swap-usdc-to-otk');
  if (!swapStep) {
    const preRead = await readBoth(clients, [token.mint, rigOtkAta, vaultOtkAta]);
    const mintCheck = verifyLongtailMintForPurchase(preRead.accounts[0], token);
    state.preBuyMintCheck = {
      endpoints: [...ENDPOINTS],
      slots: preRead.slots,
      verifiedEqual: true,
      ...mintCheck.mintState,
      ok: mintCheck.ok,
      reasons: mintCheck.reasons,
    };
    save(statePath, state);

    if (!mintCheck.ok) {
      throw new Error(`PRE_BUY_MINT_STOP: refusing to buy ${token.symbol} (${token.mint}): ${mintCheck.reasons.join('; ')}`);
    }

    if (preRead.accounts[2]) {
      const existingVaultOtk = decodeTokenAccount(preRead.accounts[2], token.mint, cfg.rehearsalVault, TOKEN_PROGRAM).amount;
      assert.equal(
        existingVaultOtk,
        0n,
        `rehearsal vault already holds ${existingVaultOtk} raw ${token.symbol} without state receipt: stop to avoid duplicate buy`,
      );
    }
    if (preRead.accounts[1]) {
      const existingRigOtk = decodeTokenAccount(preRead.accounts[1], token.mint, cfg.rigAddress, TOKEN_PROGRAM).amount;
      assert.equal(
        existingRigOtk,
        0n,
        `rig key already holds ${existingRigOtk} raw ${token.symbol} without state receipt: stop to avoid duplicate buy`,
      );
    }

    const remainingJupBudget = MAX_JUPITER_REQUESTS - (state.jupiterRequestsUsed ?? 0);
    assert(remainingJupBudget >= 2, `Jupiter request budget too low (${remainingJupBudget} remaining)`);
    const jupClient = createJupiterClient({ maxRequests: remainingJupBudget, minIntervalMs: 1050 });

    let swapPlan;
    let lookupTables;
    let swapCuLimit;
    try {
      swapPlan = await buildPlainWalletSwap({
        client: jupClient,
        userAddress: cfg.rigAddress,
        token,
        sellAmountRaw: SWAP_USDC_RAW,
        slippageBps: SLIPPAGE_BPS,
        maxPriceImpactFraction: MAX_PRICE_IMPACT_FRACTION,
      });
      lookupTables = await verifiedLookupTables(clients, swapPlan.prepared.lookupTables);
      swapCuLimit = resolveSwapCuLimit(swapPlan.swapInstructions);

      // Verify compiled v0 packet size fits <= 1232 bytes; if routed overflows, retry direct once.
      try {
        compileBoundedV0Tx({
          payerKey: rig.publicKey,
          recentBlockhash: PublicKey.default.toBase58(),
          instructions: swapPlan.web3Instructions,
          lookupTables,
          computeUnitLimit: swapCuLimit,
          microLamports: DEFAULT_PRIORITY_MICRO_LAMPORTS,
        });
      } catch (sizeError) {
        if (!String(sizeError?.message).includes('MESSAGE_TOO_LARGE') || swapPlan.attempt !== 'routed') {
          throw sizeError;
        }
        swapPlan = await buildPlainWalletSwap({
          client: jupClient,
          userAddress: cfg.rigAddress,
          token,
          sellAmountRaw: SWAP_USDC_RAW,
          slippageBps: SLIPPAGE_BPS,
          maxPriceImpactFraction: MAX_PRICE_IMPACT_FRACTION,
          onlyDirectRoutes: true,
        });
        lookupTables = await verifiedLookupTables(clients, swapPlan.prepared.lookupTables);
        swapCuLimit = resolveSwapCuLimit(swapPlan.swapInstructions);
      }
    } finally {
      state.jupiterRequestsUsed = (state.jupiterRequestsUsed ?? 0) + jupClient.requestCount();
      save(statePath, state);
    }

    const rigOtkExisted = Boolean(preRead.accounts[1]);
    const swapReserve = {
      lamports: (rigOtkExisted ? 0n : ataRent) + 5_000n + MAX_PRIORITY_FEE_LAMPORTS + 100_000n,
      usdc: SWAP_USDC_RAW,
    };

    swapStep = await simulateAndSend({
      cfg,
      state,
      rig,
      token,
      name: 'swap-usdc-to-otk',
      instructions: swapPlan.web3Instructions,
      lookupTables,
      programId: JUPITER_AGGREGATOR_PROGRAM_ID,
      computeUnitLimit: swapCuLimit,
      microLamports: DEFAULT_PRIORITY_MICRO_LAMPORTS,
      simCommitment: 'confirmed',
      reserve: swapReserve,
      watchedAddresses: [cfg.rigAddress, cfg.rigUsdcAta, rigOtkAta],
      checkSimulation: (postAccounts) => {
        const postRigOtk = postAccounts[2];
        assert(postRigOtk, 'swap simulation did not produce rig OTK token account');
        const outAmount = decodeTokenAccount(postRigOtk, token.mint, cfg.rigAddress, TOKEN_PROGRAM).amount;
        assert(
          outAmount >= exact(swapPlan.frozenMinOutRaw),
          `simulated OTK output ${outAmount} is below frozen minimum ${swapPlan.frozenMinOutRaw}`,
        );
      },
      metadata: {
        attempt: swapPlan.attempt,
        attempts: swapPlan.attempts,
        routeLabels: swapPlan.routeLabels,
        quotedOutRaw: swapPlan.quotedOutRaw,
        frozenMinOutRaw: swapPlan.frozenMinOutRaw,
        slippageBps: swapPlan.slippageBps,
        priceImpactPct: swapPlan.impact.rawFraction,
        priceImpactPercent: swapPlan.impact.percent,
        priceImpactBps: swapPlan.impact.bps,
        decodedVariant: swapPlan.decoded.variant,
        decodedVenues: swapPlan.decoded.venues,
        lookupTables: swapPlan.prepared.lookupTables,
        stripped: swapPlan.prepared.stripped,
        distinctAccounts: swapPlan.prepared.distinctAccounts,
      },
    });
  }

  // Step 2: Transfer entire OTK amount from rig to rehearsal vault (creating vault ATA if missing, closing empty rig ATA).
  let transferStep = state.steps.find((s) => s.name === 'transfer-otk-to-vault');
  if (!transferStep) {
    const postSwapRead = await readBoth(clients, [rigOtkAta, vaultOtkAta]);
    assert(postSwapRead.accounts[0], 'rig OTK token account missing before transfer');
    const rigOtkAmount = decodeTokenAccount(postSwapRead.accounts[0], token.mint, cfg.rigAddress, TOKEN_PROGRAM).amount;
    assert(rigOtkAmount > 0n, 'rig OTK balance is zero before transfer');

    const vaultOtkBefore = postSwapRead.accounts[1]
      ? decodeTokenAccount(postSwapRead.accounts[1], token.mint, cfg.rehearsalVault, TOKEN_PROGRAM).amount
      : 0n;
    const createVaultAta = !postSwapRead.accounts[1];
    const closeRigAta = true;

    const { instructions: transferIxs } = buildVaultTransferInstructions({
      rigPubkey: rig.publicKey,
      vaultPubkey: new PublicKey(cfg.rehearsalVault),
      mintPubkey: new PublicKey(token.mint),
      amountRaw: rigOtkAmount,
      decimals: token.decimals,
      createVaultAta,
      closeRigAta,
      tokenProgramId: TOKEN_PROGRAM_ID,
    });

    const transferReserve = {
      lamports: (createVaultAta ? ataRent : 0n) + 5_000n + MAX_PRIORITY_FEE_LAMPORTS,
      usdc: 0n,
    };

    transferStep = await simulateAndSend({
      cfg,
      state,
      rig,
      token,
      name: 'transfer-otk-to-vault',
      instructions: transferIxs,
      lookupTables: [],
      programId: TOKEN_PROGRAM,
      computeUnitLimit: DEFAULT_TRANSFER_CU_LIMIT,
      microLamports: DEFAULT_PRIORITY_MICRO_LAMPORTS,
      reserve: transferReserve,
      watchedAddresses: [cfg.rigAddress, cfg.rigUsdcAta, rigOtkAta, vaultOtkAta],
      checkSimulation: (postAccounts) => {
        const postRigOtk = postAccounts[2];
        const postVaultOtk = postAccounts[3];
        assert(
          postRigOtk === null || exact(postRigOtk.lamports) === 0n,
          `expected rig OTK token account to be closed after transfer (got lamports=${postRigOtk?.lamports})`,
        );
        assert(postVaultOtk, 'transfer simulation missing vault OTK token account');
        const vaultAfter = decodeTokenAccount(postVaultOtk, token.mint, cfg.rehearsalVault, TOKEN_PROGRAM).amount;
        assert.equal(
          vaultAfter,
          vaultOtkBefore + rigOtkAmount,
          `simulated vault OTK balance ${vaultAfter} !== expected ${vaultOtkBefore + rigOtkAmount}`,
        );
      },
      metadata: {
        createdVaultAta: createVaultAta,
        closedRigAta: closeRigAta,
        otkTransferredRaw: rigOtkAmount.toString(),
        otkTransferredExact: rawToExact(rigOtkAmount, token.decimals),
        destinationVault: cfg.rehearsalVault,
        destinationTokenAccount: vaultOtkAta,
      },
    });
  }

  // Final dual-RPC readback of all relevant accounts.
  const finalRead = await readBoth(clients, [
    cfg.rigAddress,
    cfg.rigUsdcAta,
    rigOtkAta,
    cfg.rehearsalVault,
    cfg.rehearsalUsdcAta,
    vaultOtkAta,
  ]);
  const finalRigUsdc = decodeTokenAccount(finalRead.accounts[1], USDC_MINT, cfg.rigAddress, TOKEN_PROGRAM);
  const finalRigOtk = finalRead.accounts[2]
    ? decodeTokenAccount(finalRead.accounts[2], token.mint, cfg.rigAddress, TOKEN_PROGRAM)
    : null;
  const finalVaultUsdc = decodeTokenAccount(finalRead.accounts[4], USDC_MINT, cfg.rehearsalVault, TOKEN_PROGRAM);
  const finalVaultOtk = decodeTokenAccount(finalRead.accounts[5], token.mint, cfg.rehearsalVault, TOKEN_PROGRAM);
  assert(finalVaultOtk.amount > 0n, 'rehearsal vault OTK balance is zero after transfer');

  const finalRigBalances = {
    lamports: exact(finalRead.accounts[0].lamports).toString(),
    usdc: finalRigUsdc.amount.toString(),
    otk: finalRigOtk ? finalRigOtk.amount.toString() : '0',
    slots: finalRead.slots,
  };

  state.final = finalRigBalances;
  state.complete = true;
  save(statePath, state);

  const totalSpent = spent(state);
  withinCap(
    { lamports: 0n, usdc: 0n },
    { lamports: totalSpent.lamports < 0n ? 0n : totalSpent.lamports, usdc: totalSpent.usdc },
  );

  const otkPurchasedRaw = swapStep.tokenDeltas.rigOtk;
  const otkTransferredRaw = transferStep.metadata.otkTransferredRaw;

  const proof = {
    task: 'F-06d',
    network: 'mainnet-beta',
    status: 'PASS',
    endpoints: [...ENDPOINTS],
    jupiter: {
      host: KEYLESS_JUPITER_HOST,
      quotePath: '/swap/v1/quote',
      swapInstructionsPath: '/swap/v1/swap-instructions',
      keyNeeded: false,
      maxRequests: MAX_JUPITER_REQUESTS,
      requestsUsed: state.jupiterRequestsUsed,
      slippageBps: SLIPPAGE_BPS,
      maxPriceImpactPercent: '3.00',
    },
    rig: cfg.rigAddress,
    squadron: {
      name: 'rehearsal',
      multisig: cfg.rehearsalMultisig,
      vault: cfg.rehearsalVault,
    },
    sourceGates: {
      lt1: { path: 'proof/gates/lt1.json', sha256: cfg.lt1Sha256 },
      rig: { path: 'proof/rig.json', sha256: cfg.rigProofSha256 },
    },
    token: {
      rank: token.rank,
      mint: token.mint,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      tokenProgram: TOKEN_PROGRAM,
      preBuyMintCheck: state.preBuyMintCheck,
    },
    caps: {
      lamports: CAPS.lamports.toString(),
      usdc: CAPS.usdc.toString(),
      maxPriorityFeeLamports: MAX_PRIORITY_FEE_LAMPORTS.toString(),
    },
    spent: {
      lamports: totalSpent.lamports.toString(),
      usdc: totalSpent.usdc.toString(),
    },
    initial: {
      lamports: state.initial.lamports,
      usdc: state.initial.usdc,
      otk: state.initial.otk ?? '0',
      slots: state.initial.slots,
    },
    final: finalRigBalances,
    purchase: {
      signature: swapStep.signature,
      programId: swapStep.programId,
      signer: swapStep.signer,
      expectedError: swapStep.expectedError,
      slot: swapStep.slot,
      usdcInRaw: swapStep.outflow.usdc,
      usdcInExact: rawToExact(swapStep.outflow.usdc, USDC_DECIMALS),
      otkOutRaw: otkPurchasedRaw,
      otkOutExact: rawToExact(otkPurchasedRaw, token.decimals),
      quotedOutRaw: swapStep.metadata.quotedOutRaw,
      frozenMinOutRaw: swapStep.metadata.frozenMinOutRaw,
      slippageBps: swapStep.metadata.slippageBps,
      priceImpactPct: swapStep.metadata.priceImpactPct,
      priceImpactPercent: swapStep.metadata.priceImpactPercent,
      attempt: swapStep.metadata.attempt,
      routeLabels: swapStep.metadata.routeLabels,
      decodedVariant: swapStep.metadata.decodedVariant,
      decodedVenues: swapStep.metadata.decodedVenues,
      lookupTables: swapStep.metadata.lookupTables,
    },
    transfer: {
      signature: transferStep.signature,
      programId: transferStep.programId,
      signer: transferStep.signer,
      expectedError: transferStep.expectedError,
      slot: transferStep.slot,
      createdVaultAta: transferStep.metadata.createdVaultAta,
      closedRigAta: transferStep.metadata.closedRigAta,
      otkTransferredRaw,
      otkTransferredExact: rawToExact(otkTransferredRaw, token.decimals),
      destinationVault: cfg.rehearsalVault,
      destinationTokenAccount: vaultOtkAta,
    },
    vaultPosition: {
      vault: cfg.rehearsalVault,
      mint: token.mint,
      symbol: token.symbol,
      decimals: token.decimals,
      tokenAccount: vaultOtkAta,
      tokenProgram: TOKEN_PROGRAM,
      amountRaw: finalVaultOtk.amount.toString(),
      amountExact: rawToExact(finalVaultOtk.amount, token.decimals),
      lamports: finalVaultOtk.lamports.toString(),
      dataSha256: finalVaultOtk.dataSha256,
      verifiedEqual: true,
      endpoints: [...ENDPOINTS],
      slots: finalRead.slots,
    },
    transactions: state.steps,
    remaining: {
      slots: finalRead.slots,
      accounts: [
        {
          role: 'rig',
          address: cfg.rigAddress,
          lamports: exact(finalRead.accounts[0].lamports).toString(),
          owner: finalRead.accounts[0].owner,
        },
        {
          role: 'rig-usdc-ata',
          address: cfg.rigUsdcAta,
          lamports: finalRigUsdc.lamports.toString(),
          owner: TOKEN_PROGRAM,
          usdc: finalRigUsdc.amount.toString(),
        },
        {
          role: 'rig-otk-ata',
          address: rigOtkAta,
          lamports: finalRigOtk ? finalRigOtk.lamports.toString() : '0',
          owner: finalRigOtk ? TOKEN_PROGRAM : null,
          otk: finalRigOtk ? finalRigOtk.amount.toString() : '0',
        },
        {
          role: 'rehearsal-vault',
          address: cfg.rehearsalVault,
          lamports: exact(finalRead.accounts[3].lamports).toString(),
          owner: finalRead.accounts[3].owner,
        },
        {
          role: 'rehearsal-vault-usdc-ata',
          address: cfg.rehearsalUsdcAta,
          lamports: finalVaultUsdc.lamports.toString(),
          owner: TOKEN_PROGRAM,
          usdc: finalVaultUsdc.amount.toString(),
        },
        {
          role: 'rehearsal-vault-otk-ata',
          address: vaultOtkAta,
          lamports: finalVaultOtk.lamports.toString(),
          owner: TOKEN_PROGRAM,
          otk: finalVaultOtk.amount.toString(),
        },
      ],
    },
  };

  save(proofPath, proof);
  console.log(
    stringify({
      status: 'PASS',
      purchaseSignature: swapStep.signature,
      transferSignature: transferStep.signature,
      vaultTokenAccount: vaultOtkAta,
      vaultOtkRaw: finalVaultOtk.amount.toString(),
      vaultOtkExact: rawToExact(finalVaultOtk.amount, token.decimals),
      spent: proof.spent,
      initial: proof.initial,
      final: proof.final,
      proofSha256: hash(readFileSync(proofPath)),
    }),
  );
}

export async function run(mode) {
  assert(['--inspect', '--execute', '--verify'].includes(mode), 'choose --inspect, --execute or --verify');
  const cfg = loadConfig();
  if (mode === '--inspect') return inspect(cfg);
  if (mode === '--verify') return verifyRun(cfg);
  return execute(cfg);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let locked = false;
  try {
    if (existsSync(lockPath)) {
      const pid = Number(readFileSync(lockPath, 'utf8'));
      try {
        process.kill(pid, 0);
        throw new Error('another longtail rig process is running');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        unlinkSync(lockPath);
      }
    }
    const fd = openSync(lockPath, 'wx', 0o600);
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    locked = true;
    await run(process.argv[2]);
  } catch (error) {
    console.error(error?.stack ?? String(error));
    process.exitCode = 1;
  } finally {
    if (locked) unlinkSync(lockPath);
  }
}
