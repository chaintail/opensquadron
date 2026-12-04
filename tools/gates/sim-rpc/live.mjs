import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';
import { SimulationCheckSchema } from '@opensquadron/contracts';
import { simulateExecute, simulateInnerAsVault } from '@opensquadron/decode';
import {
  ALT_DEST_ADDRESS,
  ALT_DEST_INDEX,
  ALT_SYSTEM_PROGRAM_INDEX,
  CONFIG_SET_RENT_COLLECTOR_BYTES,
  CU_LIMIT,
  CU_PRICE_MICRO_LAMPORTS,
  DEST_A,
  DEST_C,
  ENDPOINTS,
  FROZEN_ALT,
  PROPOSAL_SINGLE_MEMBER_BYTES,
  R1_MULTISIG,
  R1_VAULT,
  RIG,
  SOL_CAP,
  SQUADS_PROGRAM_ID,
  TIMELOCK_SECONDS,
  TRANSFER_LAMPORTS,
  USDC_CAP,
  USDC_MINT,
  annotateSignature,
  assertSame,
  ata,
  buildAtomicRestoreRentCollectorIxs,
  buildCaseA,
  buildCaseB,
  buildVerifiedExecuteTransaction,
  checkCap,
  formatDiffCheck,
  hash,
  nativeInteger,
  parseTimeLockNotReleased,
  priorityFeeLamports,
  systemTransferInstruction,
  transactionKeys,
} from './core.mjs';
import {
  createDecodeRpcForEndpoint,
  finalizedTransaction,
  getChainBlockTime,
  pause,
  rpc,
  rpcRaw,
  save,
  verified,
} from './rpc.mjs';

const ROOT = 'tools/gates/sim-rpc';
const STATE = `${ROOT}/state.json`;
const PROOF = 'proof/gates/sim.json';
const KEY_PATH = '/home/claude/.secrets/opensquadron/project-wallet.json';
const mode = process.argv[2] ?? 'preflight';

let state = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, 'utf8'))
  : {
      format: 'opensquadron-sim-v1',
      task: 'G-SIM',
      network: 'mainnet-beta',
      status: 'INCOMPLETE',
      endpoints: ENDPOINTS,
      keyedPlanRpcStatus: {
        tested: false,
        reason: 'No provider RPC API key is configured in this environment; run tools/gates/sim-rpc/keyed-check.mjs with PLAN_RPC_URL or HELIUS_RPC_URL once available.',
      },
      rig: RIG.toBase58(),
      r1: {
        multisig: R1_MULTISIG.toBase58(),
        vault: R1_VAULT.toBase58(),
        usdcTokenAccount: ata(R1_VAULT).toBase58(),
      },
      caps: {
        sol: SOL_CAP.toString(),
        usdc: USDC_CAP.toString(),
        maxPriorityFeeLamports: '20000',
        configuredPriorityFeeLamports: priorityFeeLamports().toString(),
      },
      spent: { sol: '0', usdc: '0' },
      plan: {},
      steps: {},
      transactions: [],
      cases: { a: null, b: null, c: null },
      startedAt: new Date().toISOString(),
    };

let rigKeypair = null;

function persist() {
  save(STATE, state);
}

function slug(endpoint) {
  return new URL(endpoint).hostname.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
}

function evidence(name, value) {
  const path = `${ROOT}/receipts/${name}.json`;
  const sha256 = save(path, value);
  return { path, sha256 };
}

function decodeUsdc(account) {
  if (!account) return '0';
  return Buffer.from(account.data, 'base64').readBigUInt64LE(64).toString();
}

async function readBalances(commitment = 'finalized') {
  const read = await verified([RIG, ata(RIG), R1_VAULT, ata(R1_VAULT)], commitment);
  return {
    rigLamports: read.accounts[0]?.lamports ?? '0',
    rigUsdcRaw: decodeUsdc(read.accounts[1]),
    vaultLamports: read.accounts[2]?.lamports ?? '0',
    vaultUsdcRaw: decodeUsdc(read.accounts[3]),
    slots: read.slots,
  };
}

async function readR1Multisig(commitment = 'finalized') {
  const read = await verified([R1_MULTISIG], commitment);
  const raw = read.accounts[0];
  if (!raw || raw.owner !== SQUADS_PROGRAM_ID.toBase58()) {
    throw new Error('R1 multisig account missing or wrong owner');
  }
  const bytes = Buffer.from(raw.data, 'base64');
  const ms = squads.accounts.Multisig.deserialize(bytes)[0];
  return {
    raw,
    slots: read.slots,
    dataSha256: hash(bytes),
    threshold: ms.threshold,
    timeLock: ms.timeLock,
    transactionIndex: BigInt(ms.transactionIndex.toString()),
    staleTransactionIndex: BigInt(ms.staleTransactionIndex.toString()),
    rentCollector: ms.rentCollector ? ms.rentCollector.toBase58() : null,
    configAuthority: ms.configAuthority.toBase58(),
    members: ms.members.map(m => [m.key.toBase58(), m.permissions.mask]),
  };
}

async function loadFrozenAlt() {
  const read = await verified([FROZEN_ALT, ALT_DEST_ADDRESS], 'finalized');
  const altRaw = read.accounts[0];
  if (!altRaw) throw new Error('Frozen ALT account missing');
  const altState = AddressLookupTableAccount.deserialize(Buffer.from(altRaw.data, 'base64'));
  if (altState.authority !== undefined) {
    throw new Error(`Expected frozen ALT (authority null), got ${altState.authority.toBase58()}`);
  }
  if (altState.deactivationSlot !== 18446744073709551615n) {
    throw new Error(`Expected active ALT, got deactivationSlot=${altState.deactivationSlot}`);
  }
  if (!altState.addresses[ALT_SYSTEM_PROGRAM_INDEX]?.equals(SystemProgram.programId)) {
    throw new Error('Frozen ALT index 5 is not SystemProgram');
  }
  if (!altState.addresses[ALT_DEST_INDEX]?.equals(ALT_DEST_ADDRESS)) {
    throw new Error('Frozen ALT index 64 does not match expected destination');
  }
  if (read.accounts[1]?.executable) {
    throw new Error('ALT destination account must not be executable');
  }
  return {
    alt: new AddressLookupTableAccount({ key: FROZEN_ALT, state: altState }),
    meta: {
      address: FROZEN_ALT.toBase58(),
      authority: null,
      deactivationSlot: altState.deactivationSlot.toString(),
      addressCount: altState.addresses.length,
      systemProgramIndex: ALT_SYSTEM_PROGRAM_INDEX,
      destinationIndex: ALT_DEST_INDEX,
      destinationAddress: ALT_DEST_ADDRESS.toBase58(),
      dataSha256: hash(Buffer.from(altRaw.data, 'base64')),
      slots: read.slots,
    },
  };
}

async function runPreflight() {
  const r1 = await readR1Multisig('finalized');
  const balances = await readBalances('finalized');
  const { alt, meta: altMeta } = await loadFrozenAlt();
  const rents = {};
  for (const size of [0, CONFIG_SET_RENT_COLLECTOR_BYTES, PROPOSAL_SINGLE_MEMBER_BYTES]) {
    const vals = await Promise.all(
      ENDPOINTS.map(e => rpc(e, 'getMinimumBalanceForRentExemption', [size, { commitment: 'finalized' }])),
    );
    assertSame(vals[0], vals[1], `rent(${size})`);
    rents[size] = nativeInteger(vals[0]).toString();
  }
  const exactRestoreConfigRent = (
    BigInt(rents[CONFIG_SET_RENT_COLLECTOR_BYTES]) + BigInt(rents[PROPOSAL_SINGLE_MEMBER_BYTES])
  ).toString();
  const minVaultNeeded = BigInt(rents[0]) + TRANSFER_LAMPORTS;
  if (BigInt(balances.vaultLamports) < minVaultNeeded) {
    throw new Error(
      `R1 vault lamports ${balances.vaultLamports} below required simulation floor ${minVaultNeeded}`,
    );
  }
  const output = {
    instrument: 'Two independent finalized public RPCs, exact account bytes',
    endpoints: ENDPOINTS,
    r1: {
      multisig: R1_MULTISIG.toBase58(),
      vault: R1_VAULT.toBase58(),
      threshold: r1.threshold,
      timeLock: r1.timeLock,
      transactionIndex: r1.transactionIndex.toString(),
      staleTransactionIndex: r1.staleTransactionIndex.toString(),
      rentCollector: r1.rentCollector,
      configAuthority: r1.configAuthority,
      members: r1.members,
      dataSha256: r1.dataSha256,
      slots: r1.slots,
    },
    balances,
    frozenAlt: altMeta,
    rents,
    exactRestoreConfigRent,
    canAtomicRestoreRentCollector:
      BigInt(balances.vaultLamports) >= BigInt(rents[0]) + BigInt(exactRestoreConfigRent),
  };
  const receipt = evidence('preflight', output);
  state.preflight = { ...output, receipt };
  state.initialBalances ??= balances;
  persist();
  return { r1, balances, alt, altMeta, rents, exactRestoreConfigRent, output };
}

async function simulateTransferOnEndpoint(endpoint, secondaryEndpoint, label, txB64, recipient, storedMessage, action, lookupTables = []) {
  const epSlug = slug(endpoint);
  const addrs = [R1_VAULT.toBase58(), recipient];
  const pre = await rpc(endpoint, 'getMultipleAccounts', [
    addrs,
    { encoding: 'base64', commitment: 'confirmed' },
  ]);
  const sim = await rpc(endpoint, 'simulateTransaction', [
    txB64,
    {
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'confirmed',
      accounts: { encoding: 'base64', addresses: addrs },
    },
  ]);
  const post = await rpc(endpoint, 'getMultipleAccounts', [
    addrs,
    { encoding: 'base64', commitment: 'confirmed' },
  ]);
  const receipt = evidence(`sim-${label}-${epSlug}`, { pre, sim, post });
  const preVault = pre.value[0] ? String(nativeInteger(pre.value[0].lamports)) : '0';
  const preDest = pre.value[1] ? String(nativeInteger(pre.value[1].lamports)) : '0';
  const postSimVault = sim.value.accounts?.[0]
    ? String(nativeInteger(sim.value.accounts[0].lamports))
    : '0';
  const postSimDest = sim.value.accounts?.[1]
    ? String(nativeInteger(sim.value.accounts[1].lamports))
    : '0';
  const postCheckVault = post.value[0] ? String(nativeInteger(post.value[0].lamports)) : '0';
  const postCheckDest = post.value[1] ? String(nativeInteger(post.value[1].lamports)) : '0';
  const diff = formatDiffCheck({
    beforeVault: preVault,
    afterVault: postSimVault,
    beforeDest: preDest,
    afterDest: postSimDest,
    amount: TRANSFER_LAMPORTS,
  });

  // Also exercise @opensquadron/decode's simulateInnerAsVault end-to-end against this endpoint.
  const decodeRpc = createDecodeRpcForEndpoint(endpoint, secondaryEndpoint);
  const readAddrs = [...lookupTables.map(t => t.key.toBase58()), R1_VAULT.toBase58(), recipient];
  let decodeCheck = null;
  let decodeAttempts = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    decodeAttempts = attempt;
    const { read } = await decodeRpc.readVerified(readAddrs, { commitment: 'confirmed' });
    decodeCheck = await simulateInnerAsVault(decodeRpc, {
      vault: R1_VAULT.toBase58(),
      feePayer: RIG.toBase58(),
      message: storedMessage,
      lookupTables,
      actions: [action],
      read,
    });
    SimulationCheckSchema.parse(decodeCheck);
    if (decodeCheck.verdict === 'confirmed') break;
    await pause(600);
  }

  return {
    endpoint,
    err: sim.value.err,
    unitsConsumed: sim.value.unitsConsumed ?? null,
    logs: sim.value.logs ?? [],
    baselineSlot: pre.context.slot,
    simSlot: sim.context.slot,
    postBaselineSlot: post.context.slot,
    simSlotNotBehindBaseline: sim.context.slot >= pre.context.slot,
    baselineStable: preVault === postCheckVault && preDest === postCheckDest,
    diff,
    decodeCheck: {
      scope: decodeCheck.scope,
      verdict: decodeCheck.verdict,
      reason: decodeCheck.reason ?? null,
      error: decodeCheck.error ?? null,
      unitsConsumed: decodeCheck.unitsConsumed ?? null,
      diffs: decodeCheck.diffs,
      attempts: decodeAttempts,
    },
    receipt,
  };
}

async function runCaseA() {
  const built = buildCaseA();
  const perEndpoint = {};
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const ep = ENDPOINTS[i];
    const other = ENDPOINTS[1 - i];
    perEndpoint[ep] = await simulateTransferOnEndpoint(
      ep,
      other,
      'a',
      built.envelopeB64,
      built.recipient,
      built.storedMessage,
      built.action,
      [],
    );
  }
  const pass = ENDPOINTS.every(ep => {
    const r = perEndpoint[ep];
    return r.err === null && r.diff.exactMatch && r.baselineStable;
  });
  state.cases.a = {
    description: 'Inner SOL transfer simulated as the R1 vault PDA at top level with sigVerify:false and replaceRecentBlockhash:true',
    vault: R1_VAULT.toBase58(),
    feePayer: RIG.toBase58(),
    recipient: built.recipient,
    amountLamports: built.amountLamports,
    envelopeBytes: built.envelopeBytes,
    requiredSigners: built.requiredSigners,
    pass,
    endpoints: perEndpoint,
  };
  persist();
  if (!pass) throw new Error('Case (a) failed on at least one public endpoint');
  return state.cases.a;
}

async function runCaseB(alt) {
  const built = buildCaseB({ lookupTable: alt });
  const perEndpoint = {};
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const ep = ENDPOINTS[i];
    const other = ENDPOINTS[1 - i];
    const epSlug = slug(ep);
    // Control: raw unhoisted v0 message with programIdIndex pointing into the ALT.
    const rawResp = await rpcRaw(ep, 'simulateTransaction', [
      built.rawUnhoistedB64,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'confirmed',
      },
    ]);
    const rawReceipt = evidence(`sim-b-raw-unhoisted-${epSlug}`, rawResp);
    const controlRejected = Boolean(rawResp.error || rawResp.result?.value?.err);

    // Hoisted envelope via @opensquadron/decode buildSimulationEnvelope.
    const hoisted = await simulateTransferOnEndpoint(
      ep,
      other,
      'b-hoisted',
      built.hoistedB64,
      built.recipient,
      built.storedMessage,
      built.action,
      [alt],
    );
    perEndpoint[ep] = {
      ...hoisted,
      controlUnhoisted: {
        rejected: controlRejected,
        rpcError: rawResp.error ?? null,
        simErr: rawResp.result?.value?.err ?? null,
        receipt: rawReceipt,
      },
    };
  }
  const pass = ENDPOINTS.every(ep => {
    const r = perEndpoint[ep];
    return r.err === null && r.diff.exactMatch && r.baselineStable && r.controlUnhoisted.rejected;
  });
  state.cases.b = {
    description: 'Message whose invoked program ID sits in a frozen mainnet ALT, simulated through the hoisting envelope (plus raw unhoisted control)',
    vault: R1_VAULT.toBase58(),
    feePayer: RIG.toBase58(),
    lookupTable: built.lookupTableKey,
    programIdInAlt: SystemProgram.programId.toBase58(),
    programIndexInAlt: built.programIndexInAlt,
    destIndexInAlt: built.destIndexInAlt,
    recipient: built.recipient,
    amountLamports: built.amountLamports,
    hoistedStaticProgramIndex: built.hoistedStaticProgramIndex,
    hoistedLookupTableCount: built.hoistedLookupTableCount,
    hoistedBytes: built.hoistedBytes,
    rawUnhoistedBytes: built.rawUnhoistedBytes,
    pass,
    endpoints: perEndpoint,
  };
  persist();
  if (!pass) throw new Error('Case (b) failed on at least one public endpoint');
  return state.cases.b;
}

async function confirmFinalized(signature) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const responses = await Promise.all(
      ENDPOINTS.map(e => rpc(e, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }])),
    );
    for (const r of responses) {
      if (r.value[0]?.err) {
        throw new Error(`Finalization failed ${signature}: ${JSON.stringify(r.value[0].err)}`);
      }
    }
    if (responses.every(r => r.value[0]?.confirmationStatus === 'finalized')) {
      const tx = await finalizedTransaction(signature);
      if (tx) return tx;
    }
    await pause(2_500);
  }
  throw new Error(`Unresolved pending signature ${signature}`);
}

async function completePending(tx) {
  const pending = state.pending;
  const keys = transactionKeys(tx);
  const rigIdx = keys.indexOf(RIG.toBase58());
  const vaultIdx = keys.indexOf(R1_VAULT.toBase58());
  if (rigIdx < 0 || tx.meta.err) {
    throw new Error(`Pending transaction ${pending.signature} failed or missing rig`);
  }
  const rigDebit = nativeInteger(tx.meta.preBalances[rigIdx]) - nativeInteger(tx.meta.postBalances[rigIdx]);
  const vaultDelta =
    vaultIdx >= 0
      ? nativeInteger(tx.meta.postBalances[vaultIdx]) - nativeInteger(tx.meta.preBalances[vaultIdx])
      : 0n;
  const usdcAmount = rows =>
    (rows ?? [])
      .filter(r => r.owner === RIG.toBase58() && r.mint === USDC_MINT.toBase58())
      .reduce((acc, r) => acc + BigInt(r.uiTokenAmount.amount), 0n);
  const usdcDebit = usdcAmount(tx.meta.preTokenBalances) - usdcAmount(tx.meta.postTokenBalances);
  const spent = {
    sol: (BigInt(state.spent.sol) + rigDebit).toString(),
    usdc: (BigInt(state.spent.usdc) + usdcDebit).toString(),
  };
  const after = await readBalances('finalized');
  const record = {
    ...annotateSignature(pending.signature, pending.programId, RIG.toBase58(), null),
    step: pending.label,
    slot: tx.slot,
    blockTime: tx.blockTime,
    feeLamports: String(nativeInteger(tx.meta.fee)),
    priorityFeeLamports: priorityFeeLamports().toString(),
    unitsConsumed: tx.meta.computeUnitsConsumed ?? null,
    accountCount: keys.length,
    transactionBytes: pending.bytes,
    rigBefore: pending.before,
    rigAfter: after,
    attributedRigDebit: { lamports: rigDebit.toString(), usdcRaw: usdcDebit.toString() },
    attributedVaultDeltaLamports: vaultDelta.toString(),
    capBefore: pending.capBefore,
    simulation: pending.simulation,
    transaction: evidence(`tx-${pending.label}`, tx),
  };
  state.spent = spent;
  state.transactions.push(record);
  state.steps[pending.label] = record;
  delete state.pending;
  persist();
  appendFileSync(
    `${ROOT}/confirmed.jsonl`,
    `${JSON.stringify({
      step: record.step,
      ...annotateSignature(record.signature, record.programId),
      slot: record.slot,
      attributedRigDebit: record.attributedRigDebit,
      at: new Date().toISOString(),
    })}\n`,
  );
  return record;
}

async function sendTx(label, instructions, maxSol, { requireZeroVaultDelta = false, programId = SQUADS_PROGRAM_ID.toBase58() } = {}) {
  if (state.steps[label]) return state.steps[label];
  if (state.pending) throw new Error(`Unresolved pending transaction: ${state.pending.label}`);
  checkCap(state.spent, { sol: maxSol, usdc: 0n });

  const before = await readBalances('finalized');
  const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  const message = new TransactionMessage({
    payerKey: RIG,
    recentBlockhash: block.value.blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE_MICRO_LAMPORTS }),
      ...instructions,
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([rigKeypair]);
  const bytes = tx.serialize();
  if (bytes.length > 1232) throw new Error(`Transaction ${label} exceeds 1232 B: ${bytes.length}`);

  const fee = await rpc(ENDPOINTS[0], 'getFeeForMessage', [
    Buffer.from(message.serialize()).toString('base64'),
    { commitment: 'finalized' },
  ]);
  if (fee.value === null || nativeInteger(fee.value) > maxSol) {
    throw new Error(`Fee ${fee.value} exceeds declared bound ${maxSol} for ${label}`);
  }

  const signature = bs58.encode(tx.signatures[0]);
  state.pending = {
    label,
    signature,
    programId,
    before,
    bytes: bytes.length,
    lastValidBlockHeight: block.value.lastValidBlockHeight,
    capBefore: { spent: state.spent, next: { sol: maxSol.toString(), usdc: '0' } },
    simulation: null,
  };
  persist();

  const simPre = await rpc(ENDPOINTS[0], 'getMultipleAccounts', [
    [RIG.toBase58(), R1_VAULT.toBase58()],
    { encoding: 'base64', commitment: 'finalized' },
  ]);
  const simPreRig = simPre.value[0] ? nativeInteger(simPre.value[0].lamports) : 0n;
  const simPreVault = simPre.value[1] ? nativeInteger(simPre.value[1].lamports) : 0n;
  const sim = await rpc(ENDPOINTS[0], 'simulateTransaction', [
    Buffer.from(bytes).toString('base64'),
    {
      encoding: 'base64',
      commitment: 'finalized',
      sigVerify: true,
      accounts: { encoding: 'base64', addresses: [RIG.toBase58(), R1_VAULT.toBase58()] },
    },
  ]);
  state.pending.simulation = evidence(`simulation-${label}`, sim);
  if (sim.value.err) {
    state.lastFailure = { step: label, error: sim.value.err, simulation: state.pending.simulation };
    delete state.pending;
    persist();
    throw new Error(`SIMULATION_REFUSAL ${label}: ${JSON.stringify(sim.value.err)}`);
  }
  const simRig = sim.value.accounts?.[0];
  const simVault = sim.value.accounts?.[1];
  const simPostPreCheck = await rpc(ENDPOINTS[0], 'getMultipleAccounts', [
    [RIG.toBase58(), R1_VAULT.toBase58()],
    { encoding: 'base64', commitment: 'finalized' },
  ]);
  const simBaselineRig = simPostPreCheck.value[0] ? nativeInteger(simPostPreCheck.value[0].lamports) : simPreRig;
  const simBaselineVault = simPostPreCheck.value[1] ? nativeInteger(simPostPreCheck.value[1].lamports) : simPreVault;
  const rigRef = simBaselineRig < simPreRig ? simBaselineRig : simPreRig;
  if (!simRig || rigRef - nativeInteger(simRig.lamports) > maxSol) {
    delete state.pending;
    persist();
    throw new Error(`Simulated rig debit exceeds declared bound ${maxSol} for ${label}`);
  }
  if (requireZeroVaultDelta) {
    const simVaultLamports = simVault ? nativeInteger(simVault.lamports) : 0n;
    if (simVaultLamports !== simBaselineVault) {
      delete state.pending;
      persist();
      throw new Error(
        `Atomic restore simulation vault delta nonzero: before=${simBaselineVault} after=${simVaultLamports}`,
      );
    }
  }
  persist();

  const sent = await rpc(ENDPOINTS[0], 'sendTransaction', [
    Buffer.from(bytes).toString('base64'),
    { encoding: 'base64', skipPreflight: false, preflightCommitment: 'finalized', maxRetries: 3 },
  ]);
  if (sent !== signature) throw new Error(`Send signature mismatch: ${sent} !== ${signature}`);
  return await completePending(await confirmFinalized(signature));
}

async function waitForChainTime(targetUnixSec) {
  while (true) {
    const times = await Promise.all(ENDPOINTS.map(e => getChainBlockTime(e, 'confirmed')));
    const minTime = Math.min(...times.map(t => t.blockTime));
    if (minTime >= targetUnixSec) return times;
    const waitMs = Math.min(10_000, Math.max(2_000, (targetUnixSec - minTime) * 1000));
    await pause(waitMs);
  }
}

async function simulateCaseCPhase(phase, execBuilt, proposalMeta) {
  const perEndpoint = {};
  const actionC = {
    kind: 'transfer',
    asset: { mint: 'SOL', symbol: 'SOL', decimals: 9 },
    from: R1_VAULT.toBase58(),
    to: DEST_C.toBase58(),
    amount: '0.001',
  };
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const ep = ENDPOINTS[i];
    const other = ENDPOINTS[1 - i];
    const epSlug = slug(ep);
    const chainTime = await getChainBlockTime(ep, 'confirmed');
    const addrs = [R1_VAULT.toBase58(), DEST_C.toBase58()];
    const pre = await rpc(ep, 'getMultipleAccounts', [
      addrs,
      { encoding: 'base64', commitment: 'confirmed' },
    ]);
    const sim = await rpc(ep, 'simulateTransaction', [
      execBuilt.txB64,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'confirmed',
        accounts: { encoding: 'base64', addresses: addrs },
      },
    ]);
    const post = await rpc(ep, 'getMultipleAccounts', [
      addrs,
      { encoding: 'base64', commitment: 'confirmed' },
    ]);
    const receipt = evidence(`sim-c-${phase}-${epSlug}`, { chainTime, pre, sim, post });
    const preVault = pre.value[0] ? String(nativeInteger(pre.value[0].lamports)) : '0';
    const preDest = pre.value[1] ? String(nativeInteger(pre.value[1].lamports)) : '0';
    const postSimVault = sim.value.accounts?.[0]
      ? String(nativeInteger(sim.value.accounts[0].lamports))
      : '0';
    const postSimDest = sim.value.accounts?.[1]
      ? String(nativeInteger(sim.value.accounts[1].lamports))
      : '0';
    const postCheckVault = post.value[0] ? String(nativeInteger(post.value[0].lamports)) : '0';
    const postCheckDest = post.value[1] ? String(nativeInteger(post.value[1].lamports)) : '0';

    // Also run @opensquadron/decode's simulateExecute against this endpoint.
    const decodeRpc = createDecodeRpcForEndpoint(ep, other);
    let decodeCheck = null;
    let decodeAttempts = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      decodeAttempts = attempt;
      const { read } = await decodeRpc.readVerified(
        [R1_MULTISIG.toBase58(), execBuilt.txPda, execBuilt.proposalPda],
        { commitment: 'confirmed' },
      );
      decodeCheck = await simulateExecute(decodeRpc, {
        transaction: execBuilt.preparedTx,
        lookupTables: execBuilt.lookupTableAccounts,
        actions: [actionC],
        read,
      });
      SimulationCheckSchema.parse(decodeCheck);
      const expectedOk =
        phase === 'before'
          ? decodeCheck.verdict === 'unconfirmed' && decodeCheck.reason === 'locked'
          : decodeCheck.verdict === 'confirmed';
      if (expectedOk) break;
      await pause(600);
    }

    if (phase === 'before') {
      const timeLockCheck = parseTimeLockNotReleased(sim.value);
      perEndpoint[ep] = {
        endpoint: ep,
        chainSlot: chainTime.slot,
        chainBlockTime: chainTime.blockTime,
        secondsRemaining: proposalMeta.unlockTimestamp - chainTime.blockTime,
        err: sim.value.err,
        unitsConsumed: sim.value.unitsConsumed ?? null,
        logs: sim.value.logs ?? [],
        simSlot: sim.context.slot,
        timeLockCheck,
        decodeCheck: {
          scope: decodeCheck.scope,
          verdict: decodeCheck.verdict,
          reason: decodeCheck.reason ?? null,
          error: decodeCheck.error ?? null,
          unitsConsumed: decodeCheck.unitsConsumed ?? null,
          diffs: decodeCheck.diffs,
          attempts: decodeAttempts,
        },
        receipt,
      };
    } else {
      const diff = formatDiffCheck({
        beforeVault: preVault,
        afterVault: postSimVault,
        beforeDest: preDest,
        afterDest: postSimDest,
        amount: TRANSFER_LAMPORTS,
      });
      perEndpoint[ep] = {
        endpoint: ep,
        chainSlot: chainTime.slot,
        chainBlockTime: chainTime.blockTime,
        secondsSinceUnlock: chainTime.blockTime - proposalMeta.unlockTimestamp,
        err: sim.value.err,
        unitsConsumed: sim.value.unitsConsumed ?? null,
        logs: sim.value.logs ?? [],
        baselineSlot: pre.context.slot,
        simSlot: sim.context.slot,
        postBaselineSlot: post.context.slot,
        simSlotNotBehindBaseline: sim.context.slot >= pre.context.slot,
        baselineStable: preVault === postCheckVault && preDest === postCheckDest,
        diff,
        decodeCheck: {
          scope: decodeCheck.scope,
          verdict: decodeCheck.verdict,
          reason: decodeCheck.reason ?? null,
          error: decodeCheck.error ?? null,
          unitsConsumed: decodeCheck.unitsConsumed ?? null,
          diffs: decodeCheck.diffs,
          attempts: decodeAttempts,
        },
        receipt,
      };
    }
  }
  return perEndpoint;
}

async function runCaseCAndCleanup(preflightInfo, cleanupOnly = false) {
  let r1 = await readR1Multisig('finalized');
  if (!cleanupOnly) {
    // Step 1: enable timeLock = TIMELOCK_SECONDS and temporarily set rentCollector = rig
    // so closed accounts return rent directly to rig.
    if (!state.steps['enable-timelock']) {
      if (r1.threshold !== 1 || r1.timeLock !== 0 || r1.rentCollector !== R1_VAULT.toBase58()) {
        throw new Error(
          `Unexpected R1 state before enable-timelock: threshold=${r1.threshold} timeLock=${r1.timeLock} rentCollector=${r1.rentCollector}`,
        );
      }
      state.plan.enableTimeLockIndex ??= (r1.transactionIndex + 1n).toString();
      persist();
      const idx = BigInt(state.plan.enableTimeLockIndex);
      await sendTx(
        'enable-timelock',
        [
          squads.instructions.configTransactionCreate({
            multisigPda: R1_MULTISIG,
            transactionIndex: idx,
            creator: RIG,
            actions: [
              { __kind: 'SetRentCollector', newRentCollector: RIG },
              { __kind: 'SetTimeLock', newTimeLock: TIMELOCK_SECONDS },
            ],
          }),
          squads.instructions.proposalCreate({ multisigPda: R1_MULTISIG, transactionIndex: idx, creator: RIG }),
          squads.instructions.proposalApprove({ multisigPda: R1_MULTISIG, transactionIndex: idx, member: RIG }),
          squads.instructions.configTransactionExecute({ multisigPda: R1_MULTISIG, transactionIndex: idx, member: RIG }),
          squads.instructions.configTransactionAccountsClose({
            multisigPda: R1_MULTISIG,
            transactionIndex: idx,
            rentCollector: RIG,
          }),
        ],
        25_000n,
      );
      r1 = await readR1Multisig('finalized');
    }

    // Step 2: create + propose + approve VaultTransaction on R1 under timeLock = TIMELOCK_SECONDS.
    if (!state.steps['prepare-locked']) {
      if (r1.timeLock !== TIMELOCK_SECONDS || r1.rentCollector !== RIG.toBase58()) {
        throw new Error(`Unexpected R1 state before prepare-locked: timeLock=${r1.timeLock} rentCollector=${r1.rentCollector}`);
      }
      state.plan.lockedProposalIndex ??= (r1.transactionIndex + 1n).toString();
      persist();
      const idx = BigInt(state.plan.lockedProposalIndex);
      const innerMsg = new TransactionMessage({
        payerKey: R1_VAULT,
        recentBlockhash: PublicKey.default.toBase58(),
        instructions: [systemTransferInstruction(R1_VAULT, DEST_C, TRANSFER_LAMPORTS)],
      });
      await sendTx(
        'prepare-locked',
        [
          squads.instructions.vaultTransactionCreate({
            multisigPda: R1_MULTISIG,
            transactionIndex: idx,
            creator: RIG,
            vaultIndex: 0,
            ephemeralSigners: 0,
            transactionMessage: innerMsg,
          }),
          squads.instructions.proposalCreate({ multisigPda: R1_MULTISIG, transactionIndex: idx, creator: RIG }),
          squads.instructions.proposalApprove({ multisigPda: R1_MULTISIG, transactionIndex: idx, member: RIG }),
        ],
        4_500_000n,
      );
    }

    // Read verified [R1, txPda, propPda] and build the exact vault_transaction_execute bytes.
    const lockedIdx = BigInt(state.plan.lockedProposalIndex);
    const txPda = squads.getTransactionPda({ multisigPda: R1_MULTISIG, index: lockedIdx })[0];
    const propPda = squads.getProposalPda({ multisigPda: R1_MULTISIG, transactionIndex: lockedIdx })[0];

    if (!state.cases.c?.beforeTimeLock || !state.cases.c?.afterTimeLock) {
      const read = await verified([R1_MULTISIG, txPda, propPda], 'finalized');
      if (!read.accounts[0] || !read.accounts[1] || !read.accounts[2]) {
        throw new Error('Missing verified R1 multisig, transaction, or proposal account for case (c)');
      }
      const prop = squads.accounts.Proposal.deserialize(Buffer.from(read.accounts[2].data, 'base64'))[0];
      if (prop.status.__kind !== 'Approved') {
        throw new Error(`Expected Approved proposal for case (c), got ${prop.status.__kind}`);
      }
      const approvedTimestamp = Number(nativeInteger(BigInt(prop.status.timestamp.toString())));
      const proposalMeta = {
        multisig: R1_MULTISIG.toBase58(),
        vault: R1_VAULT.toBase58(),
        recipient: DEST_C.toBase58(),
        amountLamports: TRANSFER_LAMPORTS.toString(),
        transactionIndex: lockedIdx.toString(),
        transactionPda: txPda.toBase58(),
        proposalPda: propPda.toBase58(),
        status: prop.status.__kind,
        approvedTimestamp,
        timeLockSeconds: TIMELOCK_SECONDS,
        unlockTimestamp: approvedTimestamp + TIMELOCK_SECONDS,
        verifiedReadSlots: read.slots,
      };
      const verifiedAccounts = {
        [R1_MULTISIG.toBase58()]: read.accounts[0],
        [txPda.toBase58()]: read.accounts[1],
        [propPda.toBase58()]: read.accounts[2],
      };
      const execBuilt = await buildVerifiedExecuteTransaction({
        multisigPda: R1_MULTISIG,
        transactionIndex: lockedIdx,
        member: RIG,
        verifiedAccounts,
      });
      state.cases.c ??= {
        description: 'Real Squads vault_transaction_execute of an approved R1 proposal simulated before and after its time lock',
        proposal: proposalMeta,
        executeTransactionBytes: execBuilt.bytes,
        beforeTimeLock: null,
        afterTimeLock: null,
        pass: false,
      };
      persist();

      if (!state.cases.c.beforeTimeLock) {
        const beforeEndpoints = await simulateCaseCPhase('before', execBuilt, proposalMeta);
        state.cases.c.beforeTimeLock = beforeEndpoints;
        persist();
      }

      if (!state.cases.c.afterTimeLock) {
        await waitForChainTime(proposalMeta.unlockTimestamp + 3);
        const afterEndpoints = await simulateCaseCPhase('after', execBuilt, proposalMeta);
        state.cases.c.afterTimeLock = afterEndpoints;
        persist();
      }

      const beforeOk = ENDPOINTS.every(ep => {
        const r = state.cases.c.beforeTimeLock[ep];
        return r.timeLockCheck.matched && r.decodeCheck.verdict === 'unconfirmed' && r.decodeCheck.reason === 'locked';
      });
      const afterOk = ENDPOINTS.every(ep => {
        const r = state.cases.c.afterTimeLock[ep];
        return r.err === null && r.diff.exactMatch && r.baselineStable;
      });
      state.cases.c.pass = beforeOk && afterOk;
      persist();
    }
  }

  // Cleanup / Restore phase (always runs even if case (c) check failed, so R1 is left clean!).
  // Step 3: cancel + close the locked proposal if still open.
  if (state.plan.lockedProposalIndex && !state.steps['cancel-and-close-locked']) {
    const lockedIdx = BigInt(state.plan.lockedProposalIndex);
    const txPda = squads.getTransactionPda({ multisigPda: R1_MULTISIG, index: lockedIdx })[0];
    const propPda = squads.getProposalPda({ multisigPda: R1_MULTISIG, transactionIndex: lockedIdx })[0];
    const existing = await verified([txPda, propPda], 'finalized');
    if (existing.accounts[0] || existing.accounts[1]) {
      const r1Now = await readR1Multisig('finalized');
      const collector = new PublicKey(r1Now.rentCollector ?? RIG.toBase58());
      const ixs = [];
      if (existing.accounts[1]) {
        const p = squads.accounts.Proposal.deserialize(Buffer.from(existing.accounts[1].data, 'base64'))[0];
        if (p.status.__kind === 'Approved') {
          ixs.push(
            squads.instructions.proposalCancelV2({
              multisigPda: R1_MULTISIG,
              transactionIndex: lockedIdx,
              member: RIG,
            }),
          );
        }
      }
      ixs.push(
        squads.instructions.vaultTransactionAccountsClose({
          multisigPda: R1_MULTISIG,
          transactionIndex: lockedIdx,
          rentCollector: collector,
        }),
      );
      await sendTx('cancel-and-close-locked', ixs, 25_000n);
    }
  }

  // Step 4: restore R1 timeLock back to 0 (with rentCollector still = rig so rent returns directly to rig).
  r1 = await readR1Multisig('finalized');
  if (r1.timeLock !== 0) {
    if (!state.steps['restore-timelock-prepare']) {
      state.plan.restoreTimeLockIndex ??= (r1.transactionIndex + 1n).toString();
      persist();
      const idx = BigInt(state.plan.restoreTimeLockIndex);
      await sendTx(
        'restore-timelock-prepare',
        [
          squads.instructions.configTransactionCreate({
            multisigPda: R1_MULTISIG,
            transactionIndex: idx,
            creator: RIG,
            actions: [{ __kind: 'SetTimeLock', newTimeLock: 0 }],
          }),
          squads.instructions.proposalCreate({ multisigPda: R1_MULTISIG, transactionIndex: idx, creator: RIG }),
          squads.instructions.proposalApprove({ multisigPda: R1_MULTISIG, transactionIndex: idx, member: RIG }),
        ],
        4_000_000n,
      );
    }
    if (!state.steps['restore-timelock-execute']) {
      const idx = BigInt(state.plan.restoreTimeLockIndex);
      const propPda = squads.getProposalPda({ multisigPda: R1_MULTISIG, transactionIndex: idx })[0];
      const propRead = await verified([propPda], 'finalized');
      if (!propRead.accounts[0]) throw new Error('Missing restore-timelock proposal');
      const prop = squads.accounts.Proposal.deserialize(Buffer.from(propRead.accounts[0].data, 'base64'))[0];
      if (prop.status.__kind !== 'Approved') {
        throw new Error(`Expected Approved restore-timelock proposal, got ${prop.status.__kind}`);
      }
      const approvedTs = Number(nativeInteger(BigInt(prop.status.timestamp.toString())));
      await waitForChainTime(approvedTs + r1.timeLock + 3);
      const collector = new PublicKey(r1.rentCollector ?? RIG.toBase58());
      await sendTx(
        'restore-timelock-execute',
        [
          squads.instructions.configTransactionExecute({
            multisigPda: R1_MULTISIG,
            transactionIndex: idx,
            member: RIG,
          }),
          squads.instructions.configTransactionAccountsClose({
            multisigPda: R1_MULTISIG,
            transactionIndex: idx,
            rentCollector: collector,
          }),
        ],
        25_000n,
      );
    }
  }

  // Step 5: restore R1 rentCollector back to R1_VAULT atomically with 0 net vault delta.
  r1 = await readR1Multisig('finalized');
  if (r1.rentCollector !== R1_VAULT.toBase58()) {
    if (r1.timeLock !== 0) throw new Error(`Cannot atomically restore rentCollector while timeLock=${r1.timeLock}`);
    if (!state.steps['restore-rent-collector']) {
      const balancesNow = await readBalances('finalized');
      const exactRent = BigInt(preflightInfo.exactRestoreConfigRent);
      const rentFloor = BigInt(preflightInfo.rents[0]);
      if (BigInt(balancesNow.vaultLamports) >= rentFloor + exactRent) {
        state.plan.restoreVaultIndex ??= (r1.transactionIndex + 1n).toString();
        state.plan.restoreConfigIndex ??= (r1.transactionIndex + 2n).toString();
        persist();
        await sendTx(
          'restore-rent-collector',
          buildAtomicRestoreRentCollectorIxs({
            multisigPda: R1_MULTISIG,
            vault: R1_VAULT,
            rig: RIG,
            vaultTxIndex: BigInt(state.plan.restoreVaultIndex),
            configTxIndex: BigInt(state.plan.restoreConfigIndex),
            exactConfigRentLamports: exactRent,
          }),
          25_000n,
          { requireZeroVaultDelta: true },
        );
      } else {
        state.plan.restoreConfigIndex ??= (r1.transactionIndex + 1n).toString();
        persist();
        const idx = BigInt(state.plan.restoreConfigIndex);
        await sendTx(
          'restore-rent-collector',
          [
            squads.instructions.configTransactionCreate({
              multisigPda: R1_MULTISIG,
              transactionIndex: idx,
              creator: RIG,
              actions: [{ __kind: 'SetRentCollector', newRentCollector: R1_VAULT }],
            }),
            squads.instructions.proposalCreate({ multisigPda: R1_MULTISIG, transactionIndex: idx, creator: RIG }),
            squads.instructions.proposalApprove({ multisigPda: R1_MULTISIG, transactionIndex: idx, member: RIG }),
            squads.instructions.configTransactionExecute({ multisigPda: R1_MULTISIG, transactionIndex: idx, member: RIG }),
            squads.instructions.configTransactionAccountsClose({
              multisigPda: R1_MULTISIG,
              transactionIndex: idx,
              rentCollector: R1_VAULT,
            }),
          ],
          exactRent + 25_000n,
        );
      }
    }
  }
}

async function recordFinalState() {
  const r1Final = await readR1Multisig('finalized');
  const finalBalances = await readBalances('finalized');
  const createdIndices = [
    state.plan.enableTimeLockIndex,
    state.plan.lockedProposalIndex,
    state.plan.restoreTimeLockIndex,
    state.plan.restoreVaultIndex,
    state.plan.restoreConfigIndex,
  ].filter(Boolean);
  const pdaChecks = [];
  if (createdIndices.length) {
    const addrs = [];
    for (const idxStr of createdIndices) {
      const idx = BigInt(idxStr);
      addrs.push(squads.getTransactionPda({ multisigPda: R1_MULTISIG, index: idx })[0]);
      addrs.push(squads.getProposalPda({ multisigPda: R1_MULTISIG, transactionIndex: idx })[0]);
    }
    const read = await verified(addrs, 'finalized');
    for (let i = 0; i < createdIndices.length; i++) {
      pdaChecks.push({
        transactionIndex: createdIndices[i],
        transactionPda: addrs[i * 2].toBase58(),
        transactionClosed: read.accounts[i * 2] === null,
        proposalPda: addrs[i * 2 + 1].toBase58(),
        proposalClosed: read.accounts[i * 2 + 1] === null,
      });
    }
  }
  const remRead = await verified([R1_MULTISIG, R1_VAULT, ata(R1_VAULT), RIG, ata(RIG)], 'finalized');
  const roles = ['R1 multisig (restored)', 'R1 vault', 'R1 vault USDC ATA', 'rig key', 'rig USDC ATA'];
  const addrs = [R1_MULTISIG, R1_VAULT, ata(R1_VAULT), RIG, ata(RIG)];
  state.finalR1 = {
    threshold: r1Final.threshold,
    timeLock: r1Final.timeLock,
    transactionIndex: r1Final.transactionIndex.toString(),
    staleTransactionIndex: r1Final.staleTransactionIndex.toString(),
    rentCollector: r1Final.rentCollector,
    configAuthority: r1Final.configAuthority,
    members: r1Final.members,
    dataSha256: r1Final.dataSha256,
    slots: r1Final.slots,
  };
  state.finalBalances = finalBalances;
  state.closedAccounts = pdaChecks;
  state.remainingAccounts = remRead.accounts.map((a, i) => ({
    address: addrs[i].toBase58(),
    role: roles[i],
    lamports: a?.lamports ?? '0',
    dataBytes: a ? Buffer.from(a.data, 'base64').length : 0,
    owner: a?.owner ?? null,
    ...(i === 2 || i === 4 ? { usdcRaw: decodeUsdc(a) } : {}),
  }));
  state.finishedAt = new Date().toISOString();
  persist();
}

function publish() {
  const { pending, ...proof } = state;
  proof.stateReceipt = { path: STATE, sha256: hash(readFileSync(STATE)) };
  const allClosed = (state.closedAccounts ?? []).every(c => c.transactionClosed && c.proposalClosed);
  const r1Restored =
    state.finalR1?.threshold === 1 &&
    state.finalR1?.timeLock === 0 &&
    state.finalR1?.rentCollector === R1_VAULT.toBase58();
  const netVaultDelta = (state.transactions ?? []).reduce(
    (acc, t) => acc + BigInt(t.attributedVaultDeltaLamports ?? '0'),
    0n,
  );
  proof.netVaultDeltaLamports = netVaultDelta.toString();
  proof.acceptance = {
    caseAAllPublicEndpoints: Boolean(state.cases.a?.pass),
    caseBAllPublicEndpoints: Boolean(state.cases.b?.pass),
    caseCBeforeTimeLockAllPublicEndpoints: Boolean(
      state.cases.c?.beforeTimeLock &&
        ENDPOINTS.every(
          ep =>
            state.cases.c.beforeTimeLock[ep]?.timeLockCheck?.matched &&
            state.cases.c.beforeTimeLock[ep]?.decodeCheck?.reason === 'locked',
        ),
    ),
    caseCAfterTimeLockAllPublicEndpoints: Boolean(
      state.cases.c?.afterTimeLock &&
        ENDPOINTS.every(
          ep =>
            state.cases.c.afterTimeLock[ep]?.err === null &&
            state.cases.c.afterTimeLock[ep]?.diff?.exactMatch,
        ),
    ),
    r1Restored,
    allCreatedAccountsClosed: allClosed,
    zeroNetVaultDelta: netVaultDelta === 0n,
    withinSpendingCap: BigInt(state.spent.sol) <= SOL_CAP && BigInt(state.spent.usdc) <= USDC_CAP,
  };
  proof.openItems = {
    pendingTransaction: pending ? annotateSignature(pending.signature, pending.programId) : null,
    keyedPlanRpcPending: true,
    unclosedAccounts: (state.closedAccounts ?? []).filter(c => !c.transactionClosed || !c.proposalClosed),
  };
  save(PROOF, proof);
}

if (!['preflight', 'run', 'cleanup'].includes(mode)) {
  throw new Error(`Unknown mode: ${mode}`);
}

let locked = false;
try {
  mkdirSync(`${ROOT}/.run-lock`);
  locked = true;
  const pre = await runPreflight();
  if (mode === 'preflight') {
    await runCaseA();
    await runCaseB(pre.alt);
    state.lastPreflightAt = new Date().toISOString();
    persist();
    console.log('PREFLIGHT PASS: R1 verified, frozen ALT verified, (a) and (b) passed on both public RPCs');
  } else {
    rigKeypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEY_PATH, 'utf8'))));
    if (!rigKeypair.publicKey.equals(RIG)) {
      throw new Error('Authorized rig key public address mismatch');
    }
    if (state.transactions.length === 0 && !state.pending) {
      state.initialBalances = pre.balances;
    }
    state.status = 'IN_PROGRESS';
    persist();
    if (state.pending) {
      await completePending(await confirmFinalized(state.pending.signature));
    }
    if (mode === 'run') {
      await runCaseA();
      await runCaseB(pre.alt);
      await runCaseCAndCleanup(pre, false);
    } else {
      await runCaseCAndCleanup(pre, true);
    }
    await recordFinalState();
    const allPass =
      Boolean(state.cases.a?.pass) &&
      Boolean(state.cases.b?.pass) &&
      Boolean(state.cases.c?.pass) &&
      state.finalR1.timeLock === 0 &&
      state.finalR1.rentCollector === R1_VAULT.toBase58() &&
      state.closedAccounts.every(c => c.transactionClosed && c.proposalClosed);
    state.status = allPass ? 'PASS' : 'FAIL';
    if (allPass) delete state.failure;
    persist();
    publish();
    console.log(`${state.status}: spent=${state.spent.sol} lamports, ${state.spent.usdc} USDC raw, txs=${state.transactions.length}`);
    if (!allPass) process.exitCode = 1;
  }
} catch (error) {
  state.status = 'FAIL';
  state.failure = { message: error.message, at: new Date().toISOString() };
  persist();
  try {
    await recordFinalState();
  } catch {}
  if (mode !== 'preflight') publish();
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (locked) rmdirSync(`${ROOT}/.run-lock`);
}
