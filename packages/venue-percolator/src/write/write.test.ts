import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ComputeBudgetProgram, Keypair, PublicKey } from '@solana/web3.js';
import type { Connection } from '@solana/web3.js';
import * as multisig from '@sqds/multisig';
import type { InnerPlan, VaultTxRef } from '@opensquadron/contracts';
import { InnerPlanSchema, IxSchema } from '@opensquadron/contracts';
import { advance, approve, createVaultTransaction, execute, fundVaultUsdc, propose, requireSuccess, runVaultTx, sendV0, shimConnection, tokenAmount } from '@opensquadron/testkit';
import percolatorVectors from '@opensquadron/vectors/out/decode-percolator/ix.json' with { type: 'json' };
import percolatorVen04 from '@opensquadron/vectors/out/decode-percolator/ven04.json' with { type: 'json' };
import { createPercolatorReader } from '../read/index.ts';
import { buildClose, buildExit, buildOpen, buildOuterPrelude, buildSettleCrank, createPercolatorWrite } from './builders.ts';
import { bilateralDecoder, decode, decodePercolatorInstruction, decodeRefreshLeg, explainError, parsePercolatorPortfolioOwner } from './decode.ts';
import type { PercolatorDecodeContext } from './decode.ts';
import { ownedPortfolios, PercolatorWriteError, portfolio } from './state.ts';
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
  assert.equal(exit.instructions.length, 1);
  assert.deepEqual(exit.actions[0], { kind: 'perp.account', venue: 'percolator', op: 'close', account, rentRecipient: e.vault });
  await runVaultTx(r.svm, r.squad, instructions(exit)); assert.equal(r.svm.getAccount(key), null);
});

test('reader.quote() passes directly to buildOpen() with unified 1-atom inward rounding and non-empty ownedPortfolios readVerified', async () => {
  const r = rig(), e = environment(r.squad);
  const reader = createPercolatorReader();
  const seenReads: string[][] = [];
  const origVerified = r.c.rpc.readVerified.bind(r.c.rpc);
  r.c.rpc.readVerified = async (addresses, opts) => {
    seenReads.push([...addresses]);
    return origVerified(addresses, opts);
  };
  // Vault has 0 existing portfolios: ownedPortfolios must still pass [DEX, vault] to readVerified, never [].
  assert.deepEqual(await ownedPortfolios(r.c, e.vault), []);
  assert.ok(seenReads.every(batch => batch.length > 0), 'readVerified must never be called with []');
  assert.deepEqual(seenReads[0], [DEX, e.vault]);

  // Live snapshot quote passes directly into buildOpen without any 1-atom tightening workaround.
  const q = await reader.quote(r.c, { symbol: 'BTC', side: 'short', notionalUsd: '5', collateralUsd: '3', maxSlippageBps: 200 });
  const plan = await buildOpen(r.c, q, e);
  InnerPlanSchema.parse(plan);
  assert.equal(plan.instructions.length, 4);
  assert.ok(seenReads.every(batch => batch.length > 0));
});

test('losing-leg RefreshLeg crank funds realizedPool on a ramping market so unsettled winner posPnl settles before exit', async () => {
  const r = rig(), btcKey = new PublicKey(MARKETS.BTC.address);
  // Create vault portfolio + solvent losing long portfolio + bankrupt losing long portfolio.
  const e = environment(r.squad), vaultPfl = e.ephemeralSigners[0]!;
  const open = await buildOpen(r.c, quote(r.svm, '3'), e);
  await runVaultTx(r.svm, r.squad, instructions({ ...open, instructions: open.instructions.slice(0, 3) }), { ephemeralSigners: 1 });
  r.remember(open);

  const mkPortfolio = (depositUsdc: bigint) => {
    const owner = Keypair.generate(), pfl = Keypair.generate();
    r.svm.airdrop(owner.publicKey, 1_000_000_000n);
    fundVaultUsdc(r.svm, { ...r.squad, vaultPda: owner.publicKey }, depositUsdc);
    const addr = pfl.publicKey.toBase58(), ownerAddr = owner.publicKey.toBase58();
    requireSuccess(sendV0(r.svm, owner, [owner, pfl], [
      toSdk(createAccount(addr, ownerAddr, r.svm.minimumBalanceForRentExemption(976))),
      toSdk(init(addr, ownerAddr)),
      toSdk(collateral(addr, ownerAddr, depositUsdc, true)),
    ], 'create portfolio'));
    advance(r.svm);
    r.known.add(addr);
    return { owner, pfl, addr, ownerAddr };
  };
  const solventLoser = mkPortfolio(4_000_000n);
  const bankruptLoser = mkPortfolio(800_000n);
  const counterparty = mkPortfolio(4_000_000n);

  // Open a real bilateral long on solventLoser and bankruptLoser against counterparty so on-chain OI/basis are valid.
  const btcMark = r.svm.getAccount(btcKey)!.data.readBigUInt64LE(112);
  const openLong = (loser: ReturnType<typeof mkPortfolio>, qty: bigint, refreshCp = false) => {
    const tradeIx = bilateralTrade(loser.addr, loser.ownerAddr, counterparty.addr, counterparty.ownerAddr, 'BTC', true, 0, qty, btcMark);
    requireSuccess(sendV0(r.svm, loser.owner, [loser.owner, counterparty.owner], [
      ...(refreshCp ? [toSdk(refresh(MARKETS.BTC.address, counterparty.addr))] : []),
      toSdk(refresh(MARKETS.BTC.address, LP)),
      toSdk(tradeIx),
    ], 'open losing long'));
    advance(r.svm);
  };
  openLong(solventLoser, 100n, false);
  openLong(bankruptLoser, 100n, true);

  // Put BTC market into a ramping-market winner-PnL deficit:
  // - drop kLong by $10,000 -> 100 atoms loses 1,000,000 raw USDC:
  //   solventLoser (4,000,000 capital) is solvent; bankruptLoser (800,000 capital) would revert RefreshLeg with 107!
  // - set realizedPool = 0 and totalPosPnl = 20_000n, and put a flat leg with posPnl = 20_000n on vaultPfl.
  const mkt = r.svm.getAccount(btcKey)!;
  const kLongBefore = mkt.data.readBigUInt64LE(304);
  const kDrop = 10_000_000_000n;
  mkt.data.writeBigUInt64LE(kLongBefore - kDrop, 304);
  mkt.data.writeBigUInt64LE(0n, 216); // realizedPool = 0
  mkt.data.writeBigUInt64LE(20_000n, 240); // totalPosPnl = 20_000
  r.svm.setAccount(btcKey, mkt);

  const vp = r.svm.getAccount(new PublicKey(vaultPfl))!;
  const capBefore = vp.data.readBigUInt64LE(88);
  vp.data.writeUInt32LE(1, 4); // legCount = 1
  vp.data[144] = 1; // active
  vp.data[145] = 0; // FLAT
  vp.data.writeBigUInt64LE(mkt.data.readBigUInt64LE(8), 144 + 8); // marketId
  btcKey.toBuffer().copy(vp.data, 144 + 16);
  vp.data.writeBigUInt64LE(0n, 144 + 48); // rawBasis = 0
  vp.data.writeBigUInt64LE(20_000n, 144 + 64); // posPnl = 20_000
  r.svm.setAccount(new PublicKey(vaultPfl), vp);

  // Before crank: buildExit refuses unsettledCapital.
  await assert.rejects(buildExit(r.c, e.vault, environment(r.squad)), (err: unknown) => err instanceof PercolatorWriteError && err.reason === 'unsettledCapital');

  // buildSettleCrank picks solventLoser (skipping bankruptLoser!) BEFORE vaultPfl.
  const crank = await buildSettleCrank(r.c, vaultPfl);
  assert.deepEqual(
    crank.instructions.map(ix => ix.keys[2]!.pubkey),
    [solventLoser.addr, vaultPfl],
  );
  // buildOuterPrelude for a withdraw/close action emits the exact same crank order.
  const exitPrelude = await buildOuterPrelude(r.c, {
    multisig: e.multisig,
    transactionIndex: '9',
    actions: [{ kind: 'perp.account', venue: 'percolator', op: 'close', account: vaultPfl }],
  });
  assert.deepEqual(exitPrelude.instructions, crank.instructions);

  // Execute the permissionless crank on LiteSVM: loser settles into realizedPool, winner posPnl realizes into capital, legCount -> 0!
  requireSuccess(sendV0(r.svm, r.squad.member, [r.squad.member], crank.instructions.map(toSdk), 'run losing-leg settle crank'));
  advance(r.svm);

  const vpAfter = r.svm.getAccount(new PublicKey(vaultPfl))!;
  assert.equal(vpAfter.data.readUInt32LE(4), 0, 'flat leg cleared after crank');
  assert.equal(vpAfter.data.readBigUInt64LE(88), capBefore + 20_000n, 'winner posPnl realized into capital');

  // Now buildExit succeeds and closes the portfolio cleanly!
  const exit = await buildExit(r.c, e.vault, environment(r.squad));
  await runVaultTx(r.svm, r.squad, instructions(exit));
  assert.equal(r.svm.getAccount(new PublicKey(vaultPfl)), null);
});

test('buildOuterPrelude prepends losing-leg RefreshLeg crank on perp.close when unsettled gain exceeds realizedPool', async () => {
  const r = rig(), btcKey = new PublicKey(MARKETS.BTC.address);
  const mkPortfolio = (depositUsdc: bigint) => {
    const owner = Keypair.generate(), pfl = Keypair.generate();
    r.svm.airdrop(owner.publicKey, 1_000_000_000n);
    fundVaultUsdc(r.svm, { ...r.squad, vaultPda: owner.publicKey }, depositUsdc);
    const addr = pfl.publicKey.toBase58(), ownerAddr = owner.publicKey.toBase58();
    requireSuccess(sendV0(r.svm, owner, [owner, pfl], [
      toSdk(createAccount(addr, ownerAddr, r.svm.minimumBalanceForRentExemption(976))),
      toSdk(init(addr, ownerAddr)),
      toSdk(collateral(addr, ownerAddr, depositUsdc, true)),
    ], 'create portfolio'));
    advance(r.svm);
    r.known.add(addr);
    return { owner, pfl, addr, ownerAddr };
  };
  const cp = mkPortfolio(3_000_000n);
  const externalLoser = mkPortfolio(4_000_000n);
  const otherCp = mkPortfolio(4_000_000n);
  const btcMark = r.svm.getAccount(btcKey)!.data.readBigUInt64LE(112);
  requireSuccess(sendV0(r.svm, externalLoser.owner, [externalLoser.owner, otherCp.owner], [
    toSdk(refresh(MARKETS.BTC.address, LP)),
    toSdk(bilateralTrade(externalLoser.addr, externalLoser.ownerAddr, otherCp.addr, otherCp.ownerAddr, 'BTC', true, 0, 200n, btcMark)),
  ], 'open external losing long'));
  advance(r.svm);

  // Open vault short bilaterally against cp.
  const venue = createPercolatorWrite({ bilateral: { portfolio: cp.addr, owner: cp.ownerAddr } });
  const e = environment(r.squad), vaultPfl = e.ephemeralSigners[0]!;
  const open = await venue.buildOpen(r.c, quote(r.svm, '3'), e);
  createVaultTransaction(r.svm, r.squad, instructions(open), { ephemeralSigners: open.ephemeralSigners });
  requireSuccess(propose(r.svm, r.squad)); requireSuccess(approve(r.svm, r.squad));
  const openPre = await venue.buildOuterPrelude(r.c, ref(open, e.multisig));
  const { instruction: execIx } = await multisig.instructions.vaultTransactionExecute({
    connection: shimConnection(r.svm) as Connection, multisigPda: r.squad.multisigPda, transactionIndex: r.squad.index, member: r.squad.member.publicKey,
  });
  requireSuccess(sendV0(r.svm, r.squad.member, [r.squad.member, cp.owner], [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), ...openPre.instructions.map(toSdk), execIx,
  ], 'open vault short'));
  advance(r.svm);
  r.remember(open);

  // Move BTC kShort up (vault short wins +500_000) and kLong down (longs lose), with realizedPool = 0 and existing totalPosPnl = 1_000_000
  // so cp alone (100 atoms loss = 500_000) cannot cover 1_500_000 totalPosPnl -> buildOuterPrelude must also crank externalLoser!
  const mkt = r.svm.getAccount(btcKey)!;
  mkt.data.writeBigUInt64LE(mkt.data.readBigUInt64LE(304) - 5_000_000_000n, 304); // kLong - 5000 -> externalLoser (200) loses 1_000_000, cp (100) loses 500_000
  mkt.data.writeBigUInt64LE(mkt.data.readBigUInt64LE(312) + 5_000_000_000n, 312); // kShort + 5000 -> vault short (100) gains 500_000
  mkt.data.writeBigUInt64LE(0n, 216); // realizedPool = 0
  mkt.data.writeBigUInt64LE(1_000_000n, 240); // existing totalPosPnl = 1_000_000
  r.svm.setAccount(btcKey, mkt);

  const close = await venue.buildClose(r.c, position(r.svm, vaultPfl, e.vault), '1', 200, environment(r.squad));
  const closePre = await venue.buildOuterPrelude(r.c, ref(close, e.multisig));
  const refreshedPortfolios = closePre.instructions.map(ix => ix.keys[2]!.pubkey);
  assert.ok(refreshedPortfolios.includes(cp.addr), 'counterparty refreshed');
  assert.ok(refreshedPortfolios.includes(externalLoser.addr), 'external solvent losing leg cranked when unsettled profit exceeds realizedPool');
});

interface PercolatorVectorContext {
  vault?: string;
  portfolioOwners?: Record<string, string | undefined>;
  squadronKeys?: string[];
  requireVerifiedOwners?: boolean;
}

const toPercolatorContext = (ctx?: PercolatorVectorContext): PercolatorDecodeContext => {
  if (!ctx) return {};
  const owners = ctx.portfolioOwners
    ? new Map(Object.entries(ctx.portfolioOwners).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  return {
    ...(ctx.vault !== undefined ? { vault: ctx.vault } : {}),
    ...(owners !== undefined ? { percolatorPortfolioOwners: owners } : {}),
    ...(ctx.squadronKeys !== undefined ? { squadronKeys: new Set(ctx.squadronKeys) } : {}),
    ...(ctx.requireVerifiedOwners !== undefined ? { requireVerifiedPortfolioOwners: ctx.requireVerifiedOwners } : {}),
  };
};

test('venue-percolator decodePercolatorInstruction, bilateralDecoder and decodeRefreshLeg match all 33 CLI and 15 ven04 vectors', () => {
  assert.equal(percolatorVectors.cases.length, 33);
  for (const c of percolatorVectors.cases) {
    const ix = IxSchema.parse(c.input);
    const res = decodePercolatorInstruction(ix, toPercolatorContext(c.context));
    assert.deepEqual(res.actions, [c.expected], c.name);
    assert.deepEqual(res.flags, c.expectedFlags as unknown, c.name);
    if (c.parameters.op === 10) assert.ok(decodeRefreshLeg(ix), c.name);
  }
  for (const c of percolatorVen04.cases) {
    const ix = IxSchema.parse(c.input);
    const res = decodePercolatorInstruction(ix, toPercolatorContext(c.context));
    assert.deepEqual(res.actions, [c.expected], c.name);
    assert.deepEqual(res.flags, c.expectedFlags as unknown, c.name);
    if (c.expectedRefresh) assert.deepEqual(decodeRefreshLeg(ix), c.expectedRefresh, c.name);
  }
  const cp = percolatorVen04.context.counterpartyPortfolio;
  const openCase = percolatorVen04.cases.find(c => c.name === 'ven04_vt_open_bilateral_short')!;
  const openIx = IxSchema.parse(openCase.input);
  // Context-free decode() fails closed on bilateral op-11 (no default side, no heuristic).
  assert.equal(decode(openIx)?.kind, 'unknown');
  assert.equal(decodePercolatorInstruction(openIx, {}).flags[0]?.evidence.reason, 'bilateralNoVault');
  // Context-free decode() refuses close to a third-party rent recipient.
  const closeOther = IxSchema.parse(percolatorVectors.cases.find(c => c.name === 'close_to_other_recipient')!.input);
  assert.equal(decode(closeOther)?.kind, 'unknown');
  // Bound counterparty decoder resolves the vault side and includes counterparty.
  assert.deepEqual(bilateralDecoder(cp)(openIx), openCase.expected);
  assert.deepEqual(bilateralDecoder(cp, toPercolatorContext(openCase.context))(openIx), openCase.expected);

  // parsePercolatorPortfolioOwner validates program/magic/dex/owner.
  const owner = Keypair.generate().publicKey;
  const buf = new Uint8Array(976);
  new DataView(buf.buffer).setUint32(0, 0x4f4c4650, true);
  buf.set(new PublicKey(DEX).toBytes(), 24);
  buf.set(owner.toBytes(), 56);
  assert.equal(parsePercolatorPortfolioOwner(CORE, false, buf), owner.toBase58());
  assert.equal(parsePercolatorPortfolioOwner(CORE, true, buf), null);
});
