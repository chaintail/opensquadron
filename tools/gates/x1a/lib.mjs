// Shared mainnet plumbing for gates G-X1a and G-X1b (Phoenix from the R1 vault).
// Public keyless endpoints only. Every decision read comes from both endpoints at finalized commitment.
// The rig key is loaded by path inside loadRig() and never printed, logged or copied.
import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, TransactionInstruction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';

export { pause };
export const ENDPOINTS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
export const RIG = new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY');
export const R1 = new PublicKey('3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi');
export const VAULT = new PublicKey('72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J');
export const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const ETERNAL = new PublicKey('EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih');
export const TRADER_PDA = new PublicKey('BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts');
export const SQUADS_PROGRAM = squads.PROGRAM_ID;
const KEY_FILE = '/home/claude/.secrets/opensquadron/project-wallet.json';
// Combined cap for G-X1a and G-X1b: net outflow from the rig key, everything included.
export const CAP = { lamports: 40_000_000n, usdc: 6_000_000n };
// Priority fee bound: CU limit x price / 1e6 lamports. 400,000 x 10,000 / 1e6 = 4,000 lamports, under 20,000.
export const CU_PRICE_MICROLAMPORTS = 10_000;

export const ata = (owner, mint = USDC) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const stringify = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 1) + '\n';
export function nativeInteger(n) {
  if (typeof n === 'bigint') return n;
  if (typeof n === 'string' && /^\d+$/.test(n)) return BigInt(n);
  if (!Number.isSafeInteger(n)) throw new Error(`Unsafe integer from RPC: ${n}`);
  return BigInt(n);
}
export function assertSame(a, b, what = 'endpoint reads') {
  const x = stringify(a), y = stringify(b);
  if (x !== y) throw new Error(`STOP: ${what} differ between endpoints`);
}
export function save(path, value) {
  const bytes = stringify(value);
  writeFileSync(`${path}.new`, bytes);
  renameSync(`${path}.new`, path);
  return hash(bytes);
}
export function load(path, fallback) { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback; }
export function loadRig() {
  const k = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEY_FILE, 'utf8'))));
  if (!k.publicKey.equals(RIG)) throw new Error('Rig key public address mismatch');
  return k;
}

export async function rpc(endpoint, method, params = []) {
  for (let attempt = 0; attempt < 7; attempt++) {
    let response;
    try {
      response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
    } catch (e) { if (attempt < 6) { await pause(2000 * (attempt + 1)); continue; } throw e; }
    if (response.status === 429 || response.status >= 500) { await pause(Math.min(30000, 1000 * 2 ** attempt)); continue; }
    if (!response.ok) throw new Error(`RPC HTTP ${response.status} ${method} ${endpoint}`);
    const data = await response.json();
    if (data.error) throw new Error(`RPC ${method} ${endpoint}: ${JSON.stringify(data.error)}`);
    return data.result;
  }
  throw new Error(`RPC rate limit ${method} ${endpoint}`);
}

const norm = (a) => (a ? { owner: a.owner, lamports: String(nativeInteger(a.lamports)), executable: a.executable, data: a.data[0] } : null);
// Byte-for-byte equal reads from both endpoints. Accounts that change every slot are retried until both agree.
export async function verified(addresses, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    const r = await Promise.all(ENDPOINTS.map((e) => rpc(e, 'getMultipleAccounts', [addresses.map(String), { encoding: 'base64', commitment: 'finalized' }])));
    const a = r[0].value.map(norm), b = r[1].value.map(norm);
    if (stringify(a) === stringify(b)) return { accounts: a, slots: r.map((x) => x.context.slot), endpoints: ENDPOINTS };
    last = r.map((x) => x.context.slot);
    await pause(2500);
  }
  throw new Error(`STOP: account reads differ between endpoints after ${tries} tries (slots ${last})`);
}
// A closed account (simulated post-state) has no data: it holds nothing.
export const tokenAmount = (acct) => { const d = acct ? Buffer.from(acct.data, 'base64') : Buffer.alloc(0); return d.length >= 72 ? d.readBigUInt64LE(64) : 0n; };
export const tokenDelegate = (acct) => {
  if (!acct) return null;
  const d = Buffer.from(acct.data, 'base64');
  if (d.length < 165) return null;
  return d.readUInt32LE(72) === 1 ? { delegate: new PublicKey(d.subarray(76, 108)).toBase58(), delegatedAmount: String(d.readBigUInt64LE(121)) } : null;
};

export async function finalizedTransaction(signature) {
  const r = await Promise.all(ENDPOINTS.map((e) => rpc(e, 'getTransaction', [signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0, encoding: 'json' }])));
  if (!r[0] || !r[1]) return null;
  assertSame(r[0], r[1], `transaction ${signature}`);
  return r[0];
}
export async function confirmFinalized(signature, timeoutMs = 240000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await Promise.all(ENDPOINTS.map((e) => rpc(e, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }])));
    for (const x of r) if (x.value[0]?.err) return { failed: true, err: x.value[0].err, tx: await finalizedTransactionOrNull(signature) };
    if (r.every((x) => x.value[0]?.confirmationStatus === 'finalized')) {
      const tx = await finalizedTransaction(signature);
      if (tx) return { failed: !!tx.meta.err, err: tx.meta.err, tx };
    }
    await pause(4000);
  }
  return null;
}
async function finalizedTransactionOrNull(signature) {
  for (let i = 0; i < 30; i++) {
    try { const t = await finalizedTransaction(signature); if (t) return t; } catch { /* retry */ }
    await pause(4000);
  }
  return null;
}
export function transactionKeys(tx) {
  return [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
}
// Rig debit attributed to one transaction, from its own pre/post balances (other jobs share the key).
export function rigDebit(tx) {
  const keys = transactionKeys(tx), i = keys.indexOf(RIG.toBase58());
  const lamports = i < 0 ? 0n : nativeInteger(tx.meta.preBalances[i]) - nativeInteger(tx.meta.postBalances[i]);
  const sum = (rows) => (rows ?? []).filter((r) => r.owner === RIG.toBase58() && r.mint === USDC.toBase58()).reduce((a, r) => a + BigInt(r.uiTokenAmount.amount), 0n);
  return { lamports, usdc: sum(tx.meta.preTokenBalances) - sum(tx.meta.postTokenBalances) };
}
export function maxDepth(tx) {
  let depth = 1;
  for (const g of tx.meta.innerInstructions ?? []) for (const i of g.instructions) depth = Math.max(depth, i.stackHeight ?? 1);
  return depth;
}

// ---------------------------------------------------------------- ledger shared by both gates
export function spentTotal(paths) {
  let lamports = 0n, usdc = 0n;
  for (const p of paths) { const s = load(p, null); if (s?.spent) { lamports += BigInt(s.spent.lamports); usdc += BigInt(s.spent.usdc); } }
  return { lamports, usdc };
}
export function checkCap(total, next) {
  if (total.lamports + next.lamports > CAP.lamports || total.usdc + next.usdc > CAP.usdc) {
    throw new Error(`CAP: next step could take net outflow to ${total.lamports + next.lamports} lamports / ${total.usdc + next.usdc} USDC atoms, over the cap of ${CAP.lamports} / ${CAP.usdc}`);
  }
}

// ---------------------------------------------------------------- sending (rig is fee payer and only signer)
export function makeSender({ state, persist, statePath, rig, ledgerPaths, receiptsDir, confirmedPath }) {
  const evidence = (name, value) => { mkdirSync(receiptsDir, { recursive: true }); const path = `${receiptsDir}/${name}.json`; return { path, sha256: save(path, value) }; };
  async function balances() {
    const v = await verified([RIG, ata(RIG), VAULT, ata(VAULT)]);
    return { rigLamports: v.accounts[0]?.lamports ?? '0', rigUsdc: String(tokenAmount(v.accounts[1])), vaultLamports: v.accounts[2]?.lamports ?? '0', vaultUsdc: String(tokenAmount(v.accounts[3])), slots: v.slots };
  }
  function record(label, programId, tx, extra) {
    const debit = rigDebit(tx);
    state.spent = { lamports: String(BigInt(state.spent.lamports) + debit.lamports), usdc: String(BigInt(state.spent.usdc) + debit.usdc) };
    const rec = { step: label, signature: tx.transaction.signatures[0], programId, signer: RIG.toBase58(), expectedError: null, slot: tx.slot, blockTime: tx.blockTime,
      feeLamports: String(tx.meta.fee), unitsConsumed: tx.meta.computeUnitsConsumed ?? null, cpiDepth: maxDepth(tx), accountCount: transactionKeys(tx).length,
      rigDebit: { lamports: String(debit.lamports), usdc: String(debit.usdc) }, ...extra, transaction: evidence(`tx-${label}`, tx) };
    state.steps[label] = rec; state.transactions.push(rec); delete state.pending; persist();
    appendFileSync(confirmedPath, JSON.stringify({ step: label, signature: rec.signature, programId, signer: RIG.toBase58(), expectedError: null, slot: tx.slot, at: new Date().toISOString() }) + '\n');
    return rec;
  }
  async function resolvePending() {
    if (!state.pending) return;
    const p = state.pending;
    const c = await confirmFinalized(p.signature, 120000);
    if (!c) {
      // Never landed: blockhash must have expired before we drop it.
      const h = await rpc(ENDPOINTS[0], 'getBlockHeight', [{ commitment: 'finalized' }]);
      if (BigInt(h) <= BigInt(p.lastValidBlockHeight)) throw new Error(`Pending ${p.label} ${p.signature} unresolved and blockhash still valid; rerun later`);
      state.droppedPending = [...(state.droppedPending ?? []), { ...p, droppedAt: new Date().toISOString() }]; delete state.pending; persist(); return;
    }
    if (c.failed) { state.failures = [...(state.failures ?? []), { step: p.label, signature: p.signature, err: c.err, logs: c.tx?.meta?.logMessages?.slice(-20) ?? null }]; if (c.tx) { const d = rigDebit(c.tx); state.spent = { lamports: String(BigInt(state.spent.lamports) + d.lamports), usdc: String(BigInt(state.spent.usdc) + d.usdc) }; } delete state.pending; persist(); throw new Error(`STOP: ${p.label} failed on chain: ${JSON.stringify(c.err)}`); }
    record(p.label, p.programId, c.tx, { simulation: p.simulation, transactionBytes: p.bytes, rigBefore: p.before, capBefore: p.capBefore, ...(p.extra ?? {}) });
  }
  async function send(label, instructions, { maxLamports, maxUsdc = 0n, programId, cuLimit = 400000, extra = {} }) {
    if (state.steps[label]) return state.steps[label];
    if (state.pending) throw new Error('A previous send is unresolved');
    const total = spentTotal(ledgerPaths);
    checkCap(total, { lamports: maxLamports, usdc: maxUsdc });
    const before = await balances();
    const block = await rpc(ENDPOINTS[0], 'getLatestBlockhash', [{ commitment: 'finalized' }]);
    const message = new TransactionMessage({ payerKey: RIG, recentBlockhash: block.value.blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE_MICROLAMPORTS }), ...instructions] }).compileToV0Message();
    const tx = new VersionedTransaction(message); tx.sign([rig]);
    const bytes = tx.serialize(); if (bytes.length > 1232) throw new Error(`Packet limit: ${label} is ${bytes.length} B`);
    const signature = bs58.encode(tx.signatures[0]);
    const sim = await rpc(ENDPOINTS[0], 'simulateTransaction', [Buffer.from(bytes).toString('base64'), { encoding: 'base64', commitment: 'finalized', sigVerify: true, accounts: { encoding: 'base64', addresses: [RIG.toBase58()] } }]);
    const simulation = evidence(`simulation-${label}`, sim);
    if (sim.value.err) { state.lastFailure = { step: label, phase: 'simulation', error: sim.value.err, logsTail: sim.value.logs?.slice(-25) ?? null, simulation }; persist(); throw new Error(`STOP: simulation of ${label} failed: ${JSON.stringify(sim.value.err)}`); }
    const simDebit = BigInt(before.rigLamports) - nativeInteger(sim.value.accounts[0].lamports);
    if (simDebit > maxLamports) { state.lastFailure = { step: label, phase: 'simulation', error: `simulated rig debit ${simDebit} over declared bound ${maxLamports}` }; persist(); throw new Error(`STOP: simulated rig debit ${simDebit} > ${maxLamports} for ${label}`); }
    state.pending = { label, signature, programId, before, bytes: bytes.length, lastValidBlockHeight: block.value.lastValidBlockHeight, capBefore: { spent: { lamports: String(total.lamports), usdc: String(total.usdc) }, next: { lamports: String(maxLamports), usdc: String(maxUsdc) } }, simulation: { ...simulation, unitsConsumed: sim.value.unitsConsumed ?? null, simulatedRigDebit: String(simDebit) }, extra };
    persist();
    const sent = await rpc(ENDPOINTS[0], 'sendTransaction', [Buffer.from(bytes).toString('base64'), { encoding: 'base64', skipPreflight: true, maxRetries: 5 }]);
    if (sent !== signature) throw new Error('Send signature mismatch');
    await resolvePending();
    return state.steps[label];
  }

  // Squads v4 vault transaction on R1: create + proposal + approve in one transaction, then execute.
  const toPlain = (ixs) => ixs.map((i) => ({ programId: i.programId.toBase58(), keys: i.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })), data: Buffer.from(i.data).toString('base64') }));
  const fromPlain = (r) => r.map((i) => new TransactionInstruction({ programId: new PublicKey(i.programId), keys: i.keys.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })), data: Buffer.from(i.data, 'base64') }));
  async function readMultisig() {
    const v = await verified([R1]);
    const m = squads.accounts.Multisig.deserialize(Buffer.from(v.accounts[0].data, 'base64'))[0];
    if (m.threshold !== 1 || m.timeLock !== 0 || m.members.length !== 1 || !m.members[0].key.equals(RIG) || m.members[0].permissions.mask !== 7) throw new Error('STOP: R1 configuration is not the 1-of-1 rig multisig');
    return m;
  }
  async function vaultTransaction(label, build, { createMaxLamports = 12_000_000n, cuLimit = 400000 } = {}) {
    state.vaultTransactions ??= {};
    if (!state.vaultTransactions[label]) {
      const m = await readMultisig();
      const index = BigInt(m.transactionIndex.toString()) + 1n;
      const instructions = await build(index);
      state.vaultTransactions[label] = { index: String(index), instructions: toPlain(instructions) };
      persist();
    }
    const rec = state.vaultTransactions[label], index = BigInt(rec.index), instructions = fromPlain(rec.instructions);
    const msg = new TransactionMessage({ payerKey: VAULT, recentBlockhash: PublicKey.default.toBase58(), instructions });
    rec.innerMessageBytes = msg.compileToLegacyMessage().serialize().length;
    await send(`${label}-prepare`, [
      squads.instructions.vaultTransactionCreate({ multisigPda: R1, transactionIndex: index, creator: RIG, rentPayer: RIG, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: msg }),
      squads.instructions.proposalCreate({ multisigPda: R1, transactionIndex: index, creator: RIG, rentPayer: RIG }),
      squads.instructions.proposalApprove({ multisigPda: R1, transactionIndex: index, member: RIG }),
    ], { maxLamports: createMaxLamports, programId: SQUADS_PROGRAM.toBase58(), cuLimit: 200000 });
    if (!state.steps[`${label}-execute`]) {
      const txPda = squads.getTransactionPda({ multisigPda: R1, index })[0], proposal = squads.getProposalPda({ multisigPda: R1, transactionIndex: index })[0];
      const v = await verified([R1, txPda, proposal]);
      const stored = squads.accounts.VaultTransaction.deserialize(Buffer.from(v.accounts[1].data, 'base64'))[0];
      const decoded = stored.message.instructions.map((i) => ({ programId: stored.message.accountKeys[i.programIdIndex].toBase58(), accounts: [...i.accountIndexes].map((n) => stored.message.accountKeys[n].toBase58()), data: Buffer.from(i.data).toString('base64') }));
      assertSame(decoded, rec.instructions.map((i) => ({ programId: i.programId, accounts: i.keys.map((k) => k.pubkey), data: i.data })), 'stored vault transaction vs intent');
      if (stored.vaultIndex !== 0 || stored.ephemeralSignerBumps.length !== 0 || !stored.multisig.equals(R1)) throw new Error('STOP: stored vault transaction identity mismatch');
      const prop = squads.accounts.Proposal.deserialize(Buffer.from(v.accounts[2].data, 'base64'))[0];
      if (prop.status.__kind !== 'Approved') throw new Error(`STOP: proposal ${label} is ${prop.status.__kind}`);
      const connection = { getAccountInfo: async (key) => { const i = [R1, txPda, proposal].findIndex((a) => a.equals(key)); if (i < 0) throw new Error('Unexpected SDK read'); const a = v.accounts[i]; return a ? { data: Buffer.from(a.data, 'base64'), owner: new PublicKey(a.owner), lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 } : null; } };
      const { instruction } = await squads.instructions.vaultTransactionExecute({ connection, multisigPda: R1, transactionIndex: index, member: RIG });
      await send(`${label}-execute`, [instruction], { maxLamports: 30000n, programId: SQUADS_PROGRAM.toBase58(), cuLimit, extra: { vaultTransaction: label, transactionIndex: String(index), innerMessageBytes: rec.innerMessageBytes } });
    }
    return rec;
  }
  // R1's rent collector is the vault: closing returns the Squads account rent to the vault.
  async function reclaim(label) {
    const rec = state.vaultTransactions[label];
    return send(`reclaim-${label}`, [squads.instructions.vaultTransactionAccountsClose({ multisigPda: R1, rentCollector: VAULT, transactionIndex: BigInt(rec.index) })], { maxLamports: 30000n, programId: SQUADS_PROGRAM.toBase58(), cuLimit: 60000 });
  }
  return { send, balances, evidence, resolvePending, vaultTransaction, reclaim, readMultisig, record };
}
