import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync, appendFileSync, unlinkSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ENDPOINTS, MINT, CAPS, exact, hash, sleep, rpc, readBoth, definitions, assertMultisig, assertToken, withinCap } from './core.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../../..');
const statePath = resolve(directory, 'state.json');
const lockPath = resolve(directory, '.running');
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n';
function save(path, value) {
  const temporary = `${path}.next`;
  const fd = openSync(temporary, 'w', 0o600);
  writeFileSync(fd, json(value)); fsyncSync(fd); closeSync(fd); renameSync(temporary, path);
}
function base58(bytes) {
  let value = BigInt(`0x${Buffer.from(bytes).toString('hex')}`); let result = '';
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  while (value) { result = alphabet[Number(value % 58n)] + result; value /= 58n; }
  for (const byte of bytes) { if (byte) break; result = '1' + result; }
  return result;
}
const clients = ENDPOINTS.map(rpc);
const keys = JSON.parse(readFileSync(resolve(root, 'proof/rig-keys.json'), 'utf8')).keys;
const rigAddress = new PublicKey(keys.find(k => k.role === 'rig').address);
const rigToken = getAssociatedTokenAddressSync(MINT, rigAddress);
async function balances() {
  const { accounts, slots } = await readBoth(clients, [rigAddress, rigToken]);
  assert(accounts[0]?.owner === SystemProgram.programId.toBase58(), 'rig must be system-owned');
  return { lamports: exact(accounts[0].lamports).toString(), usdc: assertToken(accounts[1], rigAddress).toString(), slots };
}
async function finalized(signature, wait = false) {
  for (let attempt = 0; attempt < (wait ? 90 : 1); attempt++) {
    const results = await Promise.all(clients.map(call => call('getSignatureStatuses', [[signature], { searchTransactionHistory: true }])));
    if (results.every(r => r.value[0]?.confirmationStatus === 'finalized')) {
      assert.deepEqual(results[0].value[0].err, results[1].value[0].err, 'RPC transaction error mismatch');
      return results[0].value[0];
    }
    if (wait) await sleep(2000);
  }
  return null;
}
function spent(state) {
  return state.steps.reduce((total, step) => ({ lamports: total.lamports + exact(step.outflow.lamports), usdc: total.usdc + exact(step.outflow.usdc) }), { lamports: 0n, usdc: 0n });
}
function tokenAmount(meta, side, accountIndex) {
  return exact((meta[side] ?? []).find(t => t.accountIndex === accountIndex)?.uiTokenAmount.amount ?? '0');
}
async function finishPending(state) {
  const pending = state.pending;
  const status = await finalized(pending.signature, true);
  assert(status, 'pending transaction not finalized: stop; rerun reconciles this exact signature');
  const transactions = await Promise.all(clients.map(call => call('getTransaction', [pending.signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }])));
  assert(transactions.every(Boolean), 'finalized transaction unavailable');
  assert.deepEqual(transactions[0], transactions[1], 'RPC transaction mismatch: Stop');
  const tx = transactions[0];
  const addresses = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  assert.equal(addresses[0], rigAddress.toBase58());
  const tokenIndex = addresses.indexOf(rigToken.toBase58());
  const outflow = { lamports: exact(tx.meta.preBalances[0]) - exact(tx.meta.postBalances[0]),
    usdc: tokenIndex < 0 ? 0n : tokenAmount(tx.meta, 'preTokenBalances', tokenIndex) - tokenAmount(tx.meta, 'postTokenBalances', tokenIndex) };
  assert(outflow.lamports >= 0n && outflow.usdc >= 0n, 'unexpected inflow in rig transaction');
  const step = { name: pending.name, signature: pending.signature, programId: pending.programId, signer: rigAddress.toBase58(),
    expectedError: tx.meta.err, slot: tx.slot, feeLamports: exact(tx.meta.fee).toString(), priorityFeeLamports: '0',
    before: pending.before, after: await balances(), outflow, simulation: pending.simulation, transactionSha256: hash(json(tx)) };
  state.steps.push(step); delete state.pending; save(statePath, state);
  const journal = openSync(resolve(directory, 'journal.ndjson'), 'a', 0o600);
  appendFileSync(journal, JSON.stringify(step, (_, v) => typeof v === 'bigint' ? v.toString() : v) + '\n'); fsyncSync(journal); closeSync(journal);
  withinCap({ lamports: 0n, usdc: 0n }, spent(state));
  assert.equal(status.err, null, `on-chain failure: ${JSON.stringify(status.err)}; diagnose before continuing`);
  return step;
}
async function send(state, rig, name, instructions, signers, programId, reserve) {
  const previous = state.steps.find(s => s.name === name);
  if (previous) { assert.equal(previous.expectedError, null, 'previous failed send requires diagnosis'); assert(await finalized(previous.signature), 'completed signature missing'); return previous; }
  assert(!state.pending, 'pending send must be reconciled first');
  const before = await balances();
  withinCap(spent(state), reserve);
  assert(exact(before.lamports) >= reserve.lamports && exact(before.usdc) >= reserve.usdc, 'insufficient current rig balance');
  const recent = await clients[0]('getLatestBlockhash', [{ commitment: 'finalized' }]);
  const message = new TransactionMessage({ payerKey: rig.publicKey, recentBlockhash: recent.value.blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }), ...instructions] }).compileToV0Message();
  const transaction = new VersionedTransaction(message); transaction.sign([rig, ...signers]);
  const wire = Buffer.from(transaction.serialize()).toString('base64');
  const signature = base58(transaction.signatures[0]);
  const simulation = await clients[0]('simulateTransaction', [wire, { encoding: 'base64', commitment: 'finalized', sigVerify: true,
    accounts: { encoding: 'base64', addresses: [rigAddress.toBase58(), rigToken.toBase58()] } }]);
  assert.equal(simulation.value.err, null, `simulation failed: ${JSON.stringify(simulation.value.err)} ${simulation.value.logs?.slice(-8).join('\n')}`);
  const debit = exact(before.lamports) - exact(simulation.value.accounts[0].lamports);
  const usdcDebit = exact(before.usdc) - assertToken(simulation.value.accounts[1], rigAddress);
  // Reservation includes rent, configured creation fee, transfers and base fee.
  // The simulation is an additional bound, never the source of available funds.
  assert(debit <= reserve.lamports && usdcDebit <= reserve.usdc, 'simulation exceeded declared reservation');
  withinCap(spent(state), reserve);
  state.pending = { name, signature, programId, before, reserve, wire, lastValidBlockHeight: recent.value.lastValidBlockHeight,
    simulation: { error: null, unitsConsumed: simulation.value.unitsConsumed, slot: simulation.context.slot, wireSha256: hash(Buffer.from(wire, 'base64')) } };
  save(statePath, state);
  const submitted = await clients[0]('sendTransaction', [wire, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'finalized', maxRetries: 3 }]);
  assert.equal(submitted, signature, 'submitted signature mismatch');
  return finishPending(state);
}
export async function run(mode) {
  assert(['--create', '--verify', '--inspect'].includes(mode), 'choose --inspect, --create or --verify');
  if (mode === '--inspect') {
    const config = await readBoth(clients, [squads.getProgramConfigPda({})[0]]);
    const [value] = squads.accounts.ProgramConfig.deserialize(Buffer.from(config.accounts[0].data[0], 'base64'));
    console.log(json({ rig: await balances(), config: { authority: value.authority.toBase58(), treasury: value.treasury.toBase58(),
      multisigCreationFee: value.multisigCreationFee.toString() }, slots: config.slots })); return;
  }
  let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
  if (mode === '--verify') {
    assert(state?.complete, 'rig is incomplete');
    const specs = definitions(keys, { publicKey: rigAddress }, state.addresses);
    const verified = await verify(specs, state);
    console.log(json({ status: 'PASS', squadrons: verified.length, steps: state.steps.length, spent: spent(state) })); return;
  }
  // Only this authorized key file is read. Other member keys are public only.
  const rig = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync('/home/claude/.secrets/opensquadron/project-wallet.json', 'utf8'))));
  assert(rig.publicKey.equals(rigAddress), 'rig key address mismatch');
  const specs = definitions(keys, rig);
  if (!state) {
    state = { version: 1, rig: rigAddress.toBase58(), initial: await balances(), steps: [], addresses: specs.map(s => ({ name: s.name, multisig: s.multisig.toBase58(), vault: s.vault.toBase58(), createKey: s.create.publicKey.toBase58() })) };
    save(statePath, state);
  }
  assert.equal(state.rig, rigAddress.toBase58());
  assert.deepEqual(state.addresses, specs.map(s => ({ name: s.name, multisig: s.multisig.toBase58(), vault: s.vault.toBase58(), createKey: s.create.publicKey.toBase58() })));
  if (state.pending) await finishPending(state); // Never rebuild an ambiguous send.
  for (const spec of specs) {
    const existing = await readBoth(clients, [spec.multisig]);
    if (!existing.accounts[0]) {
      const config = await readBoth(clients, [squads.getProgramConfigPda({})[0]]);
      assert.equal(config.accounts[0].owner, squads.PROGRAM_ID.toBase58());
      const [value] = squads.accounts.ProgramConfig.deserialize(Buffer.from(config.accounts[0].data[0], 'base64'));
      await send(state, rig, `create-${spec.name}`, [squads.instructions.multisigCreateV2({ treasury: value.treasury,
        creator: rig.publicKey, createKey: spec.create.publicKey, multisigPda: spec.multisig, configAuthority: null,
        threshold: spec.threshold, timeLock: spec.timeLock, members: spec.members, rentCollector: spec.vault,
        memo: `OpenSquadron ${spec.name}` })], [spec.create], squads.PROGRAM_ID.toBase58(),
      { lamports: exact(value.multisigCreationFee.toString()) + 10000000n, usdc: 0n });
    }
    const readback = await readBoth(clients, [spec.multisig]);
    assertMultisig(spec, readback.accounts[0]);
    assert(state.steps.some(s => s.name === `create-${spec.name}` && s.expectedError === null), 'unreceipted multisig exists: stop');
  }
  // All three membership/settings readbacks pass before the first funding send.
  const ataRent = exact(await clients[0]('getMinimumBalanceForRentExemption', [165, { commitment: 'finalized' }]));
  for (const spec of specs) {
    const ix = createAssociatedTokenAccountIdempotentInstruction(rig.publicKey, spec.token, spec.vault, MINT);
    await send(state, rig, `token-${spec.name}`, [ix], [], ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), { lamports: ataRent + 5000n, usdc: 0n });
    const readback = await readBoth(clients, [spec.token]); assertToken(readback.accounts[0], spec.vault);
  }
  const rehearsal = specs.find(s => s.name === 'rehearsal');
  const transfers = [
    ['fund-rehearsal-sol', rehearsal.vault, 500000000n],
    ['fund-voter-1', new PublicKey(keys.find(k => k.role === 'rehearsal-voter-1').address), 80000000n],
    ['fund-voter-2', new PublicKey(keys.find(k => k.role === 'rehearsal-voter-2').address), 40000000n],
    ['fund-test-agent', new PublicKey(keys.find(k => k.role === 'test-agent').address), 10000000n],
  ];
  for (const [name, destination, lamports] of transfers) await send(state, rig, name,
    [SystemProgram.transfer({ fromPubkey: rig.publicKey, toPubkey: destination, lamports })], [], SystemProgram.programId.toBase58(), { lamports: lamports + 5000n, usdc: 0n });
  await send(state, rig, 'fund-rehearsal-usdc', [createTransferCheckedInstruction(rigToken, MINT, rehearsal.token, rig.publicKey, 25000000n, 6)], [], TOKEN_PROGRAM_ID.toBase58(), { lamports: 5000n, usdc: 25000000n });
  state.complete = true; state.final = await balances(); save(statePath, state);
  const verified = await verify(specs, state);
  const proof = { task: 'F-06b', network: 'mainnet-beta', status: 'PASS', endpoints: ENDPOINTS, rig: rigAddress.toBase58(),
    caps: CAPS, spent: spent(state), initial: state.initial, final: state.final, squadrons: verified,
    transactions: state.steps, remaining: await remaining(specs, keys),
    ledger: { path: '/home/claude/code/opensquadron-wt/L-11b/docs/video/demo-ledger.md', sha256: hash(readFileSync('/home/claude/code/opensquadron-wt/L-11b/docs/video/demo-ledger.md')),
      testAgentFloat: '10000000', note: 'The combined R2/test-agent float is held by the test agent. The rehearsal agent receives its float from the vault in ledger row R-16.' },
    policy: { hedgeBandMin: '0', hedgeBandMax: '0.75', standingTarget: '0.50', solStep: '0.01', resizeThresholdSol: '0.05', leverageCap: '3.0', collateralUsdc: '11.00' } };
  save(resolve(root, 'proof/rig.json'), proof);
  console.log(json({ status: 'PASS', steps: state.steps.length, spent: spent(state), proofSha256: hash(readFileSync(resolve(root, 'proof/rig.json'))) }));
}
async function remaining(specs, keys) {
  const addresses = [...specs.flatMap(s => [s.multisig, s.vault, s.token]), ...keys.map(k => new PublicKey(k.address))];
  const snapshots = [];
  // PublicNode accepts at most ten accounts per getMultipleAccounts request.
  for (let offset = 0; offset < addresses.length; offset += 10) snapshots.push(await readBoth(clients, addresses.slice(offset, offset + 10)));
  const accounts = snapshots.flatMap(snapshot => snapshot.accounts);
  return { slotsByBatch: snapshots.map(snapshot => snapshot.slots), accounts: addresses.map((address, i) => ({ address: address.toBase58(), lamports: String(accounts[i]?.lamports ?? 0),
    owner: accounts[i]?.owner ?? null, ...(specs.some(s => s.token.equals(address)) ? { usdc: assertToken(accounts[i], specs.find(s => s.token.equals(address)).vault).toString() } : {}) })) };
}
async function verify(specs, state) {
  withinCap({ lamports: 0n, usdc: 0n }, spent(state));
  const results = [];
  for (const spec of specs) {
    const snapshot = await readBoth(clients, [spec.multisig, spec.vault, spec.token]);
    const settings = assertMultisig(spec, snapshot.accounts[0]);
    const usdc = assertToken(snapshot.accounts[2], spec.vault).toString();
    const creation = state.steps.find(s => s.name === `create-${spec.name}`);
    assert(creation && await finalized(creation.signature), 'missing finalized creation');
    results.push({ name: spec.name, multisig: spec.multisig.toBase58(), vault: spec.vault.toBase58(), usdcTokenAccount: spec.token.toBase58(),
      creation: { signature: creation.signature, programId: squads.PROGRAM_ID.toBase58(), signer: rigAddress.toBase58(), expectedError: null },
      settings, slots: snapshot.slots, lamports: String(snapshot.accounts[1]?.lamports ?? 0), usdc });
  }
  for (const step of state.steps) { const status = await finalized(step.signature); assert(status && status.err === null, `${step.name}: finality failure`); }
  if (!existsSync(resolve(root, 'proof/rig.json'))) {
    assert.equal(results.find(s => s.name === 'rehearsal').usdc, '25000000');
    assert.equal(results.find(s => s.name === 'rehearsal').lamports, '500000000');
    for (const name of ['R1', 'R2']) assert.equal(results.find(s => s.name === name).usdc, '0');
  }
  return results;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let locked = false;
  try {
    if (existsSync(lockPath)) {
      const pid = Number(readFileSync(lockPath, 'utf8'));
      try { process.kill(pid, 0); throw new Error('another rig process is running'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; unlinkSync(lockPath); }
    }
    const fd = openSync(lockPath, 'wx', 0o600); writeFileSync(fd, String(process.pid)); closeSync(fd); locked = true;
    await run(process.argv[2]);
  } catch (error) { console.error(error.stack); process.exitCode = 1; }
  finally { if (locked) unlinkSync(lockPath); }
}
