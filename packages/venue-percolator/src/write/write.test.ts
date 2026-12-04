import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ComputeBudgetProgram, Keypair, PublicKey } from '@solana/web3.js';
import type { Connection } from '@solana/web3.js';
import * as multisig from '@sqds/multisig';
import type { InnerPlan, VaultTxRef } from '@opensquadron/contracts';
import { InnerPlanSchema } from '@opensquadron/contracts';
import { advance, approve, createVaultTransaction, execute, fundVaultUsdc, propose, requireSuccess, runVaultTx, sendV0, shimConnection, tokenAmount } from '@opensquadron/testkit';
import { buildClose, buildExit, buildOpen, buildOuterPrelude, createPercolatorWrite } from './builders.ts';
import { decode, explainError } from './decode.ts';
import { PercolatorWriteError, portfolio } from './state.ts';
import { CORE, DEX, LP, MARKETS, atoms, bilateralTrade, createAccount, decimal, init, collateral, refresh } from './wire.ts';
import { environment, instructions, position, quote, rig, toSdk } from './test-support.ts';

const ref = (p: InnerPlan, multisig: string): VaultTxRef => ({ multisig, transactionIndex: '1', actions: p.actions });
test('VEN-04 acceptance: snapshot open, close 600, local ADL control close, settled exit and collateral cap', async context => {
  const r = rig(), e = environment(r.squad), account = e.ephemeralSigners[0]!;
  await assert.rejects(buildOpen(r.c, quote(r.svm, '6'), e), (err: unknown) => err instanceof PercolatorWriteError && err.reason === 'collateralCap');
  const open = await buildOpen(r.c, quote(r.svm), e); InnerPlanSchema.parse(open);
  assert.equal(open.ephemeralSigners, 1); assert.equal(open.instructions.length, 4);
  assert.deepEqual(open.actions, open.instructions.map(decode));
  const pre = await buildOuterPrelude(r.c, ref(open, e.multisig));
  assert.ok(pre.instructions.some(i => i.keys[1]?.pubkey === MARKETS.BTC.address && i.keys[2]?.pubkey === LP), 'LP traded leg is mandatory');
  const opened = await runVaultTx(r.svm, r.squad, instructions(open), { ephemeralSigners: open.ephemeralSigners, outerPre: () => pre.instructions.map(toSdk) }); r.remember(open);
  const read = () => portfolio({ address: account, owner: CORE, dataB64: r.svm.getAccount(new PublicKey(account))!.data.toString('base64'), lamports: '1', executable: false, slot: 0 });
  assert.equal(read().owner, e.vault); assert.equal(read().legs[0]!.side, 2);
  assert.equal(tokenAmount(r.svm, r.ata), 2_000_000n);
  await assert.rejects(buildExit(r.c, e.vault, environment(r.squad)), (err: unknown) => err instanceof PercolatorWriteError && err.reason === 'openLeg');
  await assert.rejects(buildOpen(r.c, quote(r.svm, '3'), environment(r.squad)), (err: unknown) => err instanceof PercolatorWriteError && err.reason === 'collateralCap');
  const close = await buildClose(r.c, position(r.svm, account, e.vault), '1', 200, environment(r.squad));
  createVaultTransaction(r.svm, r.squad, instructions(close)); requireSuccess(propose(r.svm, r.squad)); requireSuccess(approve(r.svm, r.squad));
  const closePre = await buildOuterPrelude(r.c, ref(close, e.multisig));
  const before = r.svm.getAccount(new PublicKey(account))!.data;
  const refused = await execute(r.svm, r.squad, { outerPre: () => closePre.instructions.map(toSdk) });
  assert.equal(refused.ok, false); assert.ok(refused.logs.some(l => /custom program error: 0x258/.test(l)), '600 from the matcher');
  assert.deepEqual(r.svm.getAccount(new PublicKey(account))!.data, before, 'refused close rolls back');
  // Control: retry the same approved close and same prelude; only adlShort changes locally.
  const btc = r.svm.getAccount(new PublicKey(MARKETS.BTC.address))!;
  btc.data.writeBigUInt64LE(1_000_000_000n, 296); r.svm.setAccount(new PublicKey(MARKETS.BTC.address), btc);
  const closed = requireSuccess(await execute(r.svm, r.squad, { outerPre: () => closePre.instructions.map(toSdk) }));
  assert.equal(read().legs.length, 0);
  const capital = read().capital;
  const exit = await buildExit(r.c, e.vault, environment(r.squad));
  assert.equal(Buffer.from(exit.instructions[0]!.dataB64, 'base64').readBigUInt64LE(1), capital);
  assert.deepEqual((await buildOuterPrelude(r.c, ref(exit, e.multisig))).instructions, []);
  const exited = await runVaultTx(r.svm, r.squad, instructions(exit));
  assert.equal(r.svm.getAccount(new PublicKey(account)), null);
  assert.equal(tokenAmount(r.svm, r.ata), 2_000_000n + capital);
  assert.ok(tokenAmount(r.svm, r.ata)! > 4_950_000n);
  context.diagnostic(`VEN04_PROOF ${JSON.stringify({ instrument: 'LiteSVM mainnet program bytes, invocation logs and account readback', open: opened.steps.execute.ok,
    closeSnapshotCode: 600, closePatched: closed.ok, exit: exited.steps.execute.ok, ownerMatchesVault: true, portfolioClosed: true,
    vaultUsdc: tokenAmount(r.svm, r.ata)!.toString(), capitalWithdrawn: capital.toString(), openDepth: opened.steps.execute.maxDepth,
    executeBytes: [opened.steps.execute.size, closed.size, exited.steps.execute.size] })}`);
});

test('all signing reads stop on endpoint mismatch, and malformed ephemeral identities stop before build', async () => {
  const r = rig(), original = r.c.rpc.readVerified.bind(r.c.rpc);
  r.c.rpc.readVerified = async addresses => { const result = await original(addresses); result.read.match = false; return result; };
  await assert.rejects(buildOpen(r.c, quote(r.svm), environment(r.squad)), (e: unknown) => e instanceof PercolatorWriteError && e.reason === 'endpointMismatch');
  r.c.rpc.readVerified = async addresses => { const result = await original(addresses); result.read.endpoints = ['local://left', 'local://left']; return result; };
  await assert.rejects(buildOpen(r.c, quote(r.svm), environment(r.squad)), /Independent RPC/);
  r.c.rpc.readVerified = original;
  await assert.rejects(buildOpen(r.c, quote(r.svm), { ...environment(r.squad), ephemeralSigners: [DEX] }), /ephemeral signer/);
  await assert.rejects(buildOpen(r.c, quote(r.svm), { ...environment(r.squad), transactionPda: DEX }), /PDA mismatch/);
});

test('exact amounts preserve u64 boundaries and refuse precision loss', () => {
  assert.equal(atoms('5.000000'), 5_000_000n);
  assert.equal(atoms('9007199254.740993'), 9_007_199_254_740_993n);
  assert.equal(decimal(9_007_199_254_740_993n), '9007199254.740993');
  assert.throws(() => atoms('0.0000001'), /six decimal/);
  assert.throws(() => atoms('-1'));
});

test('decode never throws, rejects damaged account metas and preserves NETTED semantics as unknown', async () => {
  const r = rig(), open = await buildOpen(r.c, quote(r.svm), environment(r.squad));
  assert.equal(decode(open.instructions[3]!)?.kind, 'unknown');
  for (const i of open.instructions) assert.ok(decode(i));
  const deposit = structuredClone(open.instructions[2]!); deposit.keys[2]!.isSigner = false;
  assert.equal(decode(deposit)?.kind, 'unknown');
  assert.equal(decode({ programId: CORE, keys: [], dataB64: '!' }), null);
  for (let n = 0; n < 64; n++) assert.doesNotThrow(() => decode({ programId: CORE, keys: [], dataB64: Buffer.alloc(n, 255).toString('base64') }));
  assert.equal(explainError(600), 'venueRefusesFill');
  for (const code of [300, 604, 122, 606]) assert.equal(explainError(code), 'staleOracle');
  assert.equal(explainError(130), 'priceBandPassed'); assert.equal(explainError(9999), null);
});

async function bilateralRun(context: TestContext, frozenControl = false) {
  const r = rig(), cp = Keypair.generate(), cpPortfolio = Keypair.generate();
  const cpAta = fundVaultUsdc(r.svm, { ...r.squad, vaultPda: cp.publicKey }, 3_000_000n);
  const cpAddress = cpPortfolio.publicKey.toBase58(), cpOwner = cp.publicKey.toBase58(); r.known.add(cpAddress);
  requireSuccess(sendV0(r.svm, cp, [cp, cpPortfolio], [
    toSdk(createAccount(cpAddress, cpOwner, r.svm.minimumBalanceForRentExemption(976))),
    toSdk(init(cpAddress, cpOwner)), toSdk(collateral(cpAddress, cpOwner, 3_000_000n, true)),
  ], 'local counterparty setup')); advance(r.svm);
  const venue = createPercolatorWrite({ bilateral: { portfolio: cpAddress, owner: cpOwner } });
  const e = environment(r.squad), account = e.ephemeralSigners[0]!;
  const open = await venue.buildOpen(r.c, quote(r.svm), e);
  const action = open.actions.at(-1)!;
  assert.equal(action.kind, 'perp.open');
  if (action.kind === 'perp.open') { assert.equal(action.account, account); assert.equal(action.side, 'short'); }
  assert.deepEqual(open.actions, open.instructions.map(venue.decode));
  const run = async (p: InnerPlan) => {
    createVaultTransaction(r.svm, r.squad, instructions(p), { ephemeralSigners: p.ephemeralSigners });
    requireSuccess(propose(r.svm, r.squad)); requireSuccess(approve(r.svm, r.squad));
    const pre = await venue.buildOuterPrelude(r.c, ref(p, e.multisig));
    const { instruction } = await multisig.instructions.vaultTransactionExecute({ connection: shimConnection(r.svm) as Connection,
      multisigPda: r.squad.multisigPda, transactionIndex: r.squad.index, member: r.squad.member.publicKey });
    assert.ok(instruction.keys.some(k => k.pubkey.equals(cp.publicKey) && k.isSigner));
    const result = requireSuccess(sendV0(r.svm, r.squad.member, [r.squad.member, cp], [ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), ...pre.instructions.map(toSdk), instruction], 'bilateral execute'));
    assert.equal(result.calls.some(c => c.program === 'D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7'), false);
    advance(r.svm); return result;
  };
  const opened = await run(open); r.remember(open);
  const frozenCloseIx = bilateralTrade(account, e.vault, cpAddress, cpOwner, 'BTC', false, 1, 100n,
    r.svm.getAccount(new PublicKey(MARKETS.BTC.address))!.data.readBigUInt64LE(112));
  const close = frozenControl ? { vaultIndex: 0, instructions: [frozenCloseIx], lookupTables: [], ephemeralSigners: 0, actions: [venue.decode(frozenCloseIx)!] }
    : await venue.buildClose(r.c, position(r.svm, account, e.vault), '1', 200, environment(r.squad));
  assert.equal(close.actions[0]!.kind, 'perp.close');
  const closed = await run(close);
  // Mode CLOSE can leave a flat leg with unrealized capital; settle permissionlessly before the exit proposal.
  const a = r.svm.getAccount(new PublicKey(account))!;
  if (a.data.readUInt32LE(4) !== 0) {
    requireSuccess(sendV0(r.svm, r.squad.member, [r.squad.member], [toSdk(refresh(MARKETS.BTC.address, account))], 'settle flat leg')); advance(r.svm);
  }
  const exit = await venue.buildExit!(r.c, e.vault, environment(r.squad));
  await runVaultTx(r.svm, r.squad, instructions(exit));
  assert.equal(r.svm.getAccount(new PublicKey(account)), null);
  assert.ok(tokenAmount(r.svm, r.ata)! > 4_950_000n);
  context.diagnostic(`VEN04_BILATERAL ${JSON.stringify({ instrument: 'LiteSVM Squads execute and portfolio readback', independentCounterpartySigner: true,
    open: opened.ok, close: closed.ok, vaultPortfolioClosed: true, matcherInvoked: false, executeBytes: [opened.size, closed.size], cpUsdc: tokenAmount(r.svm, cpAta)!.toString() })}`);
}
test('frozen bilateral control: signed 100-atom close from the measured driver', async context => bilateralRun(context, true));
test('bilateral proof opens, closes and exits through Squads with an independent counterparty signer', async context => bilateralRun(context));

test('later open deposits and trades without another signer; the prelude refreshes other open legs', async () => {
  const r = rig(), e = environment(r.squad), first = await buildOpen(r.c, quote(r.svm, '1'), e);
  const pre = await buildOuterPrelude(r.c, ref(first, e.multisig));
  await runVaultTx(r.svm, r.squad, instructions(first), { ephemeralSigners: 1, outerPre: () => pre.instructions.map(toSdk) }); r.remember(first);
  const later = await buildOpen(r.c, quote(r.svm, '1'), environment(r.squad));
  assert.equal(later.ephemeralSigners, 0); assert.equal(later.instructions.length, 2);
  assert.equal(later.instructions[0]!.keys[1]!.pubkey, e.ephemeralSigners[0]);
  // Add a second recorded-layout leg solely to test execute-time enumeration and deduplication.
  const account = r.svm.getAccount(new PublicKey(e.ephemeralSigners[0]!))!;
  account.data.copy(account.data, 248, 144, 248);
  new PublicKey(MARKETS.ETH.address).toBuffer().copy(account.data, 248 + 16);
  account.data.writeUInt32LE(2, 4); r.svm.setAccount(new PublicKey(e.ephemeralSigners[0]!), account);
  const outer = await buildOuterPrelude(r.c, { ...ref(later, e.multisig), actions: [...later.actions, ...later.actions] });
  assert.equal(outer.instructions.filter(i => i.keys[1]!.pubkey === MARKETS.ETH.address && i.keys[2]!.pubkey === e.ephemeralSigners[0]).length, 1);
  assert.equal(outer.instructions.filter(i => i.keys[1]!.pubkey === MARKETS.BTC.address && i.keys[2]!.pubkey === LP).length, 1);
});

test('exit refuses unsettled flat state and closes zero capital without a withdrawal', async () => {
  const r = rig(), e = environment(r.squad), open = await buildOpen(r.c, quote(r.svm), e), account = e.ephemeralSigners[0]!;
  await runVaultTx(r.svm, r.squad, instructions({ ...open, instructions: open.instructions.slice(0, 2) }), { ephemeralSigners: 1 }); r.remember(open);
  const key = new PublicKey(account), a = r.svm.getAccount(key)!;
  a.data.writeUInt32LE(1, 4); a.data[144] = 1;
  new PublicKey(MARKETS.BTC.address).toBuffer().copy(a.data, 160);
  a.data.writeBigUInt64LE(1n, 208); r.svm.setAccount(key, a);
  await assert.rejects(buildExit(r.c, e.vault, environment(r.squad)), (err: unknown) => err instanceof PercolatorWriteError && err.reason === 'unsettledCapital');
  a.data.fill(0, 144, 248); a.data.writeUInt32LE(0, 4); r.svm.setAccount(key, a);
  const exit = await buildExit(r.c, e.vault, environment(r.squad));
  assert.equal(exit.instructions.length, 1); assert.equal(exit.actions[0]!.kind, 'perp.account');
  await runVaultTx(r.svm, r.squad, instructions(exit)); assert.equal(r.svm.getAccount(key), null);
});
