import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AddressLookupTableProgram, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import { accounts } from '@sqds/multisig';
import { ATA, JUP, PERC, SQUADS, TOKEN, USDC, advance, approve, associatedTokenAddress, createVaultTransaction,
  execute, fundVaultUsdc, makeSvm, propose, requireSuccess, setupMultisig, skipWithoutJupiter, systemTransferData } from '@opensquadron/testkit';
import { SimulationCheckSchema } from '@opensquadron/contracts';
import type { AccountInfo, AssetRef, DecodedAction, SimulationResult } from '@opensquadron/contracts';
import { buildSimulationEnvelope, EndpointMismatchError, simulateExecute, simulateInnerAsVault, simulationReason } from './index.ts';
import { balance, expectations } from './balances.ts';
import { ix, localRpc, preparedExecute, readEvidence, rpcWith, stored, table } from './test-support.ts';

const sol: AssetRef = { mint: 'SOL', symbol: 'SOL', decimals: 9 };
const usdc: AssetRef = { mint: USDC.toBase58(), symbol: 'USDC', decimals: 6 };
const transfer = (from: PublicKey, to: PublicKey, value = 1_000_000n) => new TransactionInstruction({
  programId: SystemProgram.programId, data: systemTransferData(value), keys: [
    { pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true },
  ],
});

function transferCase() {
  const svm = makeSvm(), squad = setupMultisig(svm), recipient = PublicKey.unique();
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const transaction = createVaultTransaction(svm, squad, [transfer(squad.vaultPda, recipient)]);
  const action: DecodedAction = { kind: 'transfer', asset: sol, from: squad.vaultPda.toBase58(), to: recipient.toBase58(), amount: '0.001' };
  const input = { vault: squad.vaultPda.toBase58(), feePayer: squad.member.publicKey.toBase58(),
    message: stored(svm, transaction.transactionPda), actions: [action], read: readEvidence([transaction.transactionPda.toBase58()], Number(svm.getClock().slot)) };
  return { svm, squad, recipient, transaction, input, rpc: localRpc(svm) };
}

test('decoded transfer agrees with the actual simulated balances; a disagreeing fixture is contradicted', async () => {
  const c = transferCase();
  const good = await simulateInnerAsVault(c.rpc, c.input);
  assert.equal(good.verdict, 'confirmed', good.error);
  assert.equal(good.scope, 'innerAsVault');
  assert.deepEqual(good.diffs.map(d => [d.before, d.after]), [['100000000', '99000000'], ['0', '1000000']]);
  assert.ok(good.unitsConsumed! > 0);
  SimulationCheckSchema.parse(good);
  const bad = await simulateInnerAsVault(c.rpc, { ...c.input, actions: [{ ...c.input.actions[0]!, amount: '0.002' } as DecodedAction] });
  assert.equal(bad.verdict, 'contradicted');
  assert.equal(bad.diffs[1]?.after, '1000000');
  assert.equal(c.svm.getAccount(c.recipient), null, 'simulation must never persist or send');
  assert.equal(c.svm.getAccount(c.squad.vaultPda)?.lamports, 100_000_000n);
});

test('a lookup-loaded program id is hoisted and the envelope actually runs; venue prelude executes first', async () => {
  const c = transferCase(), lookup = table([c.recipient, SystemProgram.programId]);
  const lookupBytes = Buffer.alloc(56 + lookup.state.addresses.length * 32);
  lookupBytes.writeUInt32LE(1); lookupBytes.writeBigUInt64LE(18446744073709551615n, 4);
  lookup.state.addresses.forEach((k, i) => lookupBytes.set(k.toBytes(), 56 + i * 32));
  c.svm.setAccount(lookup.key, { data: lookupBytes, lamports: 10_000_000n, owner: AddressLookupTableProgram.programId, executable: false });
  const instruction = transfer(c.squad.vaultPda, c.recipient);
  const message = { numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 0,
    accountKeys: [c.squad.vaultPda], instructions: [{ programIdIndex: 2, accountIndexes: Uint8Array.from([0, 1]), data: instruction.data }],
    addressTableLookups: [{ accountKey: lookup.key, writableIndexes: Uint8Array.from([0]), readonlyIndexes: Uint8Array.from([1]) }] };
  const input = { ...c.input, message, lookupTables: [lookup] };
  const result = await simulateInnerAsVault(c.rpc, input);
  assert.equal(result.verdict, 'confirmed', result.error);
  const encoded = buildSimulationEnvelope({ ...input, blockhash: c.svm.latestBlockhash() });
  const envelope = VersionedTransaction.deserialize(Buffer.from(encoded, 'base64'));
  const program = envelope.message.staticAccountKeys.findIndex(k => k.equals(SystemProgram.programId));
  assert.ok(program >= 0);
  assert.equal(envelope.message.compiledInstructions.at(-1)?.programIdIndex, program);
  assert.equal(envelope.message.addressTableLookups.length, 1, 'data accounts retain their lookup table');
  assert.ok(envelope.signatures.every(s => s.every(b => b === 0)));
  // Remove the vault balance; only a prelude funding transfer makes the inner transfer possible.
  c.svm.setAccount(c.squad.vaultPda, { data: Buffer.alloc(0), lamports: 0n, owner: SystemProgram.programId, executable: false });
  const prelude = { instructions: [ix(transfer(c.squad.member.publicKey, c.squad.vaultPda, 10_000_000n))], lookupTables: [], computeUnitLimit: 400_000, heapBytes: 65536 };
  const withPrelude = buildSimulationEnvelope({ ...input, prelude, blockhash: c.svm.latestBlockhash() });
  const run = await c.rpc.simulate(withPrelude, { sigVerify: false, replaceRecentBlockhash: true, accounts: [c.recipient.toBase58()] });
  assert.equal(run.err, null, run.logs.join('\n'));
  assert.equal(run.accounts?.[0]?.lamports, '1000000');
  assert.equal(c.svm.getAccount(c.squad.vaultPda), null);
});

test('the real Squads execute simulation maps the time lock to locked, then passes at the boundary', async () => {
  const svm = makeSvm(), squad = setupMultisig(svm, { timeLock: 60 }), recipient = PublicKey.unique();
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const transaction = createVaultTransaction(svm, squad, [transfer(squad.vaultPda, recipient)]);
  requireSuccess(propose(svm, squad)); requireSuccess(approve(svm, squad));
  const rpc = localRpc(svm), actions: DecodedAction[] = [{ kind: 'transfer', asset: sol, from: squad.vaultPda.toBase58(), to: recipient.toBase58(), amount: '0.001' }];
  const input = { transaction: await preparedExecute(svm, squad), actions, read: readEvidence([transaction.transactionPda.toBase58(), transaction.proposalPda.toBase58()], Number(svm.getClock().slot)) };
  const before = await simulateExecute(rpc, input);
  assert.equal(before.verdict, 'unconfirmed'); assert.equal(before.reason, 'locked', before.error); assert.deepEqual(before.diffs, []);
  advance(svm, { secs: 59n });
  assert.equal((await simulateExecute(rpc, input)).reason, 'locked');
  advance(svm, { secs: 1n });
  const after = await simulateExecute(rpc, { ...input, transaction: await preparedExecute(svm, squad) });
  assert.equal(after.scope, 'execute'); assert.equal(after.verdict, 'confirmed', after.error);
  assert.equal(after.diffs[1]?.after, '1000000');
  assert.equal(svm.getAccount(recipient), null);
  const state = accounts.Proposal.fromAccountInfo({ ...svm.getAccount(transaction.proposalPda)!, lamports: 0 })[0];
  assert.equal(state.status.__kind, 'Approved', 'simulate did not execute or change proposal status');
});

// Jupiter request instruction facts from the F-07 mainnet snapshot and P0 method.
function jupiterRequest(owner: PublicKey, funding: PublicKey, increase = true) {
  const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, JUP.program)[0];
  const position = pda([Buffer.from('position'), owner.toBuffer(), JUP.pool.toBuffer(), JUP.custodySol.toBuffer(), JUP.custodyUsdc.toBuffer(), Buffer.from([2])]);
  const request = pda([Buffer.from('position_request'), position.toBuffer(), u64(1n), Buffer.from([increase ? 1 : 2])]);
  const escrow = associatedTokenAddress(request);
  const keys = [owner, funding, JUP.perpetuals, JUP.pool, position, request, escrow, JUP.custodySol, JUP.custodyUsdc,
    USDC, JUP.program, TOKEN, ATA, SystemProgram.programId, JUP.eventAuthority, JUP.program];
  const data = increase
    ? Buffer.concat([Buffer.from([184, 85, 199, 24, 105, 171, 156, 56]), u64(11_000_000n), u64(10_000_000n), Buffer.from([2]), u64(126_100_000n), Buffer.from([0]), u64(1n)])
    : Buffer.concat([Buffer.from([74, 198, 195, 86, 193, 99, 1, 79]), u64(0n), u64(0n), u64(133_900_000n), Buffer.from([0, 1, 1]), u64(1n)]);
  const instruction = new TransactionInstruction({ programId: JUP.program, keys: keys.map((pubkey, i) => ({ pubkey, isSigner: i === 0,
    isWritable: [0, 1, 5, 6].includes(i) || (increase && i === 4) })), data });
  return { instruction, escrow, request, position };
}

test('Jupiter open reports exact collateral in request escrow, never a filled position', { skip: skipWithoutJupiter }, async () => {
  const svm = makeSvm(), squad = setupMultisig(svm), funding = fundVaultUsdc(svm, squad, 11_000_000n);
  const request = jupiterRequest(squad.vaultPda, funding);
  const transaction = createVaultTransaction(svm, squad, [request.instruction]);
  const action: DecodedAction = { kind: 'perp.open', venue: 'jupiter', market: 'SOL', side: 'short', sizeUsd: '11',
    collateral: { asset: usdc, amount: '10' }, limitPrice: '126.1', settle: 'keeper', account: request.position.toBase58() };
  const rpc = localRpc(svm);
  const input = { vault: squad.vaultPda.toBase58(), feePayer: squad.member.publicKey.toBase58(), message: stored(svm, transaction.transactionPda),
    actions: [action], keeperDeposits: [{ actionIndex: 0, fundingAccount: funding.toBase58(), escrowAccount: request.escrow.toBase58() }],
    read: readEvidence([transaction.transactionPda.toBase58()], Number(svm.getClock().slot)) };
  const inner = await simulateInnerAsVault(rpc, input);
  assert.equal(inner.verdict, 'confirmed', inner.error); assert.equal(inner.reason, 'notFilledYet');
  assert.deepEqual(inner.diffs.map(d => [d.account, d.before, d.after]), [[funding.toBase58(), '11000000', '1000000'], [request.escrow.toBase58(), '0', '10000000']]);
  requireSuccess(propose(svm, squad)); requireSuccess(approve(svm, squad));
  const tx = await preparedExecute(svm, squad);
  const execution = await simulateExecute(rpc, { ...input, transaction: tx });
  assert.equal(execution.verdict, 'confirmed', execution.error); assert.equal(execution.reason, 'notFilledYet');
  assert.deepEqual(execution.diffs, inner.diffs);
  const raw = await rpc.simulate(tx.txB64, { sigVerify: false, replaceRecentBlockhash: true, accounts: [request.position.toBase58()] });
  assert.equal(raw.err, null);
  assert.equal(Buffer.from(raw.accounts![0]!.dataB64, 'base64').readBigUInt64LE(161), 0n, 'position size remains zero');
  assert.equal(svm.getAccount(request.position), null, 'no persisted fill or request');
  const missing = await simulateInnerAsVault(rpc, { ...input, keeperDeposits: [] });
  assert.equal(missing.verdict, 'confirmed'); assert.deepEqual(missing.diffs, inner.diffs, 'bindings derive from verified request instruction');
  const wrongBinding = await simulateInnerAsVault(rpc, { ...input, keeperDeposits: [{ actionIndex: 0, fundingAccount: funding.toBase58(), escrowAccount: PublicKey.unique().toBase58() }] });
  assert.equal(wrongBinding.verdict, 'unconfirmed'); assert.deepEqual(wrongBinding.diffs, []);
  const withoutBindings = await simulateExecute(rpc, { ...input, keeperDeposits: [], transaction: tx });
  assert.equal(withoutBindings.verdict, 'confirmed'); assert.deepEqual(withoutBindings.diffs, inner.diffs);
  SimulationCheckSchema.parse(execution);
  // Persist only inside the isolated test SVM, then simulate an unfilled close with the actual program.
  requireSuccess(await execute(svm, squad));
  const close = jupiterRequest(squad.vaultPda, funding, false);
  const closeTransaction = createVaultTransaction(svm, squad, [close.instruction]);
  requireSuccess(propose(svm, squad)); requireSuccess(approve(svm, squad));
  const closeAction: DecodedAction = { kind: 'perp.close', venue: 'jupiter', market: 'SOL', side: 'short', limitPrice: '133.9', settle: 'keeper', account: request.position.toBase58() };
  const closeCheck = await simulateExecute(rpc, { transaction: await preparedExecute(svm, squad), actions: [closeAction],
    read: readEvidence([closeTransaction.transactionPda.toBase58()], Number(svm.getClock().slot)) });
  assert.equal(closeCheck.verdict, 'unconfirmed'); assert.equal(closeCheck.reason, 'notFilledYet', closeCheck.error);
  assert.deepEqual(closeCheck.diffs, []);
});

test('numeric venue errors stay scoped to the originating program and keeper state', () => {
  const check = (program: string, code: number, expected: string, unfilledJupiterClose = false) => {
    const result = { err: JSON.stringify({ InstructionError: [0, { Custom: code }] }), logs: [
      `Program ${program} failed: custom program error: 0x${code.toString(16)}`,
      `Program ${SQUADS.program.toBase58()} failed: custom program error: 0x${code.toString(16)}`,
    ] };
    assert.equal(simulationReason(result, { unfilledJupiterClose }), expected);
  };
  for (const code of [106, 122, 300]) check(PERC.core.toBase58(), code, 'staleOracle');
  for (const code of [604, 606]) check(PERC.matcher.toBase58(), code, 'staleOracle');
  check(PERC.matcher.toBase58(), 600, 'venueRefusesFill'); check(PERC.core.toBase58(), 115, 'venueRefusesFill');
  check(PERC.core.toBase58(), 130, 'priceBandPassed'); check(PERC.core.toBase58(), 107, 'insufficientFunds');
  check(JUP.program.toBase58(), 6021, 'priceBandPassed'); check(SQUADS.program.toBase58(), 6021, 'locked');
  check(JUP.program.toBase58(), 6003, 'staleOracle'); check(JUP.program.toBase58(), 6019, 'insufficientFunds');
  check(JUP.program.toBase58(), 6015, 'programError'); check(JUP.program.toBase58(), 6015, 'notFilledYet', true);
  check(JUP.program.toBase58(), 6033, 'venueRefusesFill'); check(PublicKey.unique().toBase58(), 6021, 'programError');
  assert.equal(simulationReason({ err: 'unknown', logs: ['Program log: Error Code: TimeLockNotReleased. Error Number: 6021'] }), 'programError');
});

test('endpoint mismatches stop before simulation and remain fatal during baseline checks', async () => {
  const c = transferCase(); let calls = 0;
  const rpc = rpcWith({ ...c.rpc, simulate: async () => { calls++; throw new Error('must not run'); } });
  await assert.rejects(simulateInnerAsVault(rpc, { ...c.input, read: { ...c.input.read, match: false } }), EndpointMismatchError);
  const mismatch = rpcWith({ ...rpc, readVerified: async addresses => ({ accounts: [], read: { ...readEvidence(addresses), match: false } }) });
  await assert.rejects(simulateInnerAsVault(mismatch, c.input), EndpointMismatchError);
  assert.equal(calls, 0);
  let reads = 0;
  const laterMismatch = rpcWith({ ...c.rpc, readVerified: async addresses => {
    const result = await c.rpc.readVerified(addresses);
    if (++reads === 2) result.read.match = false;
    return result;
  } });
  await assert.rejects(simulateInnerAsVault(laterMismatch, c.input), EndpointMismatchError);
});

test('missing, stale, malformed or changing simulation data cannot confirm and RPC failure has no diffs', async () => {
  const c = transferCase();
  const base: SimulationResult = { err: null, logs: [], slot: Number(c.svm.getClock().slot) };
  for (const result of [base, { ...base, accounts: [] }, { ...base, slot: 0, accounts: [null, null] },
    { ...base, err: 'RPC simulation refused', accounts: [null, null] }]) {
    const value = await simulateInnerAsVault(rpcWith({ ...c.rpc, simulate: async () => result }), c.input);
    assert.equal(value.verdict, 'unconfirmed'); assert.deepEqual(value.diffs, []);
  }
  const value = await simulateInnerAsVault(rpcWith({ ...c.rpc, simulate: async () => { throw new Error('RPC unavailable'); } }), c.input);
  assert.equal(value.verdict, 'unconfirmed'); assert.equal(value.error, 'RPC unavailable');
  let reads = 0;
  const unstable = rpcWith({ ...c.rpc, readVerified: async addresses => {
    const result = await c.rpc.readVerified(addresses);
    if (++reads === 2) result.accounts[0] = { ...result.accounts[0]!, lamports: '100000001' };
    return result;
  } });
  const moved = await simulateInnerAsVault(unstable, c.input);
  assert.equal(moved.verdict, 'unconfirmed'); assert.match(moved.error!, /state changed/); assert.deepEqual(moved.diffs, []);
});

test('exact raw units aggregate repeated transfers above 2^53 without rounding', () => {
  const from = PublicKey.unique().toBase58(), to = PublicKey.unique().toBase58();
  const action: DecodedAction = { kind: 'transfer', from, to, asset: usdc, amount: '9007199254.740993' };
  const expected = expectations([action, { ...action, amount: '0.000001' }]);
  assert.equal(expected.deltas.get(`${from}:${usdc.mint}`), -9007199254740994n);
  assert.equal(expected.deltas.get(`${to}:${usdc.mint}`), 9007199254740994n);
  assert.throws(() => expectations([{ ...action, amount: '0.0000001' }]), /precision/);
  assert.throws(() => expectations([{ ...action, amount: '-1' }]), /Invalid exact/);
  const info: AccountInfo = { address: from, owner: SystemProgram.programId.toBase58(), dataB64: '', executable: false, lamports: '9007199254740993', slot: 1 };
  assert.equal(balance(info, { account: from, asset: sol }), 9007199254740993n);
  assert.throws(() => balance(info, { account: from, asset: usdc }), /token account/);
});

test('unsupported actions stay unconfirmed and execute cannot be an inner simulation or another purpose', async () => {
  const c = transferCase();
  const unsupported = await simulateInnerAsVault(c.rpc, { ...c.input, actions: [{ kind: 'account.create', detail: 'Create account' }] });
  assert.equal(unsupported.verdict, 'unconfirmed');
  const valid = await preparedExecute(c.svm, c.squad);
  const wrong = await simulateExecute(c.rpc, { ...c.input, transaction: { ...valid, purpose: 'proposal.vote' } });
  assert.equal(wrong.verdict, 'unconfirmed'); assert.match(wrong.error!, /prepared vault execute/);
  const envelope = buildSimulationEnvelope({ ...c.input, blockhash: c.svm.latestBlockhash() });
  const inner = await simulateExecute(c.rpc, { ...c.input, transaction: { ...valid, txB64: envelope } });
  assert.equal(inner.verdict, 'unconfirmed'); assert.match(inner.error!, /not the named vault execute/);
  const wrongIndex = await simulateExecute(c.rpc, { ...c.input, transaction: { ...valid, transactionIndex: '2' } });
  assert.equal(wrongIndex.verdict, 'unconfirmed');
});

test('SPL and Token-2022 raw balances are exact; a different mint or malformed token state is rejected', () => {
  const account = PublicKey.unique().toBase58(), bytes = Buffer.alloc(165);
  bytes.set(USDC.toBytes(), 0); bytes.set(PublicKey.unique().toBytes(), 32);
  bytes.writeBigUInt64LE(9007199254740993n, 64); bytes[108] = 1;
  for (const owner of [TOKEN.toBase58(), 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
    const info: AccountInfo = { address: account, owner, dataB64: bytes.toString('base64'), executable: false, lamports: '2039280', slot: 1 };
    assert.equal(balance(info, { account, asset: usdc }), 9007199254740993n);
    assert.throws(() => balance(info, { account, asset: { ...usdc, mint: PublicKey.unique().toBase58() } }), /asset differs/);
    assert.throws(() => balance({ ...info, dataB64: 'AA==' }, { account, asset: usdc }));
  }
  assert.equal(balance(null, { account, asset: usdc }), 0n);
});

// Signing-path review QA-03a: a proposal with no balance to check must not ask for a verified read of nothing.
test('a memo-only proposal simulates without an empty verified read, as vault and as the real execute', async () => {
  const svm = makeSvm(), squad = setupMultisig(svm);
  const memo = new TransactionInstruction({ programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), data: Buffer.from('payroll'),
    keys: [{ pubkey: squad.vaultPda, isSigner: true, isWritable: false }] });
  const transaction = createVaultTransaction(svm, squad, [memo]);
  const action: DecodedAction = { kind: 'memo', detail: 'payroll' };
  const rpc = localRpc(svm);
  const input = { vault: squad.vaultPda.toBase58(), feePayer: squad.member.publicKey.toBase58(),
    message: stored(svm, transaction.transactionPda), actions: [action], read: readEvidence([transaction.transactionPda.toBase58()], Number(svm.getClock().slot)) };
  const inner = await simulateInnerAsVault(rpc, input);
  assert.equal(inner.verdict, 'confirmed', inner.error);
  assert.deepEqual(inner.diffs, []);
  requireSuccess(propose(svm, squad)); requireSuccess(approve(svm, squad));
  const executed = await simulateExecute(rpc, { actions: input.actions, transaction: await preparedExecute(svm, squad),
    read: readEvidence([transaction.transactionPda.toBase58(), transaction.proposalPda.toBase58()], Number(svm.getClock().slot)) });
  assert.equal(executed.verdict, 'confirmed', executed.error);
});
