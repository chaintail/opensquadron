import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import type { AccountInfo } from '@opensquadron/contracts';
import round from './round.json' with { type: 'json' };
import { createStatus } from './status.ts';
import { createPercolatorWrite } from './builders.ts';
import { programData } from './state.ts';
import { LOADER, MARKETS, PROGRAM_SLOTS, u64 } from './wire.ts';
import { rig } from './test-support.ts';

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
test('missing deployment and RPC failures fail closed; bilateral proof has no implied live gate', async () => {
  const r = statusRig(); r.healthy(); r.metadata.clear();
  assert.equal((await createStatus()(r.c)).tradable, false);
  r.c.rpc.getAccounts = async () => { throw new Error('RPC unavailable'); };
  assert.deepEqual((await createStatus()(r.c)).reasons, ['RPC unavailable']);
  assert.equal((await createPercolatorWrite({ bilateral: { portfolio: round.ammVault.lpPortfolio, owner: round.dex } }).status(r.c)).closePath, false);
});
