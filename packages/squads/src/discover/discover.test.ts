import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { accounts, types } from '@sqds/multisig';
import type { AccountInfo, Address, ProgramAccountFilter, Rpc } from '@opensquadron/contracts';
import * as squads from '@opensquadron/squads';
import type { DiscoveryHistory } from '@opensquadron/squads';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of text) { if (c !== '1') break; out.unshift(0); }
  return Uint8Array.from(out);
}

const sorted = (keys: PublicKey[]) => [...keys].sort((a, b) => Buffer.compare(a.toBuffer(), b.toBuffer()));
const wallets = sorted(Array.from({ length: 12 }, () => Keypair.generate().publicKey));

function multisigAccount(members: PublicKey[], rentCollector: PublicKey | null, slot = 500): AccountInfo {
  const createKey = Keypair.generate().publicKey;
  const address = squads.multisigPda(createKey.toBase58());
  const data = accounts.Multisig.fromArgs({
    createKey, configAuthority: PublicKey.default, threshold: 1, timeLock: 0,
    transactionIndex: 0, staleTransactionIndex: 0, rentCollector, bump: 255,
    members: sorted(members).map(key => ({ key, permissions: types.Permissions.all() })),
  } as never).serialize()[0];
  return { address, owner: squads.SQUADS_PROGRAM_ID, lamports: '1000000', executable: false, dataB64: data.toString('base64'), slot };
}

function matches(info: AccountInfo, filters: ProgramAccountFilter[]): boolean {
  const data = Buffer.from(info.dataB64, 'base64');
  return filters.every(f => {
    if ('dataSize' in f) return data.length === f.dataSize;
    const want = b58(f.memcmp.bytesB58);
    return data.subarray(f.memcmp.offset, f.memcmp.offset + want.length).equals(Buffer.from(want));
  });
}

class FixtureRpc implements Rpc {
  readonly endpoint = 'https://rpc.fixture.invalid/?key=hidden';
  readonly calls = { getAccounts: 0, getProgramAccounts: 0 };
  readonly store = new Map<Address, AccountInfo>();
  gpaFails: string | null = null;
  constructor(infos: AccountInfo[]) { for (const i of infos) this.store.set(i.address, i); }
  async getAccount(a: Address) { return this.store.get(a) ?? null; }
  async getAccounts(a: Address[]) { this.calls.getAccounts++; return a.map(x => this.store.get(x) ?? null); }
  async readVerified(): Promise<never> { throw new Error('discovery never uses verified reads'); }
  async getProgramAccounts(program: Address, filters: ProgramAccountFilter[]) {
    this.calls.getProgramAccounts++;
    if (this.gpaFails) throw new Error(this.gpaFails);
    assert.equal(program, squads.SQUADS_PROGRAM_ID);
    return [...this.store.values()].filter(i => i.owner === program && matches(i, filters));
  }
  async getLatestBlockhash(): Promise<never> { throw new Error('unused'); }
  async simulate(): Promise<never> { throw new Error('unused'); }
  async send(): Promise<never> { throw new Error('unused'); }
  async getSignatureStatuses(): Promise<never> { throw new Error('unused'); }
}

function history(map: Record<string, Address[]>, fail?: string): DiscoveryHistory & { pages: number } {
  const signatures = Object.keys(map);
  const h = {
    pages: 0,
    async signaturesFor(_a: Address, o: { limit: number; before?: string }) {
      h.pages++;
      if (fail) throw new Error(fail);
      const start = o.before ? signatures.indexOf(o.before) + 1 : 0;
      return signatures.slice(start, start + o.limit).map(signature => ({ signature, failed: false }));
    },
    async accountKeys(signature: string) { return map[signature] ?? null; },
  };
  return h;
}

const wallet = wallets[3]!.toBase58();
const withNone = multisigAccount([wallets[3]!, wallets[5]!, wallets[8]!], null);
const withSome = multisigAccount([wallets[0]!, wallets[1]!, wallets[3]!], wallets[9]!);
const other = multisigAccount([wallets[4]!, wallets[5]!], null);
const noise: AccountInfo = { address: wallets[10]!.toBase58(), owner: '11111111111111111111111111111111', lamports: '1', executable: false, dataB64: '', slot: 500 };
const deps = () => ({ rpc: new FixtureRpc([withNone, withSome, other, noise]), cache: squads.createDiscoveryCache() });
const addresses = (r: squads.DiscoveryResult) => r.squadrons.map(s => s.multisig).sort();

test('layout offsets match the Squads serialization for both rent collector layouts and every rank', () => {
  for (const [layout, info] of [['none', withNone], ['some', withSome]] as const) {
    const data = Buffer.from(info.dataB64, 'base64');
    const m = accounts.Multisig.deserialize(data)[0];
    m.members.forEach((member, rank) => {
      assert.ok(data.subarray(squads.memberOffset(layout, rank), squads.memberOffset(layout, rank) + 32).equals(member.key.toBuffer()), `${layout} rank ${rank}`);
    });
  }
});

test('member-offset method finds multisigs under both layouts at different ranks', async () => {
  const d = { ...deps(), gate: { gate: 'G-D1', status: 'pass', order: ['member-offset'] } };
  const r = await squads.discoverSquadrons(d, wallet);
  assert.deepEqual(addresses(r), [withNone.address, withSome.address].sort());
  assert.equal(r.method, 'member-offset');
  assert.deepEqual(r.attempts.map(a => a.method), ['member-offset']);
  assert.equal(r.attempts[0]!.requests, 20);
  const s = r.squadrons.find(x => x.multisig === withSome.address)!;
  assert.deepEqual({ t: s.threshold, n: s.memberCount, p: s.permissions }, { t: 1, n: 3, p: { initiate: true, vote: true, execute: true } });
});

test('member-offset method respects maxRank and maxQueries', async () => {
  const gate = { gate: 'G-D1', status: 'pass', order: ['member-offset'], limits: { maxRank: 1 } };
  const r = await squads.discoverSquadrons({ ...deps(), gate }, wallet);
  // Ranks 0 and 1 under two layouts: four queries at most.
  assert.ok(r.attempts[0]!.requests <= 4);
  const capped = await squads.discoverSquadrons({ ...deps(), gate: { gate: 'G-D1', status: 'pass', order: ['member-offset'], limits: { maxQueries: 3 } } }, wallet);
  assert.equal(capped.attempts[0]!.requests, 3);
});

test('signature-history method reads wallet history and keeps only multisigs that list the wallet', async () => {
  const d = {
    ...deps(),
    history: history({
      sigA: [wallet, withNone.address, noise.address],
      sigB: [wallet, other.address, withSome.address, Keypair.generate().publicKey.toBase58()],
      sigC: [wallet, withNone.address],
    }),
    gate: { gate: 'G-D1', status: 'pass', order: ['signature-history'] },
  };
  const r = await squads.discoverSquadrons(d, wallet);
  assert.deepEqual(addresses(r), [withNone.address, withSome.address].sort());
  assert.equal(r.method, 'signature-history');
  assert.equal(d.rpc.calls.getProgramAccounts, 0);
});

test('signature-history method pages and obeys maxSignatures and maxTransactions', async () => {
  const map: Record<string, Address[]> = {};
  for (let i = 0; i < 30; i++) map[`s${i}`] = [wallet, i === 25 ? withNone.address : Keypair.generate().publicKey.toBase58()];
  const gate = { gate: 'G-D1', status: 'pass', order: ['signature-history'], limits: { pageSize: 10, maxSignatures: 30, maxTransactions: 20 } };
  const h = history(map);
  const missed = await squads.discoverSquadrons({ ...deps(), history: h, gate }, wallet);
  assert.equal(missed.squadrons.length, 0, 'signature 25 is past maxTransactions');
  assert.equal(h.pages, 3);
  const g2 = { ...gate, limits: { ...gate.limits, maxTransactions: 30 } };
  const hit = await squads.discoverSquadrons({ ...deps(), history: history(map), gate: g2 }, wallet);
  assert.deepEqual(addresses(hit), [withNone.address]);
});

test('default order finds a multisig by signature history first, without querying program accounts', async () => {
  const d = { ...deps(), history: history({ sig: [wallet, withNone.address] }) };
  const r = await squads.discoverSquadrons(d, wallet);
  assert.equal(r.plan.source, 'default');
  assert.deepEqual(r.plan.order, ['signature-history', 'member-offset']);
  assert.equal(r.method, 'signature-history');
  assert.deepEqual(addresses(r), [withNone.address]);
  assert.equal(d.rpc.calls.getProgramAccounts, 0);
});

test('default order falls through to member offsets when history is empty or fails', async () => {
  const empty = await squads.discoverSquadrons({ ...deps(), history: history({}) }, wallet);
  assert.equal(empty.method, 'member-offset');
  assert.deepEqual(empty.attempts.map(a => [a.method, a.status, a.found]), [['signature-history', 'ok', 0], ['member-offset', 'ok', 2]]);
  const failing = await squads.discoverSquadrons({ ...deps(), history: history({}, 'HTTP 429') }, wallet);
  assert.equal(failing.method, 'member-offset');
  assert.deepEqual(failing.attempts.map(a => a.status), ['error', 'ok']);
  assert.match(failing.attempts[0]!.error!, /429/);
  const missing = await squads.discoverSquadrons(deps(), wallet);
  assert.equal(missing.attempts[0]!.status, 'error', 'no history source is an error attempt, not a silent skip');
  assert.equal(missing.method, 'member-offset');
});

test('a wallet in no multisig returns an empty result; all methods failing throws with every attempt', async () => {
  const none = await squads.discoverSquadrons(deps(), wallets[11]!.toBase58());
  assert.deepEqual(none.squadrons, []);
  assert.equal(none.method, null);
  const d = { ...deps(), history: history({}, 'HTTP 500') };
  d.rpc.gpaFails = 'method not available for this plan';
  await assert.rejects(squads.discoverSquadrons(d, wallet), (e: unknown) => {
    assert.ok(e instanceof squads.DiscoveryError);
    assert.deepEqual(e.attempts.map(a => a.method), ['signature-history', 'member-offset']);
    return true;
  });
});

test('results are cached per wallet until the time to live passes or refresh is asked for', async () => {
  let now = 1_000;
  const d = { ...deps(), now: () => now, history: history({ sig: [wallet, withNone.address] }) };
  const first = await squads.discoverSquadrons(d, wallet);
  const reads = d.rpc.calls.getAccounts;
  const again = await squads.discoverSquadrons(d, wallet);
  assert.equal(again.cached, true);
  assert.deepEqual(again.squadrons, first.squadrons);
  assert.equal(d.rpc.calls.getAccounts, reads);
  await squads.discoverSquadrons(d, wallets[4]!.toBase58());
  assert.ok(d.rpc.calls.getAccounts > reads, 'another wallet is a separate entry');
  const before = d.rpc.calls.getAccounts;
  await squads.discoverSquadrons(d, wallet, { refresh: true });
  assert.ok(d.rpc.calls.getAccounts > before);
  now += 61_000;
  const after = d.rpc.calls.getAccounts;
  assert.equal((await squads.discoverSquadrons(d, wallet)).cached, false);
  assert.ok(d.rpc.calls.getAccounts > after);
});

test('a failed run is not cached', async () => {
  const d = { ...deps(), history: history({}, 'HTTP 500') };
  d.rpc.gpaFails = 'down';
  await assert.rejects(squads.discoverSquadrons(d, wallet));
  d.rpc.gpaFails = null;
  const r = await squads.discoverSquadrons(d, wallet);
  assert.equal(r.method, 'member-offset');
});

test('concurrent calls for one wallet share one run', async () => {
  const d = deps();
  const [a, b] = await Promise.all([squads.discoverSquadrons(d, wallet), squads.discoverSquadrons(d, wallet)]);
  assert.deepEqual(a.squadrons, b.squadrons);
  assert.equal(d.rpc.calls.getProgramAccounts <= 20, true);
});

test('an invalid wallet is rejected before any request', async () => {
  const d = deps();
  await assert.rejects(squads.discoverSquadrons(d, 'not-a-key'));
  assert.equal(d.rpc.calls.getProgramAccounts + d.rpc.calls.getAccounts, 0);
});

test('G-D1 result: order, limits, endpoint overrides; only a pass counts; bad files are errors', () => {
  assert.deepEqual(squads.discoveryPlan().order, ['signature-history', 'member-offset']);
  assert.equal(squads.discoveryPlan(null).source, 'default');
  const pass = {
    gate: 'G-D1', status: 'pass', order: ['member-offset', 'signature-history'], limits: { maxRank: 4, cacheTtlMs: 5 },
    endpoints: { 'rpc.fixture.invalid': { order: ['signature-history'], limits: { maxRank: 2 } } },
  };
  const top = squads.discoveryPlan(pass, 'https://other.example/');
  assert.deepEqual([top.order, top.limits.maxRank, top.limits.maxSignatures, top.source], [['member-offset', 'signature-history'], 4, 100, 'gate']);
  const own = squads.discoveryPlan(pass, 'https://rpc.fixture.invalid/?key=x');
  assert.deepEqual([own.order, own.limits.maxRank, own.limits.cacheTtlMs], [['signature-history'], 2, 5]);
  assert.equal(squads.discoveryPlan({ gate: 'G-D1', status: 'fail', order: ['member-offset'] }).source, 'default');
  for (const bad of [
    [], { gate: 'G-X', status: 'pass' }, { gate: 'G-D1', status: 'maybe' }, { gate: 'G-D1', status: 'pass', order: [] },
    { gate: 'G-D1', status: 'pass', order: ['indexer'] }, { gate: 'G-D1', status: 'pass', order: ['member-offset', 'member-offset'] },
    { gate: 'G-D1', status: 'pass', limits: { maxRank: -1 } }, { gate: 'G-D1', status: 'pass', limits: { bogus: 1 } },
    { gate: 'G-D1', status: 'pass', limits: { maxSignatures: 1.5 } }, { gate: 'G-D1', status: 'pass', kind: 'simulation' },
  ]) assert.throws(() => squads.discoveryPlan(bad), /G-D1/, JSON.stringify(bad));
});
