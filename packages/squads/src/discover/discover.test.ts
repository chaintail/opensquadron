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

test('an interrupted member scan retains positive candidates but a retry reads missing positions', async () => {
  const d = deps();
  const load = d.rpc.getProgramAccounts.bind(d.rpc);
  let calls = 0;
  d.rpc.getProgramAccounts = async (program, filters) => {
    if (++calls === 4) throw new Error('listing denied');
    return load(program, filters);
  };
  const partial = await squads.discoverSquadrons(d, wallet);
  assert.deepEqual(addresses(partial), [withNone.address]);
  assert.equal(partial.attempts.at(-1)?.status, 'error');
  const retry = await squads.discoverSquadrons(d, wallet);
  assert.equal(retry.cached, false);
  assert.deepEqual(addresses(retry), [withNone.address, withSome.address].sort());
  assert.equal((await squads.discoverSquadrons(d, wallet)).cached, true);
});

test('a shared cache does not lend a result to another endpoint or a narrower plan', async () => {
  const d = deps();
  await squads.discoverSquadrons(d, wallet);
  const otherRpc = new FixtureRpc([]);
  Object.defineProperty(otherRpc, 'endpoint', { value: 'https://other.fixture.invalid/' });
  const result = await squads.discoverSquadrons({ ...d, rpc: otherRpc }, wallet);
  assert.deepEqual(addresses(result), []);
  assert.equal(otherRpc.calls.getProgramAccounts, 20);
  const smaller = { ...d, gate: { gate: 'G-D1', status: 'pass', limits: { maxRank: 1 } } };
  await squads.discoverSquadrons(d, wallet);
  assert.deepEqual(addresses(await squads.discoverSquadrons(smaller, wallet)), [withNone.address]);
});

test('abort during the last member lookup cannot publish or cache a result', async () => {
  const d = deps();
  const controller = new AbortController();
  const load = d.rpc.getProgramAccounts.bind(d.rpc);
  d.rpc.getProgramAccounts = async (program, filters) => {
    const rows = await load(program, filters);
    if (d.rpc.calls.getProgramAccounts === 20) controller.abort();
    return rows;
  };
  await assert.rejects(squads.discoverSquadrons(d, wallet, { signal: controller.signal }));
  assert.equal((await squads.discoverSquadrons(d, wallet)).cached, false);
  await assert.rejects(squads.discoverSquadrons(d, wallet, { signal: controller.signal }));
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

// Public addresses sorted by the bytes in the member list. The selected key
// follows all prefix keys, so its actual in-account rank is deterministic.
const lastKey = new PublicKey(new Uint8Array(32).fill(255));
const lastWallet = lastKey.toBase58();
function atRank(rank: number, withRent: boolean) {
  const prefix = Array.from({ length: rank }, (_, i) => {
    const bytes = new Uint8Array(32);
    bytes[31] = i;
    return new PublicKey(bytes);
  });
  return multisigAccount([...prefix, lastKey], withRent ? wallets[0]! : null);
}

test('manual member discovery checks both layouts beyond rank nine, without repeating earlier probes', async () => {
  const early = atRank(1, true);
  const later = atRank(10, false);
  const last = atRank(19, true);
  const alias = { ...later, address: noise.address };
  const rpc = new FixtureRpc([early, later, alias, last]);
  const load = rpc.getProgramAccounts.bind(rpc);
  const offsets: number[] = [];
  rpc.getProgramAccounts = async (program, filters) => {
    const member = filters[1]!;
    assert.ok('memcmp' in member);
    offsets.push(member.memcmp.offset);
    return load(program, filters);
  };
  const d = { rpc, cache: squads.createDiscoveryCache() };
  const first = await squads.discoverSquadrons(d, lastWallet);
  assert.deepEqual(addresses(first), [early.address]);
  const window = first.attempts.at(-1)!.memberWindow!;
  assert.deepEqual(window, { start: 0, next: 20, end: 20, limit: 512, pageSize: 20 });
  const progress: number[] = [];
  const second = await squads.discoverMemberPage(d, lastWallet, window.next, {
    onProgress: w => progress.push(w.next),
  });
  assert.deepEqual(second.addresses, [later.address, last.address].sort());
  assert.deepEqual(second.window, { start: 20, next: 40, end: 40, limit: 512, pageSize: 20 });
  assert.equal(second.failure, undefined);
  assert.deepEqual(progress, Array.from({ length: 20 }, (_, i) => 21 + i));
  assert.deepEqual(offsets, Array.from({ length: 20 }, (_, i) =>
    [squads.memberOffset('none', i), squads.memberOffset('some', i)]).flat());
  assert.equal((await squads.discoverSquadrons(d, lastWallet)).cached, true);
  rpc.store.delete(later.address);
  assert.deepEqual((await squads.discoverMemberPage(d, lastWallet, 20)).addresses, [last.address]);
  assert.equal(offsets.length, 60, 'manual pages are never cached');
});

test('an interrupted manual page preserves positives and the original private cause, retry finishes only that page', async () => {
  const first = atRank(10, false);
  const last = atRank(19, true);
  const rpc = new FixtureRpc([first, last]);
  const load = rpc.getProgramAccounts.bind(rpc);
  const denial = Object.assign(new Error('HTTP 429 at private provider'), { retryAfterMs: 250 });
  let calls = 0;
  rpc.getProgramAccounts = async (program, filters) => {
    if (++calls === 4) throw denial;
    return load(program, filters);
  };
  const partial = await squads.discoverMemberPage({ rpc }, lastWallet, 20);
  assert.deepEqual(partial.addresses, [first.address]);
  assert.equal(partial.failure?.cause, denial);
  assert.equal(partial.failure?.attempts[0]?.cause, denial);
  assert.doesNotMatch(JSON.stringify(partial), /private provider|retryAfterMs/);
  assert.deepEqual(partial.window, { start: 20, next: 23, end: 40, limit: 512, pageSize: 20 });
  const retry = await squads.discoverMemberPage({ rpc }, lastWallet, partial.window.next);
  assert.deepEqual(retry.addresses, [last.address]);
  assert.equal(retry.window.next, 40);
  assert.equal(calls, 21);
});

test('a member error before any result retains its issuer even if the history adapter is absent', async () => {
  const d = deps();
  const denial = Object.assign(new Error('HTTP 403 private provider'), { code: 'DENIED' });
  d.rpc.getProgramAccounts = async () => { throw denial; };
  await assert.rejects(squads.discoverSquadrons(d, wallet), (error: unknown) => {
    assert.ok(error instanceof squads.DiscoveryError);
    assert.equal(error.cause, denial);
    assert.equal(error.attempts.at(-1)?.memberWindow?.next, 0);
    assert.doesNotMatch(JSON.stringify(error), /private provider|DENIED/);
    return true;
  });
  const first = await squads.discoverMemberPage(d, wallet, 0);
  assert.equal(first.failure?.cause, denial);
  assert.equal(first.window.next, 0);
  assert.deepEqual(first.addresses, []);
});

test('endpoint rank and odd query limits constrain continuations at layout granularity', async () => {
  const d = { ...deps(), gate: { gate: 'G-D1', status: 'pass', limits: { maxRank: 12 },
    endpoints: { 'rpc.fixture.invalid': { limits: { maxRank: 4, maxQueries: 3 } } } } };
  const first = await squads.discoverSquadrons(d, wallet);
  let window = first.attempts.at(-1)!.memberWindow!;
  assert.deepEqual(window, { start: 0, next: 3, end: 3, limit: 10, pageSize: 3 });
  for (const next of [6, 9, 10]) {
    const page = await squads.discoverMemberPage(d, wallet, window.next);
    assert.equal(page.window.next, next);
    if (next === 6) assert.deepEqual(page.addresses, [withSome.address]);
    window = page.window;
  }
  await assert.rejects(squads.discoverMemberPage(d, wallet, 10), /cursor/);
  assert.equal(d.rpc.calls.getProgramAccounts, 10);
});

test('manual search ends after both layouts at rank 255 and never exceeds 20 requests per page', async () => {
  const last = atRank(255, true);
  const d = { rpc: new FixtureRpc([last]), gate: { gate: 'G-D1', status: 'pass', limits: { maxQueries: 100 } } };
  const full = await squads.discoverMemberPage(d, lastWallet, 480);
  assert.equal(full.window.next, 500);
  assert.equal(d.rpc.calls.getProgramAccounts, 20);
  const tail = await squads.discoverMemberPage(d, lastWallet, 500);
  assert.equal(tail.window.next, 512);
  assert.deepEqual(tail.addresses, [last.address]);
  for (const bad of [-1, 0.5, NaN, 512, Infinity]) await assert.rejects(squads.discoverMemberPage(d, lastWallet, bad), /cursor/);
  await assert.rejects(squads.discoverMemberPage(d, 'bad', 0));
  const gate = { gate: 'G-D1', status: 'pass', order: ['signature-history'] };
  await assert.rejects(squads.discoverMemberPage({ ...d, gate }, lastWallet, 0), /unavailable/);
  assert.equal(d.rpc.calls.getProgramAccounts, 32);
});

test('cancelling an explicit continuation stops before the next query', async () => {
  const controller = new AbortController();
  const d = deps();
  const options = { signal: controller.signal, onProgress: (w: squads.MemberQueryWindow) => {
    if (w.next === 23) controller.abort();
  } };
  await assert.rejects(squads.discoverMemberPage(d, wallet, 20, options), { name: 'AbortError' });
  await assert.rejects(squads.discoverMemberPage(d, wallet, 20, options), { name: 'AbortError' });
  assert.equal(d.rpc.calls.getProgramAccounts, 3);
});

test('a late failed refresh never removes a newer complete result', async () => {
  const d = deps();
  const load = d.rpc.getProgramAccounts.bind(d.rpc);
  let reject!: (error: Error) => void;
  const stalled = new Promise<AccountInfo[]>((_, fail) => { reject = fail; });
  let first = true;
  d.rpc.getProgramAccounts = async (program, filters) => {
    if (first) { first = false; return stalled; }
    return load(program, filters);
  };
  const gate = { gate: 'G-D1', status: 'pass', order: ['member-offset'] };
  const slow = squads.discoverSquadrons({ ...d, gate }, wallet);
  const fresh = await squads.discoverSquadrons({ ...d, gate }, wallet, { refresh: true });
  assert.deepEqual(addresses(fresh), [withNone.address, withSome.address].sort());
  reject(new Error('down'));
  await assert.rejects(slow);
  assert.equal((await squads.discoverSquadrons({ ...d, gate }, wallet)).cached, true);
  assert.equal(d.rpc.calls.getProgramAccounts, 20);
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
