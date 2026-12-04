import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { accounts, types } from '@sqds/multisig';
import { ProposalViewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { AccountInfo, ProgramAccountFilter, ReadOptions, Rpc, SquadronSnapshot, VerifiedRead } from '@opensquadron/contracts';
import * as read from '@opensquadron/squads';
import type { SquadsAccountKind } from './accounts.ts';

interface AccountVector {
  name: string;
  input: { accountType: SquadsAccountKind; address: string; owner: string; dataHex: string };
  expected: Record<string, unknown>;
}
const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve('@opensquadron/vectors/out/squads/accounts.json')), 'utf8')) as { cases: AccountVector[] };
const pdas = JSON.parse(readFileSync(new URL(import.meta.resolve('@opensquadron/vectors/out/squads/pda.json')), 'utf8')) as {
  cases: { name: string; input: { derivation: string; programId: string; parameters: Record<string, string | number> }; expected: { address: string } }[];
};
function vector(name: string): AccountVector {
  const v = vectors.cases.find(v => v.name === name);
  assert.ok(v, name);
  return v;
}
function info(name: string): AccountInfo {
  const v = vector(name);
  return { address: v.input.address, owner: v.input.owner, lamports: '1', executable: false, dataB64: Buffer.from(v.input.dataHex, 'hex').toString('base64'), slot: 100 };
}
function plain(value: unknown): unknown {
  if (value instanceof PublicKey) return value.toBase58();
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    if (value.constructor.name === 'BN') return String(value);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
}
for (const v of vectors.cases) {
  test(`accounts.json: ${v.name}`, () => {
    assert.deepEqual(plain(read.decodeSquadsAccount(info(v.name), v.input.accountType)), v.expected);
  });
}
for (const v of pdas.cases) {
  test(`pda.json: ${v.name}`, () => {
    const p = v.input.parameters;
    const text = (k: string) => String(p[k]);
    const n = (k: string) => Number(p[k]);
    const program = v.input.programId;
    let actual: string;
    switch (v.input.derivation) {
      case 'getProgramConfigPda': actual = read.programConfigPda(program); break;
      case 'getMultisigPda': actual = read.multisigPda(text('createKey'), program); break;
      case 'getVaultPda': actual = read.vaultPda(text('multisigPda'), n('index'), program); break;
      case 'getTransactionPda': actual = read.transactionPda(text('multisigPda'), text('index'), program); break;
      case 'getProposalPda': actual = read.proposalPda(text('multisigPda'), text('transactionIndex'), program); break;
      case 'getSpendingLimitPda': actual = read.spendingLimitPda(text('multisigPda'), text('createKey'), program); break;
      case 'getEphemeralSignerPda': actual = read.ephemeralSignerPda(text('transactionPda'), n('ephemeralSignerIndex'), program); break;
      case 'getBatchTransactionPda': actual = read.batchTransactionPda(text('multisigPda'), text('batchIndex'), n('transactionIndex'), program); break;
      case 'PublicKey.findProgramAddressSync': actual = read.transactionBufferPda(text('multisig'), text('creator'), n('bufferIndex'), program); break;
      default: throw new Error(v.input.derivation);
    }
    assert.equal(actual, v.expected.address);
  });
}

const multisig = info('multisig_rent_none').address;
function multisigInfo(index = 6, staleIndex = 2): AccountInfo {
  const base = info('multisig_rent_some');
  const m = read.decodeMultisig(base);
  return { ...base, dataB64: accounts.Multisig.fromArgs({ ...m, transactionIndex: index, staleTransactionIndex: staleIndex }).serialize()[0].toString('base64') };
}
function proposalInfo(index: number, status = 'approved'): AccountInfo {
  const base = info(`proposal_${status}`);
  const p = read.decodeSquadsAccount(base, 'Proposal');
  return { ...base, address: read.proposalPda(multisig, String(index)), dataB64: accounts.Proposal.fromArgs({ ...p, transactionIndex: index }).serialize()[0].toString('base64') };
}
function transactionInfo(index: number, kind: 'vault' | 'config' | 'batch' = 'vault'): AccountInfo {
  const base = info(kind === 'vault' ? 'vault_transaction_transfer_no_lookup' : kind === 'config' ? 'config_ChangeThreshold_2' : 'batch');
  const data = Buffer.from(base.dataB64, 'base64');
  data.writeBigUInt64LE(BigInt(index), 72); // discriminator, multisig, creator, index
  return { ...base, address: read.transactionPda(multisig, String(index)), dataB64: data.toString('base64') };
}
function b58(bytes: string): Buffer {
  let value = 0n;
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  for (const c of bytes) value = value * 58n + BigInt(alphabet.indexOf(c));
  const hex = value.toString(16);
  return Buffer.concat([Buffer.alloc(bytes.match(/^1*/)?.[0].length ?? 0), value === 0n ? Buffer.alloc(0) : Buffer.from(hex.padStart(Math.ceil(hex.length / 2) * 2, '0'), 'hex')]);
}
function fixtureRpc(initial: AccountInfo[]) {
  const store = new Map(initial.map(a => [a.address, a]));
  const calls: { method: string; addresses: string[]; options?: ReadOptions }[] = [];
  let denyQueries = false;
  let mismatch = false;
  let sameEndpoints = false;
  let missingReceipt = false;
  let wrongHash = false;
  let afterDiscovery: (() => void) | undefined;
  const rpc: Rpc = {
    endpoint: 'https://rpc-a.test',
    async getAccount(address, options) { calls.push({ method: 'getAccount', addresses: [address], options }); return store.get(address) ?? null; },
    async getAccounts(addresses, options) { calls.push({ method: 'getAccounts', addresses, options }); return addresses.map(a => store.get(a) ?? null); },
    async getProgramAccounts(program, filters, options) {
      calls.push({ method: 'getProgramAccounts', addresses: [program], options });
      if (denyQueries) throw new Error('Program account query disabled');
      const selected = [...store.values()].filter(a => a.owner === program && filters.every((f: ProgramAccountFilter) => {
        const bytes = Buffer.from(a.dataB64, 'base64');
        return 'dataSize' in f ? bytes.length === f.dataSize : bytes.subarray(f.memcmp.offset, f.memcmp.offset + b58(f.memcmp.bytesB58).length).equals(b58(f.memcmp.bytesB58));
      }));
      afterDiscovery?.();
      return selected;
    },
    async readVerified(addresses, options) {
      calls.push({ method: 'readVerified', addresses, options });
      const found = addresses.map(a => store.get(a) ?? null);
      const receipt: VerifiedRead = {
        accounts: found.filter((a): a is AccountInfo => a !== null).map(a => ({ address: a.address, slot: a.slot, dataHash: createHash('sha256').update(Buffer.from([1])).update(Buffer.from(a.dataB64, 'base64')).digest('hex') })),
        endpoints: ['https://rpc-a.test', sameEndpoints ? 'https://rpc-a.test/' : 'https://rpc-b.test'], match: !mismatch,
      };
      if (missingReceipt) receipt.accounts = [];
      if (wrongHash) receipt.accounts.forEach(a => { a.dataHash = '0'.repeat(64); });
      return { accounts: found, read: receipt };
    },
    async getLatestBlockhash() { throw new Error('Unused'); },
    async simulate() { throw new Error('Unused'); },
    async send() { throw new Error('Forbidden'); },
    async getSignatureStatuses() { throw new Error('Unused'); },
  };
  return {
    rpc, store, calls,
    denyQueries: () => { denyQueries = true; },
    mismatch: () => { mismatch = true; },
    sameEndpoints: () => { sameEndpoints = true; },
    missingReceipt: () => { missingReceipt = true; },
    wrongHash: () => { wrongHash = true; },
    afterDiscovery: (fn: () => void) => { afterDiscovery = fn; },
  };
}

test('decoders reject wrong owner, executable accounts, wrong discriminator and truncated data; accept padding', () => {
  const base = info('multisig_rent_none');
  assert.throws(() => read.decodeSquadsAccount({ ...base, owner: PublicKey.default.toBase58() }, 'Multisig'), /owner/);
  assert.throws(() => read.decodeSquadsAccount({ ...base, executable: true }, 'Multisig'), /owner/);
  assert.throws(() => read.decodeSquadsAccount(base, 'Proposal'), /discriminator/);
  assert.throws(() => read.decodeSquadsAccount({ ...base, dataB64: Buffer.from(base.dataB64, 'base64').subarray(0, 10).toString('base64') }, 'Multisig'), /data/);
  assert.throws(() => read.decodeSquadsAccount({ ...base, dataB64: '%bad' }, 'Multisig'), /base64/);
  assert.equal(read.decodeMultisig({ ...base, dataB64: Buffer.concat([Buffer.from(base.dataB64, 'base64'), Buffer.alloc(100)]).toString('base64') }).threshold, 2);
  assert.throws(() => read.decodeMultisig({ ...base, address: PublicKey.default.toBase58() }), /PDA/);
});

test('PDA boundaries reject noncanonical u64s, overflow and invalid u8/u32 indices', () => {
  for (const index of ['-1', '01', '1e3', '18446744073709551616']) assert.throws(() => read.transactionPda(multisig, index), /u64/);
  for (const index of [-1, 256, 1.5, NaN]) assert.throws(() => read.vaultPda(multisig, index), /index/);
  assert.throws(() => read.batchTransactionPda(multisig, '1', 0x1_0000_0000), /index/);
});

for (const rent of ['none', 'some']) {
  for (let period = 0; period < 4; period++) {
    test(`loadSquadron: rent ${rent}, period ${period}, exact u64s and independent spending-limit membership`, async () => {
      const base = info(`multisig_rent_${rent}`);
      const limit = info(`spending_limit_${period}`);
      const f = fixtureRpc([base, limit]);
      const key = read.decodeMultisig(base).members[1]!.key.toBase58();
      const s = await read.loadSquadron(f.rpc, multisig, { vaultIndexes: [1, 1], agentKeys: [key] });
      SquadronSnapshotSchema.parse(s);
      assert.equal(s.transactionIndex, '9007199254740993');
      assert.equal(s.configAuthority === null, rent === 'none');
      assert.equal(s.rentCollector === null, rent === 'none');
      assert.equal(s.spendingLimits[0]!.amount, '18446744073709551615');
      assert.equal(s.spendingLimits[0]!.remaining, '9007199254740993');
      assert.equal(s.spendingLimits[0]!.period, ['oneTime', 'day', 'week', 'month'][period]);
      assert.equal(s.members[1]!.kind, 'agent');
      assert.deepEqual(s.vaults.map(v => v.index), [0, 1, 255]);
      assert.equal(f.calls[1]!.options!.minContextSlot, 100);
    });
  }
}
test('SOL spending limits use SOL and removed members retain their allowance', async () => {
  const base = info('spending_limit_1');
  const l = read.decodeSquadsAccount(base, 'SpendingLimit');
  const outsider = read.decodeMultisig(info('multisig_rent_none')).createKey;
  const limit = { ...base, dataB64: accounts.SpendingLimit.fromArgs({ ...l, mint: PublicKey.default, members: [outsider] }).serialize()[0].toString('base64') };
  const f = fixtureRpc([multisigInfo(), limit]);
  const s = await read.loadSquadron(f.rpc, multisig);
  assert.equal(s.spendingLimits[0]!.mint, 'SOL');
  assert.deepEqual(s.spendingLimits[0]!.members, [outsider.toBase58()]);
  assert.ok(s.members.every(m => m.kind === 'human'));
});
test('spending-limit discovery errors and invalid context fail without hiding allowances', async () => {
  const f = fixtureRpc([multisigInfo()]);
  f.denyQueries();
  await assert.rejects(read.loadSquadron(f.rpc, multisig), /disabled/);
  await assert.rejects(read.loadSquadron(f.rpc, multisig, { minContextSlot: 101 }), /slot/);
  assert.throws(() => read.spendingLimitView({ ...info('spending_limit_0'), address: multisig }, multisig), /PDA/);
});

test('status uses voters for reject cutoff, preserves chain status and applies stale boundary inclusively', () => {
  const s = read.squadronSnapshot(multisigInfo(), []);
  s.members.push({ key: read.vaultPda(multisig, 3), initiate: true, vote: false, execute: false, kind: 'agent' });
  for (const [index, stale] of [[1, true], [2, true], [3, false]] as const) {
    const p = read.decodeSquadsAccount(proposalInfo(index), 'Proposal');
    const result = read.proposalStatus(p, s, 'vault');
    assert.equal(result.stale, stale);
    assert.equal(result.rejectCutoff, 1);
    assert.equal(result.status, 'approved');
    assert.equal(result.executableAt, 1700003602000);
    const config = read.proposalStatus(p, s, 'config');
    assert.equal(config.executableAt, stale ? undefined : 1700003602000);
  }
  const active = read.decodeSquadsAccount(proposalInfo(3, 'active'), 'Proposal');
  assert.equal(read.proposalStatus(active, s, 'vault').executableAt, undefined);
});
test('deprecated transient status and out-of-range timestamps fail explicitly at the contract boundary', () => {
  const s = read.squadronSnapshot(multisigInfo(), []);
  assert.throws(() => read.proposalStatus(read.decodeSquadsAccount(info('proposal_executing'), 'Proposal'), s, 'vault'), /Executing/);
  assert.throws(() => read.proposalStatus(read.decodeSquadsAccount(info('proposal_draft'), 'Proposal'), s, 'vault'), /UnixMs/);
  const bytes = Buffer.from(proposalInfo(3).dataB64, 'base64');
  bytes.writeBigInt64LE(0x7fff_ffff_ffff_ffffn, 49);
  assert.throws(() => read.proposalStatus(read.decodeSquadsAccount({ ...proposalInfo(3), dataB64: bytes.toString('base64') }, 'Proposal'), s, 'vault'), /UnixMs/);
});

for (const fallback of [false, true]) {
  test(`loadProposals ${fallback ? 'index walk' : 'program query'}: descending pages, closed holes, all transaction kinds and verified receipts`, async () => {
    const f = fixtureRpc([multisigInfo(), proposalInfo(2), transactionInfo(2, 'config'), proposalInfo(4), transactionInfo(4, 'batch'), proposalInfo(6), transactionInfo(6)]);
    if (fallback) f.denyQueries();
    const views = await read.loadProposals(f.rpc, multisig, { limit: 3 });
    assert.deepEqual(views.map(v => v.index), ['6', '4', '2']);
    assert.deepEqual(views.map(v => v.kind), ['vault', 'batch', 'config']);
    for (const view of views) {
      ProposalViewSchema.parse(view);
      assert.ok(view.read.match);
      for (const address of [multisig, view.pdas.proposal, view.pdas.transaction]) assert.ok(view.read.accounts.some(a => a.address === address));
    }
    const [v] = views;
    assert.ok(v?.innerMessageB64);
    const compact = types.transactionMessageBeet.deserialize(Buffer.from(v.innerMessageB64, 'base64'))[0];
    assert.equal(compact.instructions.length, 1);
    assert.equal(read.canExecuteProposal(v, v.executableAt! - 1), false);
    assert.equal(read.canExecuteProposal(v, v.executableAt!), true);
    assert.equal(read.canExecuteProposal({ ...v, read: { ...v.read, match: false } }, v.executableAt!), false);
    assert.equal(read.canExecuteProposal({ ...views[2]!, executableAt: 0 }, Number.MAX_SAFE_INTEGER), false);
    const older = await read.loadProposals(f.rpc, multisig, { beforeIndex: '6', limit: 1 });
    assert.deepEqual(older.map(v => v.index), ['4']);
    assert.ok(f.calls.filter(c => c.method === 'readVerified').every(c => c.addresses.length <= 100));
  });
}
test('large indexes remain exact in query ordering and fallback PDA walks', async () => {
  const base = info('multisig_rent_some');
  const p = info('proposal_approved');
  const t = info('vault_transaction_transfer_no_lookup');
  for (const fallback of [false, true]) {
    const f = fixtureRpc([base, p, t]);
    if (fallback) f.denyQueries();
    const views = await read.loadProposals(f.rpc, multisig, { limit: 1, maxScan: 1 });
    assert.equal(views[0]!.index, '9007199254740993');
  }
});
test('fallback does not stop at stale indexes and reports scan exhaustion', async () => {
  const f = fixtureRpc([multisigInfo(120, 110), proposalInfo(2), transactionInfo(2)]);
  f.denyQueries();
  await assert.rejects(read.loadProposals(f.rpc, multisig, { limit: 1, maxScan: 10 }), /exhausted.*next beforeIndex=111/);
  assert.deepEqual((await read.loadProposals(f.rpc, multisig, { limit: 1, maxScan: 120 })).map(v => v.index), ['2']);
});
test('empty query and zero transaction index are empty pages', async () => {
  const f = fixtureRpc([multisigInfo()]);
  assert.deepEqual(await read.loadProposals(f.rpc, multisig), []);
  f.store.set(multisig, multisigInfo(0, 0));
  assert.deepEqual(await read.loadProposals(f.rpc, multisig), []);
  assert.deepEqual(await read.loadProposals(f.rpc, multisig, { beforeIndex: '0' }), []);
});
for (const failure of ['mismatch', 'sameEndpoints', 'missingReceipt', 'wrongHash'] as const) {
  test(`loadProposals stops on ${failure}`, async () => {
    const f = fixtureRpc([multisigInfo(), proposalInfo(6), transactionInfo(6)]);
    f[failure]();
    await assert.rejects(read.loadProposals(f.rpc, multisig), /Stop|receipt/);
    assert.equal(f.calls.length, 1);
  });
}
test('query data is discovery only; verified proposal data wins', async () => {
  const f = fixtureRpc([multisigInfo(), proposalInfo(6), transactionInfo(6)]);
  f.afterDiscovery(() => f.store.set(read.proposalPda(multisig, '6'), proposalInfo(6, 'cancelled')));
  const views = await read.loadProposals(f.rpc, multisig);
  assert.equal(views[0]!.status, 'cancelled');
  assert.equal(views[0]!.executableAt, undefined);
});
test('new proposals created after the initial read are deferred to the next page refresh', async () => {
  const f = fixtureRpc([multisigInfo(6), proposalInfo(6), transactionInfo(6), proposalInfo(7), transactionInfo(7)]);
  assert.deepEqual((await read.loadProposals(f.rpc, multisig)).map(v => v.index), ['6']);
});
test('verified governance changes control threshold, staleness and execution eligibility', async () => {
  const f = fixtureRpc([multisigInfo(), proposalInfo(6), transactionInfo(6, 'config')]);
  f.afterDiscovery(() => {
    const base = multisigInfo(6, 6);
    const m = read.decodeMultisig(base);
    f.store.set(multisig, { ...base, dataB64: accounts.Multisig.fromArgs({ ...m, threshold: 1 }).serialize()[0].toString('base64') });
  });
  const [v] = await read.loadProposals(f.rpc, multisig);
  assert.equal(v!.threshold, 1);
  assert.equal(v!.rejectCutoff, 2);
  assert.equal(v!.stale, true);
  assert.equal(v!.executableAt, undefined);
});
test('verified pages stay within RPC limits across more than forty proposals', async () => {
  const rows = Array.from({ length: 45 }, (_, i) => [proposalInfo(i + 1), transactionInfo(i + 1)]).flat();
  const f = fixtureRpc([multisigInfo(45, 0), ...rows]);
  const views = await read.loadProposals(f.rpc, multisig);
  assert.equal(views.length, 45);
  assert.equal(views[0]!.index, '45');
  assert.equal(views[44]!.index, '1');
  assert.deepEqual(f.calls.filter(c => c.method === 'readVerified').map(c => c.addresses.length), [1, 81, 11]);
});
test('proposal closed after discovery is skipped and the page is filled from older proposals', async () => {
  const f = fixtureRpc([multisigInfo(), proposalInfo(6), transactionInfo(6), proposalInfo(4), transactionInfo(4)]);
  f.afterDiscovery(() => f.store.delete(read.proposalPda(multisig, '6')));
  assert.deepEqual((await read.loadProposals(f.rpc, multisig, { limit: 1 })).map(v => v.index), ['4']);
});
test('malformed discovery data never triggers a fallback', async () => {
  const p = proposalInfo(6);
  const f = fixtureRpc([multisigInfo(), { ...p, address: read.proposalPda(multisig, '5') }]);
  await assert.rejects(read.loadProposals(f.rpc, multisig), /PDA/);
  assert.ok(!f.calls.some(c => c.method === 'getAccounts'));
});
test('missing or unrelated transactions fail rather than creating incomplete signing views', async () => {
  const f = fixtureRpc([multisigInfo(), proposalInfo(6)]);
  await assert.rejects(read.loadProposals(f.rpc, multisig), /missing/);
  const t = transactionInfo(5);
  f.store.set(read.transactionPda(multisig, '6'), { ...t, address: read.transactionPda(multisig, '6') });
  await assert.rejects(read.loadProposals(f.rpc, multisig), /index mismatch/);
});
test('page bounds fail before making any RPC request', async () => {
  const f = fixtureRpc([]);
  for (const limit of [0, 51, 1.5]) await assert.rejects(read.loadProposals(f.rpc, multisig, { limit }), /bounds/);
  await assert.rejects(read.loadProposals(f.rpc, multisig, { maxScan: 0 }), /bounds/);
  assert.equal(f.calls.length, 0);
});

const mainnet = JSON.parse(readFileSync(new URL('./evidence/mainnet.json', import.meta.url), 'utf8')) as {
  passed: number; total: number;
  results: { snapshot: SquadronSnapshot; accounts: AccountInfo[]; accountHashes: { address: string; sha256: string }[] }[];
};
for (const row of mainnet.results) {
  test(`recorded mainnet replay: ${row.snapshot.multisig}`, async () => {
    assert.equal(mainnet.passed, 3);
    assert.equal(mainnet.total, 3);
    for (const account of row.accounts) {
      const pin = row.accountHashes.find(p => p.address === account.address);
      assert.equal(createHash('sha256').update(Buffer.from(account.dataB64, 'base64')).digest('hex'), pin?.sha256);
    }
    assert.deepEqual(await read.loadSquadron(fixtureRpc(row.accounts).rpc, row.snapshot.multisig), row.snapshot);
  });
}
