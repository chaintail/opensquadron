import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import type { AccountInfo } from '@opensquadron/contracts';
import { advance, requireSuccess, sendV0 } from '@opensquadron/testkit';
import round from './round.json' with { type: 'json' };
import { createStatus, PERCOLATOR_MARKETS_CLOSED } from './status.ts';
import { createPercolatorWrite } from './builders.ts';
import { programData } from './state.ts';
import { LOADER, LP, MARKETS, PROGRAM_SLOTS, createAccount, init, u64 } from './wire.ts';
import { rig, toSdk } from './test-support.ts';

function statusRig() {
  const r = rig(), metadata = new Map<string, AccountInfo>(), read = r.c.rpc.getAccount;
  for (const [program, slot] of Object.entries(PROGRAM_SLOTS)) {
    const dataAddress = programData(program), p = Buffer.alloc(36), pd = Buffer.alloc(45);
    p.writeUInt32LE(2); new PublicKey(dataAddress).toBuffer().copy(p, 4);
    pd.writeUInt32LE(3); u64(slot).copy(pd, 4);
    for (const [address, b, executable] of [[program, p, true], [dataAddress, pd, false]] as const) metadata.set(address, {
      address, owner: LOADER, lamports: '1', dataB64: b.toString('base64'), executable, slot: 477340480,
    });
  }
  r.c.rpc.getAccounts = async addresses => Promise.all(addresses.map(a => metadata.get(a) ?? read(a)));
  const healthy = () => {
    for (const m of Object.values(MARKETS)) {
      const account = r.svm.getAccount(new PublicKey(m.address))!;
      account.data.writeBigUInt64LE(1_000_000_000n, 288); account.data.writeBigUInt64LE(1_000_000_000n, 296);
      account.data.writeBigUInt64LE(0n, 152); r.svm.setAccount(new PublicKey(m.address), account);
    }
  };
  return { ...r, metadata, healthy };
}
test('status reports the snapshot close refusal and only enables a healthy pinned deployment', async () => {
  const r = statusRig(), check = createStatus();
  const blocked = await check(r.c); assert.equal(blocked.closePath, false); assert.equal(blocked.tradable, false);
  r.healthy(); const healthy = await check(r.c); assert.equal(healthy.ok, true); assert.equal(healthy.closePath, true); assert.equal(healthy.tradable, true);
  const changed = structuredClone(round); changed.round = 5;
  assert.equal((await createStatus(changed)(r.c)).tradable, false);
  const program = Object.keys(PROGRAM_SLOTS)[0]!, pd = r.metadata.get(programData(program))!;
  const data = Buffer.from(pd.dataB64, 'base64'); data.writeBigUInt64LE(1n, 4); pd.dataB64 = data.toString('base64');
  assert.ok((await check(r.c)).reasons.includes('Program deployment changed'));
});
test('two stale feed reads disable trading; a refreshed second read recovers', async () => {
  const r = statusRig(); r.healthy();
  r.c.now += 120000;
  const stale = await createStatus()(r.c); assert.equal(stale.tradable, false); assert.ok(stale.reasons.some(s => s.includes('two reads')));
  const getAccounts = r.c.rpc.getAccounts; let feedReads = 0;
  r.c.rpc.getAccounts = async addresses => {
    const accounts = await getAccounts(addresses);
    if (addresses.length === 2 && addresses[0] === MARKETS.BTC.feed && ++feedReads === 2) return accounts.map(a => {
      const data = Buffer.from(a!.dataB64, 'base64'); data.writeBigInt64LE(BigInt(r.c.now / 1000), 93); return { ...a!, dataB64: data.toString('base64') };
    });
    return accounts;
  };
  assert.equal((await createStatus()(r.c)).tradable, true); assert.equal(feedReads, 2);
});
test('bilateral status reads counterparty and market state on chain plus optional G-P1 gate file', async () => {
  const r = statusRig();
  const cpOwner = Keypair.generate(), cpPortfolio = Keypair.generate();
  r.svm.airdrop(cpOwner.publicKey, 1_000_000_000n);
  requireSuccess(sendV0(r.svm, cpOwner, [cpOwner, cpPortfolio], [
    toSdk(createAccount(cpPortfolio.publicKey.toBase58(), cpOwner.publicKey.toBase58(), r.svm.minimumBalanceForRentExemption(976))),
    toSdk(init(cpPortfolio.publicKey.toBase58(), cpOwner.publicKey.toBase58())),
  ], 'init unbound bilateral counterparty'));
  advance(r.svm);

  // On the ramping mainnet snapshot AMM closePath is false, but bilateral with a valid unbound counterparty is live.
  assert.equal((await createStatus()(r.c)).closePath, false);
  const bilateral = { portfolio: cpPortfolio.publicKey.toBase58(), owner: cpOwner.publicKey.toBase58() };
  const live = await createPercolatorWrite({ bilateral }).status(r.c);
  assert.equal(live.ok, true);
  assert.equal(live.closePath, true);
  assert.equal(live.tradable, true);
  assert.deepEqual(live.reasons, []);

  // Bound LP portfolio or wrong owner fails closed.
  const bound = await createPercolatorWrite({ bilateral: { portfolio: round.ammVault.lpPortfolio, owner: round.dex } }).status(r.c);
  assert.equal(bound.closePath, false);
  assert.equal(bound.tradable, false);
  const wrongOwner = await createPercolatorWrite({ bilateral: { portfolio: bilateral.portfolio, owner: round.dex } }).status(r.c);
  assert.equal(wrongOwner.closePath, false);
  assert.equal(wrongOwner.tradable, false);

  // Missing counterparty account fails closed.
  const missing = await createPercolatorWrite({ bilateral: { portfolio: Keypair.generate().publicKey.toBase58(), owner: bilateral.owner } }).status(r.c);
  assert.equal(missing.closePath, false);
  assert.equal(missing.tradable, false);

  // Optional G-P1 gate reader: committed proof/gates/p1.json passes; simulation/fail/missing revokes trading.
  const root = new URL('../../../../', import.meta.url);
  const readRealGate = async (path: string) => readFile(new URL(path, root), 'utf8');
  const gatedPass = await createPercolatorWrite({ bilateral, readGateFile: readRealGate }).status(r.c);
  assert.equal(gatedPass.tradable, true);
  const gatedMissing = await createPercolatorWrite({ bilateral, readGateFile: async () => null }).status(r.c);
  assert.equal(gatedMissing.tradable, false);
  assert.ok(gatedMissing.reasons.some(reason => reason.includes('G-P1')));
  const gatedSim = await createPercolatorWrite({ bilateral, gate: { gate: 'G-P1', kind: 'simulation', status: 'pass' } }).status(r.c);
  assert.equal(gatedSim.tradable, false);
  const gatedFail = await createPercolatorWrite({ bilateral, gate: { gate: 'G-P1', status: 'fail', reason: 'close failed' } }).status(r.c);
  assert.equal(gatedFail.tradable, false);
});
test('missing deployment and RPC failures fail closed', async () => {
  const r = statusRig(); r.healthy(); r.metadata.clear();
  assert.equal((await createStatus()(r.c)).tradable, false);
  r.c.rpc.getAccounts = async () => { throw new Error('RPC unavailable'); };
  assert.deepEqual((await createStatus()(r.c)).reasons, ['RPC unavailable']);
  assert.equal((await createPercolatorWrite({ bilateral: { portfolio: round.ammVault.lpPortfolio, owner: round.dex } }).status(r.c)).closePath, false);
});
test('resolved markets and a closed market maker portfolio report the markets as closed (mainnet after Round 4)', async () => {
  const r = statusRig(); r.healthy();
  const resolve = (address: string) => {
    const account = r.svm.getAccount(new PublicKey(address))!;
    account.data[4] = 2; r.svm.setAccount(new PublicKey(address), account);
  };
  const getAccounts = r.c.rpc.getAccounts;
  r.c.rpc.getAccounts = async addresses => (await getAccounts(addresses)).map((a, i) => addresses[i] === LP ? null : a);
  // One market resolved: no new reason; the closed portfolio still reports what it did before.
  resolve(MARKETS.BTC.address);
  const one = await createStatus()(r.c);
  assert.equal(one.closePath, false); assert.equal(one.tradable, false);
  assert.ok(!one.reasons.includes(PERCOLATOR_MARKETS_CLOSED));
  assert.deepEqual(one.reasons, ['Account owner mismatch']);
  // Every market resolved: the status says so, and still refuses.
  resolve(MARKETS.ETH.address);
  const closed = await createStatus()(r.c);
  assert.equal(closed.ok, false); assert.equal(closed.closePath, false); assert.equal(closed.tradable, false);
  assert.deepEqual(closed.reasons, [PERCOLATOR_MARKETS_CLOSED]);
  const bilateral = await createPercolatorWrite({ bilateral: { portfolio: round.ammVault.lpPortfolio, owner: round.dex } }).status(r.c);
  assert.equal(bilateral.closePath, false); assert.deepEqual(bilateral.reasons, [PERCOLATOR_MARKETS_CLOSED]);
});
