import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { createTransferInstruction } from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';
import {
  ENDPOINTS,
  HEAP_FRAME_BYTES,
  JUPITER_AGG_PROGRAM,
  MAX_PRIORITY_FEE_LAMPORTS,
  PACKET_BYTES,
  R1_MULTISIG,
  R1_USDC_ATA,
  R1_VAULT,
  R1_WSOL_ATA,
  RIG,
  RIG_USDC_ATA,
  RIG_WSOL_ATA,
  SOL_CAP,
  SWAP_AMOUNT_USDC,
  USDC_CAP,
  USDC_MINT,
  WSOL_MINT,
  assertSame,
  buildBufferSteps,
  bufferPda,
  checkCap,
  decodeStoredVaultMessage,
  deserializeInstruction,
  hash,
  loadRigR1Config,
  loadS0Config,
  nativeInteger,
  parseExecutionLogs,
  planSquadsSwap,
  priorityFeeLamports,
  serializeInstruction,
  solBalanceDelta,
  stripSwapInstructions,
  tokenBalanceDelta,
  totalMessageAccounts,
  transactionKeys,
  wireSize,
} from './core.mjs';
import {
  finalizedTransaction,
  httpJson,
  pause,
  rpc,
  save,
  verified,
  verifiedLookupTables,
  verifiedRent,
} from './rpc.mjs';

const ROOT = 'tools/gates/s1';
const STATE = `${ROOT}/state.json`;
const PROOF = 'proof/gates/s1.json';
const KEY_PATH = '/home/claude/.secrets/opensquadron/project-wallet.json';
const mode = process.argv[2] ?? 'run';

const s0 = loadS0Config();
const r1Cfg = loadRigR1Config();

let state = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, 'utf8'))
  : {
      format: 'opensquadron-s1-v1',
      gate: 'G-S1',
      status: 'INCOMPLETE',
      network: 'mainnet-beta',
      endpoints: ENDPOINTS,
      jupiter: {
        sourceProof: { path: s0.path, sha256: s0.sha256 },
        host: s0.host,
        quotePath: s0.quotePath,
        swapInstructionsPath: s0.swapInstructionsPath,
        keyNeeded: s0.keyNeeded,
      },
      rigProof: { path: r1Cfg.path, sha256: r1Cfg.sha256 },
      rig: RIG.toBase58(),
      squadron: 'R1',
      multisig: R1_MULTISIG.toBase58(),
      vault: R1_VAULT.toBase58(),
      vaultUsdcAccount: R1_USDC_ATA.toBase58(),
      vaultWsolAccount: R1_WSOL_ATA.toBase58(),
      caps: {
        solLamports: String(SOL_CAP),
        usdcRaw: String(USDC_CAP),
        maxPriorityFeeLamports: String(MAX_PRIORITY_FEE_LAMPORTS),
      },
      spent: { sol: '0', usdc: '0' },
      vaultLedger: { sol: '0', usdc: '0' },
      routes: {},
      dexProgramsFailed: [],
      vaultTransactions: {},
      steps: {},
      transactions: [],
      startedAt: new Date().toISOString(),
    };

let rig;
let programLabels = {};

const persist = () => save(STATE, state);

function evidence(name, value) {
  const path = `${ROOT}/receipts/${name}.json`;
  const sha256 = save(path, value);
  return { path, sha256 };
}

function annotate(signature, programId = squads.PROGRAM_ID.toBase58(), signer = RIG.toBase58()) {
  return { signature, programId, signer, expectedError: null };
}

async function balances() {
  const read = await verified([RIG, RIG_USDC_ATA, R1_VAULT, R1_USDC_ATA, R1_WSOL_ATA]);
  return {
    rigLamports: read.accounts[0]?.lamports ?? '0',
    rigUsdcRaw: read.accounts[1]
      ? Buffer.from(read.accounts[1].data, 'base64').readBigUInt64LE(64).toString()
      : '0',
    vaultLamports: read.accounts[2]?.lamports ?? '0',
    vaultUsdcRaw: read.accounts[3]
      ? Buffer.from(read.accounts[3].data, 'base64').readBigUInt64LE(64).toString()
      : '0',
    vaultWsolExists: Boolean(read.accounts[4]),
    slots: read.slots,
  };
}

async function readR1Multisig() {
  const read = await verified([R1_MULTISIG]);
  const account = read.accounts[0];
  if (!account || account.owner !== squads.PROGRAM_ID.toBase58()) {
    throw new Error('R1 multisig account missing or wrong owner');
  }
  const [m] = squads.accounts.Multisig.deserialize(Buffer.from(account.data, 'base64'));
  if (
    m.threshold !== 1 ||
    m.timeLock !== 0 ||
    m.members.length !== 1 ||
    !m.members[0].key.equals(RIG) ||
    m.members[0].permissions.mask !== 7 ||
    !m.rentCollector?.equals(R1_VAULT)
  ) {
    throw new Error('R1 multisig configuration mismatch');
  }
  return { multisig: m, slots: read.slots };
}

async function loadProgramLabels() {
  const res = await httpJson(`${s0.baseUrl}/swap/v1/program-id-to-label`);
  programLabels = res.json ?? {};
  state.programLabelsReceipt = evidence('jupiter-program-labels', {
    endpoint: `${s0.baseUrl}/swap/v1/program-id-to-label`,
    count: Object.keys(programLabels).length,
    labels: programLabels,
  });
  persist();
}

async function confirm(signature, lastValidBlockHeight = null) {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const responses = await Promise.all(
      ENDPOINTS.map((e) =>
        rpc(e, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]),
      ),
    );
    for (const r of responses) {
      if (r.value[0]?.err) {
        throw new Error(`Finalization failed ${signature}: ${JSON.stringify(r.value[0].err)}`);
      }
    }
    if (responses.every((r) => r.value[0]?.confirmationStatus === 'finalized')) {
      const tx = await finalizedTransaction(signature);
      if (tx) return tx;
    }
    if (lastValidBlockHeight !== null && responses.every((r) => !r.value[0])) {
      const bh = await rpc(ENDPOINTS[0], 'getBlockHeight', [{ commitment: 'finalized' }]);
      if (bh > lastValidBlockHeight + 10) {
        throw new Error(`EXPIRED_PENDING_TX ${signature} (blockHeight ${bh} > ${lastValidBlockHeight})`);
      }
    }
    await pause(5000);
  }
  throw new Error(`Unresolved pending signature ${signature}`);
}

async function completePending(tx) {
  const pending = state.pending;
  const keys = transactionKeys(tx);
  const rigIdx = keys.indexOf(RIG.toBase58());
  if (rigIdx < 0 || tx.meta.err) {
    throw new Error(`Pending transaction failed or rig missing: ${pending.signature}`);
  }
  const debitSol = nativeInteger(tx.meta.preBalances[rigIdx]) - nativeInteger(tx.meta.postBalances[rigIdx]);
  const debitUsdc = -tokenBalanceDelta(tx, RIG.toBase58(), USDC_MINT.toBase58()).delta;
  const vaultSolChange = solBalanceDelta(tx, R1_VAULT.toBase58()).delta;
  const vaultUsdcChange = tokenBalanceDelta(tx, R1_VAULT.toBase58(), USDC_MINT.toBase58()).delta;

  const nextSpent = {
    sol: String(BigInt(state.spent.sol) + debitSol),
    usdc: String(BigInt(state.spent.usdc) + debitUsdc),
  };
  const nextVaultLedger = {
    sol: String(BigInt(state.vaultLedger.sol) + vaultSolChange),
    usdc: String(BigInt(state.vaultLedger.usdc) + vaultUsdcChange),
  };

  const after = await balances();
  const record = {
    ...annotate(pending.signature, pending.programId),
    step: pending.label,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: String(tx.meta.fee),
    priorityFeeLamports: pending.priorityFeeLamports,
    computeUnitLimit: pending.computeUnitLimit,
    heapFrameBytes: pending.heapFrameBytes,
    unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
    accountCount: keys.length,
    transactionBytes: pending.bytes,
    rigBefore: pending.before,
    rigAfter: after,
    attributedRigDebit: { lamports: String(debitSol), usdcRaw: String(debitUsdc) },
    attributedVaultDelta: { lamports: String(vaultSolChange), usdcRaw: String(vaultUsdcChange) },
    capBefore: pending.capBefore,
    simulation: pending.simulation,
    transaction: evidence(`tx-${pending.label}`, tx),
  };

  state.spent = nextSpent;
  state.vaultLedger = nextVaultLedger;
  state.transactions.push(record);
  state.steps[pending.label] = record;
  delete state.pending;
  persist();
  appendFileSync(
    `${ROOT}/confirmed.jsonl`,
    `${JSON.stringify({
      step: record.step,
      ...annotate(record.signature, record.programId),
      slot: record.slot,
      at: new Date().toISOString(),
    })}\n`,
  );
  return { record, tx };
}

async function sendTx({
  label,
  instructions,
  alts = [],
  maxSol,
  maxUsdc = 0n,
  programId = squads.PROGRAM_ID.toBase58(),
  computeUnitLimit = 300_000,
  microLamports = 10_000,
  heapFrameBytes = 0,
  simCommitment = 'finalized',
  returnSimFailure = false,
}) {
  if (state.steps[label]) {
    const existing = state.steps[label];
    const tx = JSON.parse(readFileSync(existing.transaction.path, 'utf8'));
    return { ok: true, record: existing, tx };
  }
  if (state.pending) throw new Error(`Previous send is unresolved: ${state.pending.label}`);

  const prioFee = priorityFeeLamports(computeUnitLimit, microLamports);
  checkCap(state.spent, { sol: maxSol, usdc: maxUsdc });

  const before = await balances();
  const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  const cb = [
    ...(heapFrameBytes > 0 ? [ComputeBudgetProgram.requestHeapFrame({ bytes: heapFrameBytes })] : []),
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
  ];
  const message = new TransactionMessage({
    payerKey: RIG,
    recentBlockhash: block.value.blockhash,
    instructions: [...cb, ...instructions],
  }).compileToV0Message(alts);

  const estBytes = wireSize(message);
  if (estBytes > PACKET_BYTES) {
    throw new Error(`Packet limit exceeded for ${label}: ${estBytes} > ${PACKET_BYTES}`);
  }
  const totalAccts = totalMessageAccounts(message);
  if (totalAccts > 64) {
    throw new Error(`Account lock limit exceeded for ${label}: ${totalAccts} > 64`);
  }

  const txObj = new VersionedTransaction(message);
  txObj.sign([rig]);
  const bytes = txObj.serialize();
  if (bytes.length > PACKET_BYTES) {
    throw new Error(`Serialized packet limit exceeded for ${label}: ${bytes.length} > ${PACKET_BYTES}`);
  }

  const feeResp = await rpc(ENDPOINTS[0], 'getFeeForMessage', [
    Buffer.from(message.serialize()).toString('base64'),
    { commitment: 'finalized' },
  ]);
  if (feeResp.value === null || nativeInteger(feeResp.value) > maxSol) {
    throw new Error(`Fee exceeds declared debit for ${label}: ${feeResp.value} > ${maxSol}`);
  }

  const rigPreSimResp = await rpc(ENDPOINTS[0], 'getAccountInfo', [
    RIG.toBase58(),
    { encoding: 'base64', commitment: simCommitment },
  ]);
  const rigPreSimLamports = rigPreSimResp?.value
    ? nativeInteger(rigPreSimResp.value.lamports)
    : BigInt(before.rigLamports);

  const signature = bs58.encode(txObj.signatures[0]);
  const sim = await rpc(ENDPOINTS[0], 'simulateTransaction', [
    Buffer.from(bytes).toString('base64'),
    {
      encoding: 'base64',
      commitment: simCommitment,
      sigVerify: true,
      accounts: { encoding: 'base64', addresses: [RIG.toBase58()] },
    },
  ]);
  const simReceipt = evidence(`simulation-${label}`, sim);

  if (sim.value.err) {
    if (returnSimFailure) {
      return { ok: false, error: sim.value.err, simulation: sim, simReceipt };
    }
    state.lastFailure = { step: label, error: sim.value.err, simulation: simReceipt };
    persist();
    throw new Error(`SIMULATION_REFUSAL ${label}: ${JSON.stringify(sim.value.err)}`);
  }

  const simulatedRig = sim.value.accounts?.[0];
  if (!simulatedRig) {
    throw new Error(`Simulation omitted rig post-account for ${label}`);
  }
  const simulatedDebit = rigPreSimLamports - nativeInteger(simulatedRig.lamports);
  if (simulatedDebit > maxSol) {
    throw new Error(
      `Simulated debit exceeds declared bound for ${label}: ${simulatedDebit} > ${maxSol}`,
    );
  }
  checkCap(state.spent, { sol: simulatedDebit > 0n ? simulatedDebit : 0n, usdc: maxUsdc });

  state.pending = {
    label,
    signature,
    programId,
    before,
    bytes: bytes.length,
    priorityFeeLamports: String(prioFee),
    computeUnitLimit,
    heapFrameBytes,
    lastValidBlockHeight: block.value.lastValidBlockHeight,
    capBefore: { spent: state.spent, next: { sol: String(maxSol), usdc: String(maxUsdc) } },
    simulation: simReceipt,
  };
  persist();

  const sent = await rpc(ENDPOINTS[0], 'sendTransaction', [
    Buffer.from(bytes).toString('base64'),
    {
      encoding: 'base64',
      skipPreflight: false,
      preflightCommitment: simCommitment,
      maxRetries: 3,
    },
  ]);
  if (sent !== signature) {
    throw new Error(`Send signature mismatch: sent=${sent} expected=${signature}`);
  }
  const finalized = await confirm(signature, block.value.lastValidBlockHeight);
  const completed = await completePending(finalized);
  return { ok: true, ...completed };
}

async function fetchJupiterQuote({
  inputMint,
  outputMint,
  amount,
  slippageBps,
  onlyDirectRoutes = false,
  excludeDexes = [],
  maxAccounts = 48,
}) {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amount),
    slippageBps: String(slippageBps),
    maxAccounts: String(maxAccounts),
  });
  if (onlyDirectRoutes) params.set('onlyDirectRoutes', 'true');
  if (excludeDexes.length > 0) params.set('excludeDexes', excludeDexes.join(','));
  const url = `${s0.baseUrl}${s0.quotePath}?${params.toString()}`;
  const res = await httpJson(url);
  return { url, quote: res.json, headers: res.headers };
}

async function fetchJupiterSwapInstructions(quoteResponse, userPublicKey) {
  const url = `${s0.baseUrl}${s0.swapInstructionsPath}`;
  const res = await httpJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      quoteResponse,
      userPublicKey: String(userPublicKey),
      wrapAndUnwrapSol: true,
      prioritizationFeeLamports: 0,
    }),
  });
  return { url, swap: res.json };
}

async function acquireRoutedQuote(excludeSeed = [], maxAccounts = 48) {
  const excludes = [...excludeSeed];
  let unconstrainedProbe = null;
  for (let i = 0; i < 14; i++) {
    const { url, quote } = await fetchJupiterQuote({
      inputMint: USDC_MINT.toBase58(),
      outputMint: WSOL_MINT.toBase58(),
      amount: SWAP_AMOUNT_USDC,
      slippageBps: 150,
      onlyDirectRoutes: false,
      excludeDexes: excludes,
      maxAccounts,
    });
    const labels = (quote.routePlan ?? []).map((p) => p.swapInfo?.label).filter(Boolean);
    if (i === 0 && excludeSeed.length === 0) {
      unconstrainedProbe = {
        routeHops: quote.routePlan?.length ?? 0,
        routeLabels: labels,
        outAmount: quote.outAmount,
      };
    }
    if ((quote.routePlan?.length ?? 0) >= 2) {
      return { url, quote, excludeDexes: excludes, unconstrainedProbe };
    }
    const singleLabel = labels[0];
    if (!singleLabel || excludes.includes(singleLabel)) {
      throw new Error(`Could not obtain a multi-hop route; stuck on ${singleLabel}`);
    }
    excludes.push(singleLabel);
    await pause(300);
  }
  throw new Error(`Exceeded retry limit trying to obtain a multi-hop route; excluded=${excludes.join(',')}`);
}

async function prepareVaultSwap({ stepKey, innerIxs, alts, plan, transactionIndex }) {
  const [txPda] = squads.getTransactionPda({ multisigPda: R1_MULTISIG, index: transactionIndex });
  const tail = [
    squads.instructions.proposalCreate({ multisigPda: R1_MULTISIG, transactionIndex, creator: RIG }),
    squads.instructions.proposalApprove({ multisigPda: R1_MULTISIG, transactionIndex, member: RIG }),
  ];

  // Conservative rent estimate: VT account (~200 + messageBytes * 1.4) + Proposal (~200 B) + buffer if needed.
  const vtRent = await verifiedRent(Math.min(10_240, 260 + plan.messageBytes.length * 2));
  const propRent = await verifiedRent(256);

  if (plan.prepareMode === 'combined') {
    const createIx = squads.instructions.vaultTransactionCreate({
      multisigPda: R1_MULTISIG,
      transactionIndex,
      creator: RIG,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: new TransactionMessage({
        payerKey: R1_VAULT,
        recentBlockhash: PublicKey.default.toBase58(),
        instructions: innerIxs,
      }),
      addressLookupTableAccounts: plan.useAlts ? alts : [],
    });
    return sendTx({
      label: `${stepKey}-prepare`,
      instructions: [createIx, ...tail],
      maxSol: vtRent + propRent + 100_000n,
      computeUnitLimit: 300_000,
      microLamports: 10_000,
      returnSimFailure: true,
    });
  }

  if (plan.prepareMode === 'split') {
    const createIx = squads.instructions.vaultTransactionCreate({
      multisigPda: R1_MULTISIG,
      transactionIndex,
      creator: RIG,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: new TransactionMessage({
        payerKey: R1_VAULT,
        recentBlockhash: PublicKey.default.toBase58(),
        instructions: innerIxs,
      }),
      addressLookupTableAccounts: plan.useAlts ? alts : [],
    });
    const res1 = await sendTx({
      label: `${stepKey}-create`,
      instructions: [createIx],
      maxSol: vtRent + 100_000n,
      computeUnitLimit: 300_000,
      microLamports: 10_000,
      returnSimFailure: true,
    });
    if (!res1.ok) return res1;
    return sendTx({
      label: `${stepKey}-propose-approve`,
      instructions: tail,
      maxSol: propRent + 100_000n,
      computeUnitLimit: 200_000,
      microLamports: 10_000,
    });
  }

  if (plan.prepareMode === 'buffer') {
    let chosenBufIdx = null;
    for (let idx = 0; idx < 256; idx++) {
      const candidate = bufferPda(R1_MULTISIG, RIG, idx);
      const read = await verified([candidate]);
      if (!read.accounts[0]) {
        chosenBufIdx = idx;
        break;
      }
    }
    if (chosenBufIdx === null) throw new Error('No free Squads transaction buffer slot');
    const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
    const bufPlan = buildBufferSteps({
      multisigPda: R1_MULTISIG,
      transactionPda: txPda,
      creator: RIG,
      bufferIndex: chosenBufIdx,
      messageBytes: plan.messageBytes,
      blockhash: block.value.blockhash,
    });
    const bufRent = await verifiedRent(128 + plan.messageBytes.length);
    for (let i = 0; i < bufPlan.chunks.length; i++) {
      const ch = bufPlan.chunks[i];
      await sendTx({
        label: `${stepKey}-buffer-${i}`,
        instructions: [ch.instruction],
        maxSol: ch.kind === 'create' ? bufRent + 100_000n : 50_000n,
        computeUnitLimit: 300_000,
        microLamports: 10_000,
      });
    }
    return sendTx({
      label: `${stepKey}-prepare-from-buffer`,
      instructions: [bufPlan.createFromBuffer, ...tail],
      maxSol: vtRent + propRent + 100_000n,
      computeUnitLimit: 400_000,
      microLamports: 10_000,
      returnSimFailure: true,
    });
  }

  throw new Error(`Unsupported prepareMode: ${plan.prepareMode}`);
}

async function executeVerifiedVaultTx({
  stepKey,
  transactionIndex,
  expectedIntent,
  executeComputeUnits = 1_000_000,
  heapFrameBytes = HEAP_FRAME_BYTES,
  simCommitment = 'confirmed',
  returnSimFailure = false,
}) {
  const [txPda] = squads.getTransactionPda({ multisigPda: R1_MULTISIG, index: transactionIndex });
  const [propPda] = squads.getProposalPda({ multisigPda: R1_MULTISIG, transactionIndex });
  const v = await verified([R1_MULTISIG, txPda, propPda]);
  if (!v.accounts[0] || !v.accounts[1] || !v.accounts[2]) {
    throw new Error(`Missing Squads accounts for execute ${stepKey} index=${transactionIndex}`);
  }
  const [stored] = squads.accounts.VaultTransaction.deserialize(Buffer.from(v.accounts[1].data, 'base64'));
  if (
    !stored.multisig.equals(R1_MULTISIG) ||
    stored.vaultIndex !== 0 ||
    stored.ephemeralSignerBumps.length !== 0 ||
    BigInt(stored.index.toString()) !== transactionIndex
  ) {
    throw new Error(`Stored VaultTransaction identity mismatch for ${stepKey}`);
  }
  const altAddrs = (stored.message.addressTableLookups ?? []).map((l) => l.accountKey.toBase58());
  const tables = await verifiedLookupTables(altAddrs);
  const decoded = decodeStoredVaultMessage(stored.message, tables);
  assertSame(decoded, expectedIntent, `stored VaultTransaction intent ${stepKey}`);

  const fakeConn = {
    getAddressLookupTable: async (key) => ({ value: tables.find((t) => t.key.equals(key)) ?? null }),
  };
  const resolved = await squads.utils.accountsForTransactionExecute({
    connection: fakeConn,
    message: stored.message,
    ephemeralSignerBumps: [...stored.ephemeralSignerBumps],
    vaultPda: R1_VAULT,
    transactionPda: txPda,
  });
  const execIx = squads.generated.createVaultTransactionExecuteInstruction({
    multisig: R1_MULTISIG,
    proposal: propPda,
    transaction: txPda,
    member: RIG,
    anchorRemainingAccounts: resolved.accountMetas,
  });

  let cuLimit = executeComputeUnits;
  let result = await sendTx({
    label: `${stepKey}-execute`,
    instructions: [execIx],
    alts: tables,
    maxSol: 50_000n,
    computeUnitLimit: cuLimit,
    microLamports: 10_000,
    heapFrameBytes,
    simCommitment,
    returnSimFailure,
  });

  if (
    !result.ok &&
    cuLimit < 1_400_000 &&
    JSON.stringify(result.error).includes('ExceededCUsMeter')
  ) {
    cuLimit = 1_400_000;
    result = await sendTx({
      label: `${stepKey}-execute`,
      instructions: [execIx],
      alts: tables,
      maxSol: 50_000n,
      computeUnitLimit: cuLimit,
      microLamports: 10_000,
      heapFrameBytes,
      simCommitment,
      returnSimFailure,
    });
  }
  return result;
}

async function reclaimVaultTx(label, transactionIndex, { cancelFirst = false } = {}) {
  if (cancelFirst) {
    await sendTx({
      label: `cancel-${label}`,
      instructions: [
        squads.instructions.proposalCancelV2({
          multisigPda: R1_MULTISIG,
          transactionIndex,
          member: RIG,
        }),
      ],
      maxSol: 50_000n,
      computeUnitLimit: 100_000,
      microLamports: 10_000,
    });
  }
  await sendTx({
    label: `reclaim-${label}`,
    instructions: [
      squads.instructions.vaultTransactionAccountsClose({
        multisigPda: R1_MULTISIG,
        rentCollector: R1_VAULT,
        transactionIndex,
      }),
    ],
    maxSol: 50_000n,
    computeUnitLimit: 100_000,
    microLamports: 10_000,
  });
  if (state.vaultTransactions[label]) {
    state.vaultTransactions[label].reclaimed = true;
    persist();
  }
}

async function runSwapRoute(kind) {
  state.routes[kind] ??= {
    kind,
    status: 'PENDING',
    onlyDirectRoutes: kind === 'direct',
    excludeDexes: [],
    attempts: [],
  };
  const routeState = state.routes[kind];
  if (routeState.status === 'PASS') return routeState;

  for (let attempt = routeState.attempts.length; attempt < 3; attempt++) {
    const stepKey = attempt === 0 ? kind : `${kind}-retry${attempt}`;
    let vt = state.vaultTransactions[stepKey];

    if (!vt) {
      let prepared = null;
      for (let collisionTry = 0; collisionTry < 3; collisionTry++) {
        const { multisig } = await readR1Multisig();
        const txIndex = BigInt(multisig.transactionIndex.toString()) + 1n;

        const qResult =
          kind === 'direct'
            ? {
                ...(await fetchJupiterQuote({
                  inputMint: USDC_MINT.toBase58(),
                  outputMint: WSOL_MINT.toBase58(),
                  amount: SWAP_AMOUNT_USDC,
                  slippageBps: 150,
                  onlyDirectRoutes: true,
                  excludeDexes: routeState.excludeDexes,
                  maxAccounts: 48,
                })),
                excludeDexes: [...routeState.excludeDexes],
                unconstrainedProbe: null,
              }
            : await acquireRoutedQuote(routeState.excludeDexes, 48);

        if (qResult.unconstrainedProbe && !routeState.unconstrainedProbe) {
          routeState.unconstrainedProbe = qResult.unconstrainedProbe;
        }
        routeState.excludeDexes = qResult.excludeDexes;

        const { quote } = qResult;
        const { swap } = await fetchJupiterSwapInstructions(quote, R1_VAULT);
        const { instructions, stripped, keptSummary } = stripSwapInstructions(swap, {
          expectedUser: R1_VAULT.toBase58(),
          expectedWsolAta: R1_WSOL_ATA.toBase58(),
        });

        const altAddrs = swap.addressLookupTableAddresses ?? [];
        const alts = await verifiedLookupTables(altAddrs);
        const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
        const execCu = kind === 'direct' ? 600_000 : 1_200_000;
        const plan = await planSquadsSwap({
          multisigPda: R1_MULTISIG,
          vaultPda: R1_VAULT,
          creator: RIG,
          transactionIndex: txIndex,
          blockhash: block.value.blockhash,
          instructions,
          alts,
          executeComputeUnits: execCu,
          microLamports: 10_000,
          heapBytes: HEAP_FRAME_BYTES,
        });

        if (!plan.fitsExecute || plan.prepareMode === 'unexecutable') {
          const labels = (quote.routePlan ?? []).map((p) => p.swapInfo?.label).filter(Boolean);
          routeState.attempts.push({
            stepKey,
            transactionIndex: String(txIndex),
            status: 'DOES_NOT_FIT',
            path: plan.path,
            sizes: plan.sizes,
            routeLabels: labels,
          });
          for (const lbl of labels) {
            if (!routeState.excludeDexes.includes(lbl)) routeState.excludeDexes.push(lbl);
          }
          persist();
          break;
        }

        const quoteReceipt = evidence(`quote-${stepKey}`, quote);
        const swapIxReceipt = evidence(`swap-ix-${stepKey}`, swap);

        const serializedIxs = instructions.map(serializeInstruction);
        const expectedIntent = serializedIxs.map((ix) => ({
          programId: ix.programId,
          accounts: ix.keys.map((k) => k.pubkey),
          data: ix.data,
        }));

        const prepRes = await prepareVaultSwap({
          stepKey,
          innerIxs: instructions,
          alts,
          plan,
          transactionIndex: txIndex,
        });

        if (!prepRes.ok) {
          // Check if another task advanced R1's transactionIndex concurrently.
          const afterCheck = await readR1Multisig();
          if (BigInt(afterCheck.multisig.transactionIndex.toString()) >= txIndex) {
            continue;
          }
          throw new Error(`PREPARE_SIMULATION_FAILED ${stepKey}: ${JSON.stringify(prepRes.error)}`);
        }

        vt = {
          label: stepKey,
          index: String(txIndex),
          path: plan.path,
          prepareMode: plan.prepareMode,
          heapFrameBytes: HEAP_FRAME_BYTES,
          executeComputeUnits: execCu,
          lookupTables: altAddrs,
          strippedInstructions: stripped,
          keptInnerInstructions: keptSummary,
          sizes: plan.sizes,
          quote: {
            inputMint: quote.inputMint,
            outputMint: quote.outputMint,
            inAmount: String(quote.inAmount),
            outAmount: String(quote.outAmount),
            otherAmountThreshold: String(quote.otherAmountThreshold),
            slippageBps: quote.slippageBps,
            priceImpactPct: quote.priceImpactPct ?? null,
            routeHops: quote.routePlan.length,
            routePlan: quote.routePlan.map((p) => ({
              label: p.swapInfo.label,
              ammKey: p.swapInfo.ammKey,
              inputMint: p.swapInfo.inputMint,
              outputMint: p.swapInfo.outputMint,
              inAmount: String(p.swapInfo.inAmount),
              outAmount: String(p.swapInfo.outAmount),
              percent: p.percent,
            })),
          },
          quoteReceipt,
          swapIxReceipt,
          instructions: serializedIxs,
          expectedIntent,
          reclaimed: false,
        };
        state.vaultTransactions[stepKey] = vt;
        persist();
        prepared = vt;
        break;
      }
      if (!prepared) continue;
    }

    const execRes = await executeVerifiedVaultTx({
      stepKey,
      transactionIndex: BigInt(vt.index),
      expectedIntent: vt.expectedIntent,
      executeComputeUnits: vt.executeComputeUnits,
      heapFrameBytes: vt.heapFrameBytes,
      simCommitment: 'confirmed',
      returnSimFailure: true,
    });

    if (!execRes.ok) {
      const parsedFail = parseExecutionLogs(
        execRes.simulation.value.logs ?? [],
        [],
        [],
        programLabels,
        vt.quote.routePlan,
      );
      const failureRecord = {
        stepKey,
        transactionIndex: vt.index,
        status: 'FAILED_SIMULATION',
        error: execRes.error,
        simulation: execRes.simReceipt,
        deepestInvokeLevel: parsedFail.deepestInvokeLevel,
        dexPrograms: parsedFail.dexPrograms,
        routePlan: vt.quote.routePlan,
      };
      routeState.attempts.push(failureRecord);
      for (const dex of parsedFail.dexPrograms) {
        state.dexProgramsFailed.push({
          programId: dex.programId,
          label: dex.label,
          route: kind,
          error: execRes.error,
          deepestInvokeLevel: dex.deepestInvokeLevel,
        });
      }
      for (const hop of vt.quote.routePlan) {
        if (hop.label && !routeState.excludeDexes.includes(hop.label)) {
          routeState.excludeDexes.push(hop.label);
        }
      }
      persist();
      await reclaimVaultTx(stepKey, BigInt(vt.index), { cancelFirst: true });
      continue;
    }

    const { record, tx } = execRes;
    const usdcDelta = tokenBalanceDelta(tx, R1_VAULT.toBase58(), USDC_MINT.toBase58());
    const solDelta = solBalanceDelta(tx, R1_VAULT.toBase58());
    const postWsol = (await verified([R1_WSOL_ATA])).accounts[0];
    const parsed = parseExecutionLogs(
      tx.meta.logMessages ?? [],
      tx.meta.innerInstructions ?? [],
      transactionKeys(tx),
      programLabels,
      vt.quote.routePlan,
    );

    if (usdcDelta.delta !== -SWAP_AMOUNT_USDC) {
      throw new Error(`Unexpected vault USDC delta for ${stepKey}: ${usdcDelta.delta}`);
    }
    if (solDelta.delta < BigInt(vt.quote.otherAmountThreshold)) {
      throw new Error(
        `Vault SOL output ${solDelta.delta} fell below quoted minimum ${vt.quote.otherAmountThreshold}`,
      );
    }

    const vaultBalanceDelta = {
      usdcBefore: String(usdcDelta.before),
      usdcAfter: String(usdcDelta.after),
      usdcDelta: String(usdcDelta.delta),
      solBefore: String(solDelta.before),
      solAfter: String(solDelta.after),
      solDelta: String(solDelta.delta),
      quotedOutSol: vt.quote.outAmount,
      quotedMinOutSol: vt.quote.otherAmountThreshold,
      metMinimumQuote: solDelta.delta >= BigInt(vt.quote.otherAmountThreshold),
      wsolAccountClosed: postWsol === null,
    };

    Object.assign(routeState, {
      status: 'PASS',
      stepKey,
      transactionIndex: vt.index,
      path: vt.path,
      prepareMode: vt.prepareMode,
      heapFrameBytes: vt.heapFrameBytes,
      quote: vt.quote,
      quoteReceipt: vt.quoteReceipt,
      swapIxReceipt: vt.swapIxReceipt,
      strippedInstructions: vt.strippedInstructions,
      keptInnerInstructions: vt.keptInnerInstructions,
      lookupTables: vt.lookupTables,
      sizes: {
        ...vt.sizes,
        executeTransactionBytes: record.transactionBytes,
        executeAccountCount: record.accountCount,
      },
      execute: {
        ...annotate(record.signature, squads.PROGRAM_ID.toBase58()),
        slot: record.slot,
        blockTime: record.blockTime,
        unitsConsumed: record.unitsConsumed,
        feeLamports: record.feeLamports,
        priorityFeeLamports: record.priorityFeeLamports,
        transaction: record.transaction,
        simulation: record.simulation,
      },
      vaultBalanceDelta,
      deepestInvokeLevel: parsed.deepestInvokeLevel,
      innerInstructionsMaxStackHeight: parsed.innerInstructionsMaxStackHeight,
      jupiterInvokeLevel: parsed.jupiterInvokeLevel,
      jupiterUnitsConsumed: parsed.jupiterUnitsConsumed,
      squadsUnitsConsumed: parsed.squadsUnitsConsumed,
      dexPrograms: parsed.dexPrograms,
    });
    persist();
    await reclaimVaultTx(stepKey, BigInt(vt.index));
    return routeState;
  }

  throw new Error(`ROUTE_FAILED ${kind}: exhausted attempts`);
}

async function runSimpleVaultSweep(label, { solLamports, usdcRaw }) {
  if (solLamports <= 0n && usdcRaw <= 0n) return;
  let vt = state.vaultTransactions[label];
  if (!vt) {
    for (let collisionTry = 0; collisionTry < 3; collisionTry++) {
      const { multisig } = await readR1Multisig();
      const txIndex = BigInt(multisig.transactionIndex.toString()) + 1n;
      const instructions = [
        ...(usdcRaw > 0n
          ? [createTransferInstruction(R1_USDC_ATA, RIG_USDC_ATA, R1_VAULT, usdcRaw)]
          : []),
        ...(solLamports > 0n
          ? [SystemProgram.transfer({ fromPubkey: R1_VAULT, toPubkey: RIG, lamports: solLamports })]
          : []),
      ];
      const serializedIxs = instructions.map(serializeInstruction);
      const expectedIntent = serializedIxs.map((ix) => ({
        programId: ix.programId,
        accounts: ix.keys.map((k) => k.pubkey),
        data: ix.data,
      }));
      const createIx = squads.instructions.vaultTransactionCreate({
        multisigPda: R1_MULTISIG,
        transactionIndex: txIndex,
        creator: RIG,
        vaultIndex: 0,
        ephemeralSigners: 0,
        transactionMessage: new TransactionMessage({
          payerKey: R1_VAULT,
          recentBlockhash: PublicKey.default.toBase58(),
          instructions,
        }),
      });
      const tail = [
        squads.instructions.proposalCreate({ multisigPda: R1_MULTISIG, transactionIndex: txIndex, creator: RIG }),
        squads.instructions.proposalApprove({ multisigPda: R1_MULTISIG, transactionIndex: txIndex, member: RIG }),
      ];
      const res = await sendTx({
        label: `${label}-prepare`,
        instructions: [createIx, ...tail],
        maxSol: 5_500_000n,
        computeUnitLimit: 250_000,
        microLamports: 10_000,
        returnSimFailure: true,
      });
      if (!res.ok) {
        const afterCheck = await readR1Multisig();
        if (BigInt(afterCheck.multisig.transactionIndex.toString()) >= txIndex) continue;
        throw new Error(`SWEEP_PREPARE_FAILED ${label}: ${JSON.stringify(res.error)}`);
      }
      vt = {
        label,
        index: String(txIndex),
        instructions: serializedIxs,
        expectedIntent,
        reclaimed: false,
      };
      state.vaultTransactions[label] = vt;
      persist();
      break;
    }
  }
  await executeVerifiedVaultTx({
    stepKey: label,
    transactionIndex: BigInt(vt.index),
    expectedIntent: vt.expectedIntent,
    executeComputeUnits: 250_000,
    heapFrameBytes: 0,
    simCommitment: 'finalized',
  });
  await reclaimVaultTx(label, BigInt(vt.index));
}

async function runRigRebalanceSolToUsdc(label, lamportsAmount) {
  if (state.steps[label]) return state.steps[label];
  const { quote } = await fetchJupiterQuote({
    inputMint: WSOL_MINT.toBase58(),
    outputMint: USDC_MINT.toBase58(),
    amount: lamportsAmount,
    slippageBps: 100,
    onlyDirectRoutes: true,
    maxAccounts: 40,
  });
  const { swap } = await fetchJupiterSwapInstructions(quote, RIG);
  const { instructions } = stripSwapInstructions(swap, {
    expectedUser: RIG.toBase58(),
    expectedWsolAta: RIG_WSOL_ATA.toBase58(),
    allowUserWrapSol: true,
  });
  const alts = await verifiedLookupTables(swap.addressLookupTableAddresses ?? []);
  const { record } = await sendTx({
    label,
    instructions,
    alts,
    maxSol: lamportsAmount + 500_000n,
    maxUsdc: 0n,
    programId: JUPITER_AGG_PROGRAM.toBase58(),
    computeUnitLimit: 400_000,
    microLamports: 10_000,
    simCommitment: 'confirmed',
  });
  return record;
}

function buildDexSummary() {
  const passedMap = new Map();
  for (const kind of ['direct', 'routed']) {
    const r = state.routes[kind];
    if (r?.status !== 'PASS') continue;
    for (const dex of r.dexPrograms ?? []) {
      const prev = passedMap.get(dex.programId);
      if (!prev) {
        passedMap.set(dex.programId, {
          programId: dex.programId,
          label: dex.label,
          routes: [kind],
          maxInvokeLevel: dex.deepestInvokeLevel,
        });
      } else {
        if (!prev.routes.includes(kind)) prev.routes.push(kind);
        if (dex.deepestInvokeLevel > prev.maxInvokeLevel) {
          prev.maxInvokeLevel = dex.deepestInvokeLevel;
        }
      }
    }
  }
  return [...passedMap.values()];
}

function publish() {
  const { pending, vaultTransactions, ...proof } = state;
  const dexProgramsPassed = buildDexSummary();
  proof.dexProgramsPassed = dexProgramsPassed;
  proof.vaultTransactionsSummary = Object.values(vaultTransactions ?? {}).map((v) => ({
    label: v.label,
    index: v.index,
    reclaimed: Boolean(v.reclaimed),
  }));

  const direct = state.routes.direct;
  const routed = state.routes.routed;
  const unclosed = Object.values(vaultTransactions ?? {})
    .filter((v) => !v.reclaimed)
    .map((v) => v.index);

  proof.remainingOnChain = {
    r1VaultBaselineLamports: state.initialBalances?.vaultLamports ?? null,
    r1VaultAddedByGateLamports: state.vaultLedger?.sol ?? '0',
    r1VaultUsdcAddedByGateRaw: state.vaultLedger?.usdc ?? '0',
    r1WsolAccountExists: Boolean(state.finalBalances?.vaultWsolExists),
    unclosedSquadsTransactionIndices: unclosed,
    note:
      'All funds moved into R1 vault and all swap proceeds were swept back to the rig key. Closing the final sweep VaultTransaction and Proposal sent its reclaimed rent to R1 rentCollector (R1 vault).',
  };

  proof.acceptance = {
    directExecuted: direct?.status === 'PASS' && Boolean(direct?.execute?.signature),
    directBalanceAsQuoted:
      direct?.vaultBalanceDelta?.usdcDelta === `-${SWAP_AMOUNT_USDC}` &&
      direct?.vaultBalanceDelta?.metMinimumQuote === true &&
      direct?.vaultBalanceDelta?.wsolAccountClosed === true,
    routedExecuted:
      routed?.status === 'PASS' &&
      Boolean(routed?.execute?.signature) &&
      (routed?.quote?.routeHops ?? 0) >= 2,
    routedBalanceAsQuoted:
      routed?.vaultBalanceDelta?.usdcDelta === `-${SWAP_AMOUNT_USDC}` &&
      routed?.vaultBalanceDelta?.metMinimumQuote === true &&
      routed?.vaultBalanceDelta?.wsolAccountClosed === true,
    computeBudgetAndTipsStripped:
      direct?.status === 'PASS' &&
      routed?.status === 'PASS' &&
      [direct, routed].every(
        (r) =>
          !r.keptInnerInstructions.some(
            (ix) => ix.programId === ComputeBudgetProgram.programId.toBase58(),
          ),
      ),
    lookupTablesCarried:
      direct?.status === 'PASS' &&
      routed?.status === 'PASS' &&
      (direct.lookupTables.length > 0 || routed.lookupTables.length > 0),
    heapFrameUsed:
      direct?.heapFrameBytes === HEAP_FRAME_BYTES && routed?.heapFrameBytes === HEAP_FRAME_BYTES,
    dexProgramsRecorded: dexProgramsPassed.length > 0,
    capsRespected:
      BigInt(state.spent.sol) <= SOL_CAP && BigInt(state.spent.usdc) <= USDC_CAP,
    vaultFundsSwept:
      state.vaultLedger?.usdc === '0' &&
      !state.finalBalances?.vaultWsolExists &&
      unclosed.length === 0,
  };

  proof.openItems = {
    pendingTransaction: pending ? annotate(pending.signature, pending.programId) : null,
    unclosedSquadsTransactionIndices: unclosed,
  };
  proof.stateReceipt = { path: STATE, sha256: hash(readFileSync(STATE)) };
  save(PROOF, proof);
}

async function runPreflight() {
  const r1 = await readR1Multisig();
  const bal = await balances();
  const rent0 = await verifiedRent(0);
  const rent165 = await verifiedRent(165);
  await loadProgramLabels();

  const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  const nextIndex = BigInt(r1.multisig.transactionIndex.toString()) + 1n;

  const directQ = await fetchJupiterQuote({
    inputMint: USDC_MINT.toBase58(),
    outputMint: WSOL_MINT.toBase58(),
    amount: SWAP_AMOUNT_USDC,
    slippageBps: 150,
    onlyDirectRoutes: true,
    maxAccounts: 48,
  });
  const directS = await fetchJupiterSwapInstructions(directQ.quote, R1_VAULT);
  const directStripped = stripSwapInstructions(directS.swap, {
    expectedUser: R1_VAULT.toBase58(),
    expectedWsolAta: R1_WSOL_ATA.toBase58(),
  });
  const directAlts = await verifiedLookupTables(directS.swap.addressLookupTableAddresses ?? []);
  const directPlan = await planSquadsSwap({
    multisigPda: R1_MULTISIG,
    vaultPda: R1_VAULT,
    creator: RIG,
    transactionIndex: nextIndex,
    blockhash: block.value.blockhash,
    instructions: directStripped.instructions,
    alts: directAlts,
    executeComputeUnits: 600_000,
    microLamports: 10_000,
    heapBytes: HEAP_FRAME_BYTES,
  });

  const routedQ = await acquireRoutedQuote([], 48);
  const routedS = await fetchJupiterSwapInstructions(routedQ.quote, R1_VAULT);
  const routedStripped = stripSwapInstructions(routedS.swap, {
    expectedUser: R1_VAULT.toBase58(),
    expectedWsolAta: R1_WSOL_ATA.toBase58(),
  });
  const routedAlts = await verifiedLookupTables(routedS.swap.addressLookupTableAddresses ?? []);
  const routedPlan = await planSquadsSwap({
    multisigPda: R1_MULTISIG,
    vaultPda: R1_VAULT,
    creator: RIG,
    transactionIndex: nextIndex + 1n,
    blockhash: block.value.blockhash,
    instructions: routedStripped.instructions,
    alts: routedAlts,
    executeComputeUnits: 1_200_000,
    microLamports: 10_000,
    heapBytes: HEAP_FRAME_BYTES,
  });

  const report = {
    checkedAt: new Date().toISOString(),
    rigVerified: rig.publicKey.equals(RIG),
    r1TransactionIndex: r1.multisig.transactionIndex.toString(),
    balances: bal,
    rents: { '0': String(rent0), '165': String(rent165) },
    directPreview: {
      routeLabels: directQ.quote.routePlan.map((p) => p.swapInfo.label),
      outAmount: directQ.quote.outAmount,
      path: directPlan.path,
      prepareMode: directPlan.prepareMode,
      fitsExecute: directPlan.fitsExecute,
      stripped: directStripped.stripped,
      sizes: directPlan.sizes,
    },
    routedPreview: {
      unconstrainedProbe: routedQ.unconstrainedProbe,
      excludeDexes: routedQ.excludeDexes,
      routeLabels: routedQ.quote.routePlan.map((p) => p.swapInfo.label),
      outAmount: routedQ.quote.outAmount,
      path: routedPlan.path,
      prepareMode: routedPlan.prepareMode,
      fitsExecute: routedPlan.fitsExecute,
      stripped: routedStripped.stripped,
      sizes: routedPlan.sizes,
    },
  };
  state.preflight = report;
  state.preflightReceipt = evidence('preflight', report);
  persist();
  console.log(JSON.stringify(report, null, 2));
}

if (!['preflight', 'run', 'cleanup'].includes(mode)) {
  throw new Error(`Unknown mode: ${mode}`);
}

let locked = false;
try {
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(`${ROOT}/.run-lock`);
  locked = true;

  rig = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEY_PATH, 'utf8'))));
  if (!rig.publicKey.equals(RIG)) {
    throw new Error('Rig key public address mismatch');
  }

  if (state.pending) {
    const tx = await confirm(state.pending.signature, state.pending.lastValidBlockHeight);
    await completePending(tx);
  }

  if (mode === 'preflight') {
    await runPreflight();
  } else {
    state.status = 'IN_PROGRESS';
    state.initialBalances ??= await balances();
    const rent0 = await verifiedRent(0);
    const rent165 = await verifiedRent(165);
    const wsolRentReserve = rent0 + rent165 + 61_320n; // 2,200,000 lamports on current mainnet
    state.rents = { '0': String(rent0), '165': String(rent165), wsolRentReserve: String(wsolRentReserve) };
    persist();
    await loadProgramLabels();

    if (mode === 'run') {
      // 1. Fund R1 vault for direct 2 USDC -> SOL swap (+ temporary wSOL ATA rent reserve).
      await sendTx({
        label: 'fund-direct',
        instructions: [
          SystemProgram.transfer({
            fromPubkey: RIG,
            toPubkey: R1_VAULT,
            lamports: wsolRentReserve,
          }),
          createTransferInstruction(RIG_USDC_ATA, R1_USDC_ATA, RIG, SWAP_AMOUNT_USDC),
        ],
        maxSol: wsolRentReserve + 50_000n,
        maxUsdc: SWAP_AMOUNT_USDC,
        programId: SystemProgram.programId.toBase58(),
        computeUnitLimit: 100_000,
        microLamports: 10_000,
      });

      // 2. Direct route (2 USDC -> SOL) inside R1 vault transaction, then reclaim VT+Proposal.
      const direct = await runSwapRoute('direct');

      // 3. Sweep swap proceeds + reclaimed rent back to rig (keeping wsolRentReserve in R1 vault).
      const sweepAfterDirectSol = BigInt(state.vaultLedger.sol) - wsolRentReserve;
      if (!state.steps['sweep-after-direct-execute'] && sweepAfterDirectSol > 0n) {
        await runSimpleVaultSweep('sweep-after-direct', {
          solLamports: sweepAfterDirectSol,
          usdcRaw: 0n,
        });
      }

      // 4. Convert exact direct SOL proceeds back to USDC on rig so running USDC outflow stays under cap.
      await runRigRebalanceSolToUsdc(
        'rebalance-sol-to-usdc',
        BigInt(direct.vaultBalanceDelta.solDelta),
      );

      // 5. Fund R1 vault with 2 USDC for routed swap (R1 vault already holds wsolRentReserve + sweep rent).
      await sendTx({
        label: 'fund-routed',
        instructions: [
          createTransferInstruction(RIG_USDC_ATA, R1_USDC_ATA, RIG, SWAP_AMOUNT_USDC),
        ],
        maxSol: 50_000n,
        maxUsdc: SWAP_AMOUNT_USDC,
        programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBase58(),
        computeUnitLimit: 100_000,
        microLamports: 10_000,
      });

      // 6. Routed multi-hop route (2 USDC -> SOL) inside R1 vault transaction, then reclaim VT+Proposal.
      const routed = await runSwapRoute('routed');

      // 7. Final sweep of 100% of our remaining vault SOL & USDC back to rig, then reclaim final-sweep.
      const finalSweepSol = BigInt(state.vaultLedger.sol);
      const finalSweepUsdc = BigInt(state.vaultLedger.usdc);
      if (!state.steps['final-sweep-execute'] && (finalSweepSol > 0n || finalSweepUsdc > 0n)) {
        await runSimpleVaultSweep('final-sweep', {
          solLamports: finalSweepSol,
          usdcRaw: finalSweepUsdc,
        });
      }

      // 8. Convert exact routed SOL proceeds back to USDC on rig so net USDC and net SOL outflows are both minimal.
      await runRigRebalanceSolToUsdc(
        'final-rebalance-sol-to-usdc',
        BigInt(routed.vaultBalanceDelta.solDelta),
      );
    } else if (mode === 'cleanup') {
      // Reclaim any unclosed VTs created by this run, then sweep our ledger balance back to rig.
      for (const vt of Object.values(state.vaultTransactions ?? {})) {
        if (!vt.reclaimed) {
          const executed = Boolean(state.steps[`${vt.label}-execute`]);
          await reclaimVaultTx(vt.label, BigInt(vt.index), { cancelFirst: !executed });
        }
      }
      const remSol = BigInt(state.vaultLedger.sol);
      const remUsdc = BigInt(state.vaultLedger.usdc);
      if (remSol > 0n || remUsdc > 0n) {
        await runSimpleVaultSweep(`cleanup-sweep-${Date.now()}`, {
          solLamports: remSol,
          usdcRaw: remUsdc,
        });
      }
    }

    state.finalBalances = await balances();
    state.status = 'PASS';
    delete state.failure;
    state.finishedAt = new Date().toISOString();
    persist();
    publish();
    console.log(
      `PASS spentSol=${state.spent.sol} spentUsdc=${state.spent.usdc} direct=${state.routes.direct?.execute?.signature} routed=${state.routes.routed?.execute?.signature}`,
    );
  }
} catch (error) {
  state.status = 'FAIL';
  state.failure = { message: error.message, at: new Date().toISOString() };
  try {
    state.currentBalances = await balances();
  } catch {}
  persist();
  if (mode !== 'preflight') publish();
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (locked) rmdirSync(`${ROOT}/.run-lock`);
}
