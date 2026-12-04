// G-X1a: will Phoenix onboard a Squads vault PDA?
// Builder onboarding API with traderAuthority = the R1 vault and txFeePayer = the rig key, HTTP submit.
//   node tools/gates/x1a/x1a.mjs probe   # build + simulate, nothing sent
//   node tools/gates/x1a/x1a.mjs run     # build + simulate + submit through Phoenix's API
// Run from the repository root on Node 24.
import { mkdirSync, rmdirSync, existsSync } from 'node:fs';
import { PublicKey, TransactionMessage, VersionedTransaction, TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import { ENDPOINTS, RIG, VAULT, ETERNAL, TRADER_PDA, rpc, verified, save, load, loadRig, hash, nativeInteger, confirmFinalized, rigDebit, maxDepth, transactionKeys, spentTotal, checkCap, makeSender } from './lib.mjs';

const ROOT = 'tools/gates/x1a', STATE = `${ROOT}/state.json`, PROOF = 'proof/gates/x1a.json';
const LEDGER = [STATE, 'tools/gates/x1b/state.json'];
const API = 'https://perp-api.phoenix.trade';
const MAX_POSITIONS = 32;
const GLOBAL_CONFIG = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ', LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS', SYSTEM = '11111111111111111111111111111111';
const sdk = await import(new URL('./sdk/node_modules/@ellipsis-labs/rise/dist/index.js', import.meta.url).href);
const mode = process.argv[2] ?? 'probe';

const state = load(STATE, { format: 'opensquadron-x1a-v1', gate: 'G-X1a', status: 'INCOMPLETE', rig: RIG.toBase58(), multisig: '3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi', vault: VAULT.toBase58(), traderPda: TRADER_PDA.toBase58(), spent: { lamports: '0', usdc: '0' }, steps: {}, transactions: [], http: [], startedAt: new Date().toISOString() });
const persist = () => save(STATE, state);
const sender = makeSender({ state, persist, statePath: STATE, rig: null, ledgerPaths: LEDGER, receiptsDir: `${ROOT}/receipts`, confirmedPath: `${ROOT}/confirmed.jsonl` });

async function http(name, path, body) {
  const started = new Date().toISOString();
  const response = await fetch(`${API}${path}`, { method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
  const text = await response.text();
  const headers = Object.fromEntries([...response.headers].filter(([k]) => ['date', 'content-type', 'x-amz-cf-pop', 'x-cache', 'cf-ray', 'server', 'x-request-id'].includes(k)));
  const receipt = sender.evidence(`http-${name}-${state.http.length}`, { request: { method: body ? 'POST' : 'GET', url: `${API}${path}`, body: body ?? null }, response: { status: response.status, headers, body: text }, at: started });
  const entry = { name, method: body ? 'POST' : 'GET', url: `${API}${path}`, request: body ?? null, status: response.status, body: text.length > 4000 ? `${text.slice(0, 4000)}...` : text, bodySha256: hash(text), at: started, receipt };
  state.http.push(entry); persist();
  return { status: response.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

function traderView(account) {
  if (!account) return { exists: false };
  const t = sdk.decodeTrader(Buffer.from(account.data, 'base64'));
  return { exists: true, owner: account.owner, lamports: account.lamports, bytes: Buffer.from(account.data, 'base64').length, authority: String(t.authority), positionAuthority: String(t.positionAuthority), fundingKey: String(t.fundingKey), maxPositions: t.maxPositions, traderPdaIndex: t.traderPdaIndex, traderSubaccountIndex: t.traderSubaccountIndex, state: JSON.parse(JSON.stringify(t.state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))), authorityIsVault: String(t.authority) === VAULT.toBase58(), ownerIsEternal: account.owner === ETERNAL.toBase58(), dataSha256: hash(Buffer.from(account.data, 'base64')) };
}

// The API's instructions must be exactly RegisterTrader (rig pays, vault read-only non-signer) and the onboarder's
// capability grant; nothing else may touch the rig key.
function checkInstructions(resp) {
  const problems = [];
  if (resp.traderPda !== TRADER_PDA.toBase58()) problems.push(`traderPda ${resp.traderPda}`);
  if (resp.txFeePayer !== RIG.toBase58()) problems.push(`txFeePayer ${resp.txFeePayer}`);
  if (resp.instructions.length !== 2) problems.push(`instruction count ${resp.instructions.length}`);
  const [reg, cap] = resp.instructions;
  for (const ix of resp.instructions) if (ix.programId !== ETERNAL.toBase58()) problems.push(`program ${ix.programId}`);
  const regKeys = reg.keys.map((k) => `${k.pubkey}:${k.isSigner ? 's' : '-'}${k.isWritable ? 'w' : '-'}`);
  const want = [`${ETERNAL}:--`, `${LOG_AUTHORITY}:--`, `${GLOBAL_CONFIG}:--`, `${RIG}:sw`, `${VAULT}:--`, `${TRADER_PDA}:-w`, `${SYSTEM}:--`];
  if (stringifyKeys(regKeys) !== stringifyKeys(want)) problems.push(`RegisterTrader accounts ${regKeys.join(',')}`);
  const regData = Buffer.from(reg.data);
  if (regData.length !== 18 || regData.readBigUInt64LE(8) !== BigInt(MAX_POSITIONS) || regData[16] !== 0 || regData[17] !== 0) problems.push(`RegisterTrader data ${regData.toString('hex')}`);
  const signers = cap.keys.filter((k) => k.isSigner).map((k) => k.pubkey);
  if (signers.length !== 1 || signers[0] !== resp.traderOnboarder) problems.push(`capability signers ${signers}`);
  if (cap.keys.some((k) => k.pubkey === RIG.toBase58())) problems.push('capability instruction lists the rig key');
  if (!cap.keys.some((k) => k.pubkey === TRADER_PDA.toBase58() && k.isWritable)) problems.push('capability instruction does not write the trader');
  return problems;
}
const stringifyKeys = (a) => a.join('|');

async function readTrader() { const v = await verified([TRADER_PDA]); return { view: traderView(v.accounts[0]), slots: v.slots }; }

let locked = false;
try {
  mkdirSync(`${ROOT}/.run-lock`); locked = true;
  state.status = 'IN_PROGRESS'; delete state.error; persist();
  state.initialBalances ??= await sender.balances(); persist();

  // A previously submitted registration: settle it before anything else.
  if (state.pending) {
    const c = await confirmFinalized(state.pending.signature, 120000);
    if (c && !c.failed) {
      const d = rigDebit(c.tx);
      state.spent = { lamports: String(BigInt(state.spent.lamports) + d.lamports), usdc: String(BigInt(state.spent.usdc) + d.usdc) };
      state.steps.register = { step: 'register', signature: state.pending.signature, programId: ETERNAL.toBase58(), signer: RIG.toBase58(), expectedError: null, slot: c.tx.slot, blockTime: c.tx.blockTime, feeLamports: String(c.tx.meta.fee), unitsConsumed: c.tx.meta.computeUnitsConsumed, cpiDepth: maxDepth(c.tx), accountCount: transactionKeys(c.tx).length, signers: c.tx.transaction.signatures.length, rigDebit: { lamports: String(d.lamports), usdc: String(d.usdc) }, transaction: sender.evidence('tx-register', c.tx), simulation: state.pending.simulation, transactionBytes: state.pending.bytes };
      state.transactions.push(state.steps.register); delete state.pending; persist();
    } else if (c && c.failed) {
      state.failures = [...(state.failures ?? []), { step: 'register', signature: state.pending.signature, err: c.err }]; delete state.pending; persist();
    } else {
      const h = await rpc(ENDPOINTS[0], 'getBlockHeight', [{ commitment: 'finalized' }]);
      if (BigInt(h) <= BigInt(state.pending.lastValidBlockHeight)) throw new Error('Registration pending and its blockhash is still valid; rerun later');
      state.droppedPending = [...(state.droppedPending ?? []), { ...state.pending, droppedAt: new Date().toISOString() }]; delete state.pending; persist();
    }
  }

  let trader = await readTrader();
  state.traderBefore ??= trader; persist();
  if (!trader.view.exists && !state.steps.register) {
    const request = { traderAuthority: VAULT.toBase58(), txFeePayer: RIG.toBase58(), maxPositions: MAX_POSITIONS };
    const built = await http('build-register-ixs', '/v1/exchange/build-register-ixs', request);
    if (built.status !== 200 || !built.json) { state.refusal = { stage: 'build-register-ixs', status: built.status, body: built.text, sent: request }; persist(); throw new Error(`REFUSED build-register-ixs ${built.status}`); }
    const problems = checkInstructions(built.json);
    state.builtInstructions = { response: built.json, problems }; persist();
    if (problems.length) throw new Error(`STOP: API instructions differ from the expected register set: ${problems.join('; ')}`);
    const ixs = built.json.instructions.map((i) => new TransactionInstruction({ programId: new PublicKey(i.programId), keys: i.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })), data: Buffer.from(i.data) }));
    const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
    const message = new TransactionMessage({ payerKey: RIG, recentBlockhash: block.value.blockhash, instructions: ixs }).compileToV0Message();
    const tx = new VersionedTransaction(message);
    if (mode === 'run') tx.sign([loadRig()]);
    const wire = Buffer.from(tx.serialize());
    // The onboarder's signature is added by Phoenix, so this simulation skips signature checks.
    const sims = [];
    for (const e of ENDPOINTS) sims.push(await rpc(e, 'simulateTransaction', [wire.toString('base64'), { encoding: 'base64', commitment: 'finalized', sigVerify: false, replaceRecentBlockhash: mode !== 'run', accounts: { encoding: 'base64', addresses: [RIG.toBase58(), TRADER_PDA.toBase58()] } }]));
    const before = await sender.balances();
    const simView = sims.map((s) => ({ err: s.value.err, unitsConsumed: s.value.unitsConsumed ?? null, rigLamportsAfter: s.value.accounts?.[0]?.lamports ?? null, trader: s.value.accounts?.[1] ? traderView({ owner: s.value.accounts[1].owner, lamports: String(s.value.accounts[1].lamports), data: s.value.accounts[1].data[0] }) : null, logsTail: s.value.logs?.slice(-12) ?? null }));
    const simDebit = simView[0].rigLamportsAfter == null ? null : BigInt(before.rigLamports) - nativeInteger(simView[0].rigLamportsAfter);
    const simulation = sender.evidence(`simulation-register-${mode}`, sims);
    state.registerSimulation = { mode, simulation, endpoints: simView, simulatedRigDebit: simDebit == null ? null : String(simDebit), transactionBytes: wire.length, numSignatures: tx.signatures.length };
    persist();
    if (sims.some((s) => s.value.err)) { state.refusal = { stage: 'simulation', errors: simView.map((s) => ({ err: s.err, logsTail: s.logsTail })) }; persist(); throw new Error(`STOP: register simulation failed ${JSON.stringify(simView.map((s) => s.err))}`); }
    // Bound: simulated debit plus the onboarder's signature fee (5,000 lamports) charged to the fee payer.
    const bound = simDebit + 5000n;
    checkCap(spentTotal(LEDGER), { lamports: bound, usdc: 0n });
    if (mode !== 'run') { state.status = 'PROBED'; persist(); console.log(JSON.stringify({ mode, simulatedRigDebit: String(simDebit), trader: simView[0].trader && { bytes: simView[0].trader.bytes, lamports: simView[0].trader.lamports, authorityIsVault: simView[0].trader.authorityIsVault } })); throw Object.assign(new Error('PROBE_DONE'), { probe: true }); }
    const signature = bs58.encode(tx.signatures[0]);
    state.pending = { label: 'register', signature, before, bytes: wire.length, lastValidBlockHeight: block.value.lastValidBlockHeight, simulation: state.registerSimulation, boundLamports: String(bound) };
    persist();
    const sendRequest = { transaction: wire.toString('base64'), traderAuthority: VAULT.toBase58(), txFeePayer: RIG.toBase58(), maxPositions: MAX_POSITIONS, traderPdaIndex: 0, traderSubaccountIndex: 0 };
    const sent = await http('send-register-ixs', '/v1/exchange/send-register-ixs', sendRequest);
    // Record the request without the transaction bytes duplicated in the summary; the receipt keeps the full body.
    state.http[state.http.length - 1].request = { ...sendRequest, transaction: `<base64 v0 transaction, ${wire.length} bytes, sha256 ${hash(wire)}>` }; persist();
    if (sent.status !== 200) state.refusal = { stage: 'send-register-ixs', status: sent.status, body: sent.text, sent: { traderAuthority: VAULT.toBase58(), txFeePayer: RIG.toBase58(), maxPositions: MAX_POSITIONS, transactionSha256: hash(wire) } };
    persist();
    // Whatever the reply, settle the signature on chain before deciding.
    const c = await confirmFinalized(signature, sent.status === 200 ? 240000 : 90000);
    if (c && !c.failed) {
      const d = rigDebit(c.tx);
      state.spent = { lamports: String(BigInt(state.spent.lamports) + d.lamports), usdc: String(BigInt(state.spent.usdc) + d.usdc) };
      state.steps.register = { step: 'register', signature, programId: ETERNAL.toBase58(), signer: RIG.toBase58(), expectedError: null, slot: c.tx.slot, blockTime: c.tx.blockTime, feeLamports: String(c.tx.meta.fee), unitsConsumed: c.tx.meta.computeUnitsConsumed, cpiDepth: maxDepth(c.tx), accountCount: transactionKeys(c.tx).length, signers: c.tx.transaction.signatures.length, rigDebit: { lamports: String(d.lamports), usdc: String(d.usdc) }, apiReturnedSignature: sent.json?.signature ?? null, transaction: sender.evidence('tx-register', c.tx), simulation: state.registerSimulation, transactionBytes: wire.length };
      state.transactions.push(state.steps.register); delete state.pending; persist();
    } else if (c && c.failed) {
      state.failures = [...(state.failures ?? []), { step: 'register', signature, err: c.err, logs: c.tx?.meta?.logMessages?.slice(-20) ?? null }];
      if (c.tx) { const d = rigDebit(c.tx); state.spent = { lamports: String(BigInt(state.spent.lamports) + d.lamports), usdc: String(BigInt(state.spent.usdc) + d.usdc) }; }
      delete state.pending; persist();
    } else if (sent.status !== 200) {
      // Not on chain; keep pending until the blockhash expires so a rerun can settle it.
      const h = await rpc(ENDPOINTS[0], 'getBlockHeight', [{ commitment: 'finalized' }]);
      if (BigInt(h) > BigInt(state.pending.lastValidBlockHeight)) { state.droppedPending = [...(state.droppedPending ?? []), { ...state.pending, droppedAt: new Date().toISOString(), reason: 'refused by API, never landed' }]; delete state.pending; persist(); }
    }
    trader = await readTrader();
  }
  state.traderAfter = trader;
  state.finalBalances = await sender.balances();
  const pass = trader.view.exists && trader.view.ownerIsEternal && trader.view.authorityIsVault;
  state.status = pass ? 'PASS' : 'FAIL';
  state.finishedAt = new Date().toISOString(); persist();
  console.log(JSON.stringify({ status: state.status, refusal: state.refusal ?? null, trader: trader.view.exists ? { authority: trader.view.authority, owner: trader.view.owner, bytes: trader.view.bytes, lamports: trader.view.lamports } : null, spent: state.spent }));
} catch (error) {
  if (error.probe) { /* probe finished: nothing was sent */ } else {
  state.status = state.status === 'PROBED' ? 'PROBED' : 'FAIL'; state.error = { message: error.message, at: new Date().toISOString() }; persist();
  console.error(error.message); process.exitCode = 1; }
} finally {
  if (locked) rmdirSync(`${ROOT}/.run-lock`);
}
