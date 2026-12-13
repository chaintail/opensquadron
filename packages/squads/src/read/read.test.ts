import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { accounts, types } from '@sqds/multisig';
import { ProposalViewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { AccountInfo, Address, ProgramAccountFilter, ReadOptions, Rpc, SquadronSnapshot, VerifiedRead } from '@opensquadron/contracts';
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
        accounts: found.map((a, i) => ({ address: addresses[i]!, slot: a?.slot ?? 100,
          dataHash: createHash('sha256').update(Buffer.from([a ? 1 : 0])).update(Buffer.from(a?.dataB64 ?? '', 'base64')).digest('hex') })),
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

test('configuration context pins the exact transaction, original hashes, host pair, votes and slot', async () => {
  const tx = transactionInfo(6, 'config');
  const f = fixtureRpc([multisigInfo(), proposalInfo(6), tx]);
  const [view] = await read.loadProposalHistory(f.rpc, multisig, { mode: { index: '6' } });
  assert.ok(view);
  const context = await read.loadProposalContext(f.rpc, view, { minContextSlot: 91, expectedTransactionIndex: '6' });
  assert.deepEqual(context.transaction, tx);
  assert.deepEqual(context.lookupTables, []);
  assert.deepEqual(context.read.accounts.map(a => a.address), [multisig, view.pdas.proposal, tx.address]);
  assert.equal(f.calls.at(-1)?.options?.minContextSlot, 100);
  await assert.rejects(read.loadProposalContext(f.rpc, view, { minContextSlot: 101 }), /slot/);
  await assert.rejects(read.loadProposalContext(f.rpc, view, { expectedTransactionIndex: '7' }), /transaction index/);
  await assert.rejects(read.loadProposalContext(f.rpc, { ...view, approved: [...view.approved, multisig] }), /differs/);
  await assert.rejects(read.loadProposalContext(f.rpc, { ...view, pdas: { ...view.pdas, transaction: multisig } }), /PDA/);
  await assert.rejects(read.loadProposalContext(f.rpc, { ...view, read: { ...view.read,
    accounts: view.read.accounts.filter(row => row.address !== tx.address) } }), /Incomplete/);
  await assert.rejects(read.loadProposalContext(f.rpc, { ...view, read: { ...view.read,
    endpoints: ['https://rpc-a.test', 'https://different.test'] } }), /endpoints changed/);
  f.store.set(tx.address, { ...tx, dataB64: Buffer.concat([Buffer.from(tx.dataB64, 'base64'), Buffer.of(0)]).toString('base64') });
  await assert.rejects(read.loadProposalContext(f.rpc, view), /context changed/);
  f.mismatch();
  await assert.rejects(read.loadProposalContext(f.rpc, view), /Stop/);
  assert.ok(f.calls.every(c => c.method === 'readVerified'));
});

const messageVectors = JSON.parse(readFileSync(new URL(import.meta.resolve('@opensquadron/vectors/out/squads/message.json')), 'utf8')) as {
  cases: { name: string; input: { lookupTables: { key: string; addresses: string[] }[] }; expected: { compactHex: string } }[];
};

async function lookupContext(lastExtendedSlot = 99, start = 0) {
  const { key, addresses } = messageVectors.cases.find(c => c.name === 'one_lookup_program_loaded')!.input.lookupTables[0]!;
  const data = Buffer.from(info('vault_transaction_one_lookup_program_loaded').dataB64, 'base64');
  data.writeBigUInt64LE(6n, 72);
  const tx = { ...transactionInfo(6), dataB64: data.toString('base64') };
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1);
  header.writeBigUInt64LE(0xffffffffffffffffn, 4);
  header.writeBigUInt64LE(BigInt(lastExtendedSlot), 12);
  header[20] = start;
  const bytes = Buffer.concat([header, ...addresses.map(a => new PublicKey(a).toBuffer())]);
  const table = { ...tx, address: key, owner: 'AddressLookupTab1e1111111111111111111111111', dataB64: bytes.toString('base64') };
  const f = fixtureRpc([multisigInfo(), proposalInfo(6), tx, table]);
  const [view] = await read.loadProposalHistory(f.rpc, multisig, { mode: { index: '6' } });
  assert.ok(view);
  f.calls.length = 0;
  return { ...f, view, table, bytes, addresses };
}

test('lookup context includes exactly the active table named by the verified compact message', async () => {
  const { rpc, view, store, table, bytes, addresses, calls } = await lookupContext();
  const context = await read.loadProposalContext(rpc, view);
  assert.deepEqual(context.lookupTables[0]?.state.addresses.map(k => k.toBase58()), addresses);
  assert.deepEqual(context.read.accounts.map(a => a.address), [multisig, view.pdas.proposal, view.pdas.transaction, table.address]);
  assert.equal(calls.length, 1);
  store.delete(table.address);
  await assert.rejects(read.loadProposalContext(rpc, view));
  store.set(table.address, { ...table, owner: multisig });
  await assert.rejects(read.loadProposalContext(rpc, view));
  store.set(table.address, { ...table, dataB64: bytes.subarray(0, -32).toString('base64') });
  await assert.rejects(read.loadProposalContext(rpc, view), /Missing lookup table entry/);
  bytes.writeBigUInt64LE(100n, 4);
  store.set(table.address, { ...table, dataB64: bytes.toString('base64') });
  await assert.rejects(read.loadProposalContext(rpc, view), /deactivated/);
  assert.ok(calls.every(c => c.method === 'readVerified'));
});

test('new table entries require a second paired floor beyond the extension, with all hashes unchanged', async () => {
  const lag = await lookupContext(100);
  await assert.rejects(read.loadProposalContext(lag.rpc, lag.view), /slot/);
  assert.deepEqual(lag.calls.map(c => c.options?.minContextSlot), [100, 101]);
  const older = await lookupContext(100, 5);
  older.store.set(older.table.address, { ...older.table,
    dataB64: Buffer.concat([older.bytes, new PublicKey(multisig).toBuffer()]).toString('base64') });
  await read.loadProposalContext(older.rpc, older.view);
  assert.deepEqual(older.calls.map(c => c.options?.minContextSlot), [100]);
  for (const changed of [false, true]) {
    const f = await lookupContext(100);
    const rpc: Rpc = { ...f.rpc, async readVerified(keys, options) {
      if (options?.minContextSlot === 101) {
        for (const [key, row] of f.store) f.store.set(key, { ...row, slot: 101 });
        if (changed) {
          f.bytes[56] = f.bytes[56]! ^ 1;
          f.store.set(f.table.address, { ...f.table, slot: 101, dataB64: f.bytes.toString('base64') });
        }
      }
      return f.rpc.readVerified(keys, options);
    } };
    const pending = read.loadProposalContext(rpc, f.view);
    if (changed) await assert.rejects(pending, /context changed/);
    else assert.ok((await pending).read.accounts.every(row => row.slot === 101));
    assert.deepEqual(f.calls.map(c => c.options?.minContextSlot), [100, 101]);
  }
});

async function batchContext(withTables = true) {
  const vector = messageVectors.cases.find(c => c.name === (withTables ? 'two_lookups_mixed' : 'transfer_no_lookup'))!;
  const message = read.decodeSquadsAccount(info('vault_transaction_' + vector.name), 'VaultTransaction').message;
  const child = info('vault_batch_transaction');
  const args = read.decodeSquadsAccount(child, 'VaultBatchTransaction');
  const bytes = accounts.VaultBatchTransaction.fromArgs({ ...args, message }).serialize()[0];
  const children = [1, 2].map(i => ({ ...child, address: read.batchTransactionPda(multisig, '6', i), dataB64: bytes.toString('base64') }));
  const base = [multisigInfo(), proposalInfo(6), transactionInfo(6, 'batch'), ...children];
  const tables = vector.input.lookupTables.map(table => {
    const header = Buffer.alloc(56);
    header.writeUInt32LE(1);
    header.writeBigUInt64LE(0xffffffffffffffffn, 4);
    const data = Buffer.concat([header, ...table.addresses.map(a => new PublicKey(a).toBuffer())]);
    return { ...child, address: table.key, owner: 'AddressLookupTab1e1111111111111111111111111', dataB64: data.toString('base64') };
  });
  const extra = proposalInfo(5);
  const f = fixtureRpc([...base, ...tables, extra]);
  const addresses = base.map(row => row.address);
  const { read: parent } = await f.rpc.readVerified([...addresses, extra.address]);
  f.calls.length = 0;
  const messages = children.map(() => Buffer.from(vector.expected.compactHex, 'hex').toString('base64'));
  return { ...f, addresses, parent, messages, children, tables };
}

test('selected batch children share the exact union of named tables and pin each original account hash', async () => {
  const f = await batchContext();
  const result = await read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages);
  const tableKeys = f.tables.map(t => t.address);
  assert.equal(result.lookupTables.length, 2);
  assert.deepEqual(result.lookupTables.map(table => table.key.toBase58()), tableKeys);
  assert.deepEqual(result.read.accounts.map(row => row.address), [...f.addresses, ...tableKeys]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.options?.minContextSlot, 100);
  assert.equal(f.calls[0]?.method, 'readVerified');
  for (const address of f.addresses) {
    const original = f.store.get(address)!;
    f.store.set(address, { ...original, dataB64: Buffer.concat([Buffer.from(original.dataB64, 'base64'), Buffer.of(0)]).toString('base64') });
    await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages), /context changed/);
    f.store.set(address, original);
  }
  f.store.delete(tableKeys[1]!);
  await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages));
  f.mismatch();
  await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages), /Stop/);
});

test('a batch without tables can reuse its receipt only for checked, present accounts at the required floor', async () => {
  const f = await batchContext(false);
  const checked = await read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages, { minContextSlot: 100 });
  assert.deepEqual(checked, { read: f.parent, lookupTables: [] });
  const load = (parent: VerifiedRead, addresses = f.addresses) => read.loadVerifiedTables(f.rpc, parent, addresses, f.messages);
  await assert.rejects(load(f.parent, []), /Invalid/);
  await assert.rejects(load(f.parent, [...f.addresses, multisig]), /Invalid/);
  await assert.rejects(load(f.parent, [...f.addresses, read.proposalPda(multisig, '2')]), /Incomplete/);
  await assert.rejects(load({ ...f.parent, match: false }), /unverified/);
  await assert.rejects(load({ ...f.parent, endpoints: ['https://a.test', 'https://a.test/other'] }), /independent/);
  const absent = structuredClone(f.parent);
  absent.accounts[1]!.dataHash = createHash('sha256').update(Buffer.of(0)).digest('hex');
  await assert.rejects(load(absent), /Incomplete/);
  const duplicate = structuredClone(f.parent);
  duplicate.accounts.push(duplicate.accounts[0]!);
  await assert.rejects(load(duplicate), /Duplicate/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages, { minContextSlot: 101 }), /slot/);
  for (const [address, row] of f.store) f.store.set(address, { ...row, slot: 101 });
  const refreshed = await read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages, { minContextSlot: 101 });
  assert.ok(refreshed.read.accounts.every(row => row.slot === 101));
  assert.deepEqual(f.calls.map(call => call.options?.minContextSlot), [101, 101]);
});

test('batch union accepts exactly 100 selected and lookup accounts and repeats all keys for extension warm-up', async () => {
  const f = await batchContext();
  const addresses = [...f.addresses];
  for (let index = 3; addresses.length < 98; index++) {
    const address = read.batchTransactionPda(multisig, '6', index);
    f.store.set(address, { ...f.children[0]!, address });
    addresses.push(address);
  }
  const { read: parent } = await f.rpc.readVerified(addresses);
  const last = f.tables.at(-1)!;
  const changed = Buffer.from(last.dataB64, 'base64');
  changed.writeBigUInt64LE(100n, 12);
  f.store.set(last.address, { ...last, dataB64: changed.toString('base64') });
  f.calls.length = 0;
  const rpc: Rpc = { ...f.rpc, async readVerified(keys, options) {
    if (options?.minContextSlot === 101) {
      for (const [key, row] of f.store) f.store.set(key, { ...row, slot: 101 });
    }
    return f.rpc.readVerified(keys, options);
  } };
  const result = await read.loadVerifiedTables(rpc, parent, addresses, f.messages);
  assert.deepEqual(f.calls.map(c => [c.addresses.length, c.options?.minContextSlot]), [[100, 100], [100, 101]]);
  assert.deepEqual(f.calls[0]?.addresses, f.calls[1]?.addresses);
  assert.equal(result.read.accounts.length, 100);
  assert.ok(result.read.accounts.every(row => row.slot === 101));
});

test('batch table requests reject malformed messages, overlapping keys and more than 100 accounts before RPC', async () => {
  const f = await batchContext();
  for (const encoded of [f.messages[0]! + '!', '', Buffer.of(0, 0, 0, 0, 0, 0).toString('base64')]) {
    await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, f.addresses, [encoded]));
  }
  await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, [...f.addresses, f.tables[0]!.address], f.messages), /Invalid/);
  const add = Array.from({ length: 94 }, (_, i) => read.batchTransactionPda(multisig, '6', i + 3));
  await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, [...f.addresses, ...add], f.messages), /Invalid/);
  await assert.rejects(read.loadVerifiedTables(f.rpc, f.parent, f.addresses, f.messages, { signal: AbortSignal.abort() }), /aborted/);
  assert.equal(f.calls.length, 0);
});

function historyBank(count: number, status: (i: number) => string | null) {
  const rows = [multisigInfo(count, Math.min(count, 2))];
  for (let i = 1; i <= count; i++) {
    const state = status(i);
    if (state === null) continue;
    const header = proposalInfo(i, state);
    // The signed-I64 draft vector deliberately has a negative timestamp. Use a valid draft here.
    if (state === 'draft') {
      const p = read.decodeSquadsAccount(header, 'Proposal');
      header.dataB64 = accounts.Proposal.fromArgs({
        ...p, status: { __kind: 'Draft', timestamp: 1_700_000_000 },
      }).serialize()[0].toString('base64');
    }
    rows.push(header, transactionInfo(i));
  }
  return fixtureRpc(rows);
}

test('paired history reads all retained rows through the exact inclusive bound, newest first', async () => {
  const f = historyBank(53, i => i === 51 || i === 3 ? null : 'approved');
  const opts = { minContextSlot: 91, commitment: 'finalized', expectedTransactionIndex: '53', maxViews: 51, maxScan: 53 } as const;
  const result = await read.loadProposalHistory(f.rpc, multisig, opts);
  assert.deepEqual(result.map(r => r.index), Array.from({ length: 53 }, (_, i) => 53 - i)
    .filter(i => i !== 51 && i !== 3).map(String));
  assert.ok(f.calls.every(c => c.method === 'readVerified' && c.options?.commitment === 'finalized'));
  assert.deepEqual(f.calls.map(c => c.addresses.length), [1, 53, 99, 5, 1]);
  assert.equal(f.calls[0]!.options?.minContextSlot, 91);
  assert.ok(f.calls.slice(1).every(c => c.options?.minContextSlot === 100));
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { maxViews: 50 }), read.ProposalHistoryLimitError);
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { maxScan: 52 }), read.ProposalHistoryLimitError);
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { expectedTransactionIndex: '52' }), /index changed/);
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { minContextSlot: 101 }), /context/);
  assert.deepEqual(await read.loadProposalHistory(historyBank(0, () => null).rpc, multisig), []);
});

test('complete history fits 49 proposal pairs and the group in a 100-key read when supported', async () => {
  const f = historyBank(245, () => 'approved');
  const views = await read.loadProposalHistory(f.rpc, multisig);
  assert.deepEqual(f.calls.map(c => c.addresses.length), [1, 100, 100, 45, 99, 99, 99, 99, 99, 1]);
  assert.deepEqual(views.map(p => p.index), Array.from({ length: 245 }, (_, i) => String(245 - i)));
  for (const call of f.calls.slice(4, -1)) assert.equal(call.addresses[0], multisig);
  const limited = historyBank(13, () => 'approved');
  assert.equal((await read.loadProposalHistory(limited.rpc, multisig, { maxAccountsPerRead: 10 })).length, 13);
  assert.deepEqual(limited.calls.map(c => c.addresses.length), [1, 10, 3, 9, 9, 9, 3, 1]);
});

test('older approvals survive 1000 newer finished rows without fetching 1000 transaction payloads', async () => {
  const f = historyBank(1004, i => i <= 4 ? ['approved', 'draft', 'active', 'approved'][i - 1]! :
    ['executed', 'cancelled', 'rejected'][i % 3]!);
  const older = await read.loadProposalHistory(f.rpc, multisig, { mode: 'nonterminal', maxViews: 4 });
  assert.deepEqual(older.map(r => [r.index, r.status]), [['4', 'approved'], ['3', 'active'], ['2', 'draft'], ['1', 'approved']]);
  assert.equal(older.at(-1)!.stale, true);
  assert.ok(older.at(-1)!.executableAt !== undefined);
  assert.equal(f.calls.length, 14);
  assert.equal(f.calls.some(c => c.addresses.includes(read.transactionPda(multisig, '5'))), false);
  const mixed = await read.loadProposalHistory(f.rpc, multisig, { mode: { recent: 50 } });
  assert.deepEqual(mixed.map(p => p.index), [...Array.from({ length: 50 }, (_, n) => String(1004 - n)), '4', '3', '2', '1']);
  assert.ok(f.calls.every(c => c.method === 'readVerified' && c.addresses.length <= 100));
});

test('closed PDAs require explicit verified absence and cannot hide an older decision in a sparse scan', async () => {
  const f = historyBank(1002, i => i === 1 ? 'approved' : null);
  const opts = { mode: { recent: 2 } };
  assert.deepEqual((await read.loadProposalHistory(f.rpc, multisig, opts)).map(r => r.index), ['1']);
  for (const problem of ['hash', 'missing', 'slot', 'truncated', 'mismatch', 'same-host', 'pair']) {
    const rpc: Rpc = { ...f.rpc, async readVerified(keys, ctx) {
      const result = await f.rpc.readVerified(keys, ctx);
      if (keys[0] !== multisig) {
        if (problem === 'hash') result.read.accounts[0]!.dataHash = '0'.repeat(64);
        if (problem === 'missing') result.read.accounts.pop();
        if (problem === 'slot') result.read.accounts[0]!.slot--;
        if (problem === 'truncated') result.accounts.pop();
        if (problem === 'mismatch') result.read.match = false;
        if (problem === 'same-host') result.read.endpoints[1] = 'https://rpc-a.test.:8080/another';
        if (problem === 'pair') result.read.endpoints[1] = 'https://other.test';
      }
      return result;
    } };
    await assert.rejects(read.loadProposalHistory(rpc, multisig, opts), /receipt|count|Stop/);
  }
  assert.ok(f.calls.every(c => c.method === 'readVerified'));
});

function atIndex(item: AccountInfo, offset: number, address: Address, index: string): AccountInfo {
  const bytes = Buffer.from(item.dataB64, 'base64');
  bytes.writeBigUInt64LE(BigInt(index), offset);
  return { ...item, address, dataB64: bytes.toString('base64') };
}

test('exact historical detail never rounds a sparse index beyond safe integer range', async () => {
  const index = '9007199254740993';
  const f = fixtureRpc([atIndex(multisigInfo(), 78, multisig, index), atIndex(proposalInfo(1), 40, read.proposalPda(multisig, index), index),
    atIndex(transactionInfo(1), 72, read.transactionPda(multisig, index), index)]);
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig), read.ProposalHistoryLimitError);
  const result = await read.loadProposalHistory(f.rpc, multisig, { mode: { index } });
  assert.deepEqual(result.map(r => r.index), [index]);
  assert.deepEqual(f.calls.map(c => c.addresses.length), [1, 1, 3]);
  for (const wanted of ['9007199254740992', '9007199254740994']) {
    assert.deepEqual(await read.loadProposalHistory(f.rpc, multisig, { mode: { index: wanted } }), []);
  }
  for (const invalid of ['0', '-1', '01', '1e3', '18446744073709551616']) {
    await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { mode: { index: invalid } }), /index|u64/);
  }
});

test('changed quorum, transaction ceiling, header or payload rejects an entire scan', async () => {
  for (const change of ['threshold', 'ceiling', 'votes', 'closed', 'wrong proposal', 'wrong transaction', 'missing transaction', 'interrupted']) {
    // Force a final partial page. Target the oldest pair by PDA rather than position in the page.
    const f = historyBank(53, () => 'approved');
    const target = read.proposalPda(multisig, '1');
    const payload = read.transactionPda(multisig, '1');
    const rpc: Rpc = { ...f.rpc, async readVerified(keys, context) {
      if (keys[0] === multisig && keys.includes(target)) {
        const base = multisigInfo(53);
        if (change === 'threshold') f.store.set(multisig, { ...base, dataB64: accounts.Multisig.fromArgs({
          ...read.decodeMultisig(base), threshold: 1,
        }).serialize()[0].toString('base64') });
        if (change === 'ceiling') f.store.set(multisig, multisigInfo(54));
        if (change === 'votes') f.store.set(target, proposalInfo(1, 'executed'));
        if (change === 'closed') f.store.delete(target);
        if (change === 'wrong transaction') f.store.set(payload, { ...transactionInfo(2), address: payload });
        if (change === 'missing transaction') f.store.delete(payload);
        if (change === 'interrupted') throw new Error('Read interrupted');
      }
      return f.rpc.readVerified(keys, context);
    } };
    if (change === 'wrong proposal') f.store.set(read.proposalPda(multisig, '1'), { ...proposalInfo(2), address: read.proposalPda(multisig, '1') });
    await assert.rejects(read.loadProposalHistory(rpc, multisig), /changed|interrupted|PDA|index mismatch|missing/, change);
  }
});

test('a ceiling move invalidates an empty pending list even without payload reads', async () => {
  const f = historyBank(6, () => 'executed');
  const rpc: Rpc = { ...f.rpc, async readVerified(keys, context) {
    if (keys[0] !== multisig) f.store.set(multisig, multisigInfo(7));
    return f.rpc.readVerified(keys, context);
  } };
  await assert.rejects(read.loadProposalHistory(rpc, multisig, { mode: 'nonterminal' }), /changed/);
});

test('browser-sized concurrent reads preserve order and stay bounded', async () => {
  const f = historyBank(34, i => i === 33 ? null : i <= 29 ? 'active' : 'executed');
  let active = 0;
  let peak = 0;
  const rpc: Rpc = { ...f.rpc, async readVerified(keys, context) {
    peak = Math.max(peak, ++active);
    try {
      await new Promise(resolve => setTimeout(resolve, keys.includes(read.proposalPda(multisig, '34')) ? 4 : 0));
      return await f.rpc.readVerified(keys, context);
    } finally { active--; }
  } };
  const result = await read.loadProposalHistory(rpc, multisig, { mode: { recent: 2 }, maxAccountsPerRead: 10, concurrency: 3 });
  assert.deepEqual(result.map(row => row.index), ['34', '32', ...Array.from({ length: 29 }, (_, i) => String(29 - i))]);
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.ok(f.calls.every(c => c.addresses.length <= 10));
  for (const option of [{ maxAccountsPerRead: 2 }, { concurrency: 4 }, { maxScan: 10001 }, { maxViews: 0 }, { mode: { recent: 51 } }]) {
    await assert.rejects(read.loadProposalHistory(rpc, multisig, option), /bounds/);
  }
});

test('cancellation interrupts even a stalled adapter and never schedules a later page', async () => {
  const f = historyBank(11, () => null);
  const controller = new AbortController();
  controller.abort(new Error('Before start'));
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { signal: controller.signal }), /Before start/);
  assert.equal(f.calls.length, 0);
  const later = new AbortController();
  let observed: AbortSignal | undefined;
  const rpc: Rpc = { ...f.rpc, async readVerified(keys, context) {
    if (keys[0] === multisig) return f.rpc.readVerified(keys, context);
    observed = (context as ReadOptions & { signal: AbortSignal }).signal;
    setImmediate(() => later.abort(new Error('History timeout')));
    return new Promise(() => {});
  } };
  await assert.rejects(read.loadProposalHistory(rpc, multisig, { signal: later.signal, maxAccountsPerRead: 10 }), /History timeout/);
  assert.equal(observed?.aborted, true);
  assert.equal(f.calls.length, 1);
});

test('full-history work counts separate gaps from retained transactions and wait for final governance', async () => {
  const f = historyBank(25, i => i % 6 ? 'approved' : null);
  const steps: read.ProposalHistoryProgress[] = [];
  const result = await read.loadProposalHistory(f.rpc, multisig, {
    maxAccountsPerRead: 10, concurrency: 2, onProgress: step => steps.push(step),
  });
  assert.equal(result.length, 21);
  assert.deepEqual(steps.map(s => [s.phase, s.checked, s.total]), [
    ['indexes', 0, 25], ['indexes', 20, 25], ['indexes', 25, 25],
    ['transactions', 0, 21], ['transactions', 8, 21], ['transactions', 16, 21], ['transactions', 21, 21],
    ['final', 0, 1],
  ]);
  assert.deepEqual(f.calls.at(-1)!.addresses, [multisig]);
  for (const step of steps) assert.deepEqual(Object.keys(step).sort(), ['checked', 'phase', 'total']);
  for (const mode of ['nonterminal', { index: '2' }, { recent: 5 }] as const) {
    await read.loadProposalHistory(f.rpc, multisig, { mode, onProgress: () => assert.fail('wrong scope') });
  }
});

test('stopping at a progress boundary schedules no next page and never returns an incomplete archive', async () => {
  for (const [phase, expectedCalls] of [['indexes', 2], ['transactions', 5], ['final', 11]] as const) {
    const f = historyBank(25, () => 'approved');
    const controller = new AbortController();
    await assert.rejects(read.loadProposalHistory(f.rpc, multisig, {
      maxAccountsPerRead: 10, signal: controller.signal,
      onProgress(step) {
        if (step.phase === phase && (phase === 'final' || step.checked)) controller.abort(new Error('Stopped by user'));
      },
    }), /Stopped by user/);
    assert.equal(f.calls.length, expectedCalls, phase);
  }
});

test('an inclusive range at the u64 ceiling checks exactly 500 indexes, including every gap', async () => {
  const max = 0xffff_ffff_ffff_ffffn;
  const to = String(max), from = String(max - 499n);
  const rows = [atIndex(multisigInfo(), 78, multisig, to)];
  for (const index of [to, String(max - 2n), from, String(max - 500n)]) {
    rows.push(atIndex(proposalInfo(1, index === from ? 'executed' : 'approved'), 40, read.proposalPda(multisig, index), index),
      atIndex(transactionInfo(1), 72, read.transactionPda(multisig, index), index));
  }
  const f = fixtureRpc(rows);
  f.denyQueries();
  const reports: read.ProposalRangeEvidence[] = [];
  const work: read.ProposalHistoryProgress[] = [];
  const result = await read.loadProposalHistory(f.rpc, multisig, {
    mode: { from, to }, expectedTransactionIndex: to, maxScan: 500, maxViews: 3,
    onRangeVerified: report => reports.push(report), onProgress: step => work.push(step),
  });
  const retained = [to, String(max - 2n), from];
  assert.deepEqual(result.map(p => p.index), retained);
  assert.deepEqual(reports, [{ multisig, from, to, highest: to, checked: 500, retained,
    endpoints: ['https://rpc-a.test', 'https://rpc-b.test'] }]);
  assert.deepEqual(work.filter(s => s.phase === 'indexes').map(s => s.checked), [0, 100, 200, 300, 400, 500]);
  assert.equal(work.at(-1)!.phase, 'final');
  assert.ok(f.calls.every(c => c.method === 'readVerified'));
  assert.deepEqual(f.calls.map(c => c.addresses.length), [1, 100, 100, 100, 100, 100, 7, 1]);
  assert.deepEqual(f.calls.slice(1, 6).flatMap(c => c.addresses),
    Array.from({ length: 500 }, (_, i) => read.proposalPda(multisig, String(max - BigInt(i)))));
});

test('range bounds are canonical, inclusive, within the exact ceiling and never truncated', async () => {
  const f = historyBank(5, () => 'executed');
  const pair = { from: '2', to: '3' };
  const options = { mode: pair, expectedTransactionIndex: '5' };
  for (const invalid of [
    { mode: pair }, { ...options, mode: { from: '2' } }, { ...options, mode: { to: '2' } },
    { ...options, mode: { ...pair, index: '3' } }, { ...options, mode: { ...pair, recent: 1 } },
    { ...options, mode: { from: '4', to: '3' } }, { ...options, mode: { from: '2', to: '6' } },
    { mode: { from: '1', to: '501' }, expectedTransactionIndex: '501' },
    ...['0', '-1', '03', '1e1', '+1', ' 2', '18446744073709551616', 3, ['3']].flatMap(value => [
      { ...options, mode: { ...pair, from: value } }, { ...options, mode: { ...pair, to: value } },
      { ...options, expectedTransactionIndex: value },
    ]),
  ]) await assert.rejects(read.loadProposalHistory(f.rpc, multisig, invalid as read.ProposalHistoryOptions), /range|u64/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { ...options, expectedTransactionIndex: '4' }), /index changed/);
  for (const cap of [{ maxViews: 1 }, { maxScan: 1 }]) {
    await assert.rejects(read.loadProposalHistory(f.rpc, multisig, { ...options, ...cap }), read.ProposalHistoryLimitError);
  }
  const only = await read.loadProposalHistory(f.rpc, multisig, { ...options, mode: { from: '1', to: '1' }, maxScan: 1 });
  assert.deepEqual(only.map(p => p.index), ['1']);
});

test('bounded reads advance the slot floor after each wave and preserve newest-first order', async () => {
  const f = historyBank(20, () => 'approved');
  let slot = 100;
  const rpc: Rpc = { ...f.rpc, async readVerified(addresses, options) {
    const current = ++slot;
    const result = await f.rpc.readVerified(addresses, options);
    result.accounts = result.accounts.map(a => a && { ...a, slot: current });
    for (const receipt of result.read.accounts) receipt.slot = current;
    return result;
  } };
  const result = await read.loadProposalHistory(rpc, multisig, { mode: { from: '3', to: '17' },
    expectedTransactionIndex: '20', maxAccountsPerRead: 5, concurrency: 2, minContextSlot: 90 });
  assert.deepEqual(result.map(row => row.index), Array.from({ length: 15 }, (_, i) => String(17 - i)));
  assert.ok(f.calls.every(c => c.addresses.length <= 5));
  assert.deepEqual(f.calls.map(c => c.options?.minContextSlot), [90, 101, 101, 103, 104, 104, 106, 106, 108, 108, 110, 110, 112]);
});

test('an absent range is confirmed only after exact gaps and final governance on the same pair', async () => {
  const mode = { from: '2', to: '4' };
  for (const change of ['none', 'no receipt', 'new group', 'new endpoint', 'different header', 'different payload', 'abort']) {
    const f = historyBank(5, i => change.startsWith('different') && i === 2 ? 'executed' : null);
    const signal = new AbortController();
    const reports: read.ProposalRangeEvidence[] = [];
    const rpc: Rpc = { ...f.rpc, async readVerified(addresses, options) {
      if (addresses[0] === multisig && f.calls.length) {
        if (change === 'new group') f.store.set(multisig, multisigInfo(5, 1));
        if (change === 'different header') f.store.set(read.proposalPda(multisig, '2'), proposalInfo(2));
        const body = read.transactionPda(multisig, '2');
        if (change === 'different payload') f.store.set(body, { ...transactionInfo(3), address: body });
        if (change === 'abort') signal.abort(new Error('Stop reading'));
      }
      const result = await f.rpc.readVerified(addresses, options);
      if (change === 'no receipt' && addresses[0] !== multisig) result.read.accounts.pop();
      if (change === 'new endpoint' && f.calls.length === 3) result.read.endpoints[1] = 'https://rpc-c.test';
      return result;
    } };
    const scan = read.loadProposalHistory(rpc, multisig, { mode, expectedTransactionIndex: '5', signal: signal.signal,
      onRangeVerified: report => reports.push(report) });
    if (change === 'none') {
      assert.deepEqual(await scan, []);
      assert.deepEqual(reports, [{ multisig, ...mode, highest: '5', checked: 3, retained: [],
        endpoints: ['https://rpc-a.test', 'https://rpc-b.test'] }]);
      assert.deepEqual(f.calls.map(c => c.addresses.length), [1, 3, 1]);
    } else {
      await assert.rejects(scan, /changed|receipt|index mismatch|Stop/, change);
      assert.deepEqual(reports, []);
    }
  }
});
