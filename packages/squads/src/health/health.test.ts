import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { types } from '@sqds/multisig';
import { FindingSchema } from '@opensquadron/contracts';
import type { AccountInfo, Finding, ProposalView, Rpc, SquadronSnapshot } from '@opensquadron/contracts';
import * as squads from '@opensquadron/squads';

const key = (n: number) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const [A, B, C, D, OUT] = [key(1), key(2), key(3), key(4), key(9)];
const NOW = 1_796_400_000_000;
const options = { now: NOW, endpoint: 'https://rpc.fixture.invalid' };

function member(k: string, vote = true, execute = true, initiate = true) {
  return { key: k, initiate, vote, execute, kind: 'human' as const };
}
function snapshot(over: Partial<SquadronSnapshot> = {}): SquadronSnapshot {
  return {
    multisig: key(50), createKey: key(51), configAuthority: null, threshold: 2, timeLockSec: 3600,
    transactionIndex: '10', staleTransactionIndex: '4', rentCollector: key(52),
    members: [member(A), member(B), member(C)], vaults: [{ index: 0, address: key(53) }], spendingLimits: [], slot: 400_000_000, ...over,
  };
}
function proposal(index: string, over: Partial<ProposalView> = {}): ProposalView {
  return {
    multisig: key(50), index, kind: 'vault', status: 'approved', stale: false, statusAt: NOW - 2 * 86_400_000, executableAt: NOW - 86_400_000,
    threshold: 2, rejectCutoff: 2, approved: [A, B], rejected: [], cancelled: [], creator: A, actions: [], flags: [],
    read: { accounts: [], endpoints: ['https://a.invalid', 'https://b.invalid'], match: true },
    pdas: { transaction: key(60 + Number(index)), proposal: key(80 + Number(index)) }, ...over,
  };
}
const valid = (f: Finding) => FindingSchema.parse(f);

test('H1 time lock: zero is a review, zero over a high value is a stop, a lock passes', () => {
  assert.equal(valid(squads.checkTimeLock(snapshot(), options)).verdict, 'pass');
  const zero = squads.checkTimeLock(snapshot({ timeLockSec: 0 }), options);
  assert.equal(valid(zero).verdict, 'review');
  assert.equal(zero.check, 'health.H1.timeLock');
  assert.equal(zero.sources[0]!.source, 'chain');
  assert.equal(zero.sources[0]!.slot, 400_000_000);
  assert.equal(squads.checkTimeLock(snapshot({ timeLockSec: 0 }), { ...options, vaultValueUsd: '99999.99' }).verdict, 'review');
  assert.equal(squads.checkTimeLock(snapshot({ timeLockSec: 0 }), { ...options, vaultValueUsd: '100000' }).verdict, 'stop');
  assert.equal(squads.checkTimeLock(snapshot({ timeLockSec: 0 }), { ...options, vaultValueUsd: '5', highValueUsd: '5.0' }).verdict, 'stop');
});

test('H2 threshold: counts voters, not members', () => {
  assert.equal(valid(squads.checkThreshold(snapshot(), options)).verdict, 'pass');
  // Five members but only three vote: 2 of 3 voters is a majority.
  const watchers = [member(A), member(B), member(C), member(D, false, false), member(OUT, false, false)];
  const f = squads.checkThreshold(snapshot({ members: watchers }), options);
  assert.equal(f.verdict, 'pass');
  assert.equal(f.inputs.voters, '3');
  assert.equal(f.inputs.members, '5');
  // Threshold 1, several voters, one key votes and executes: stop.
  const solo = squads.checkThreshold(snapshot({ threshold: 1 }), options);
  assert.equal(valid(solo).verdict, 'stop');
  assert.equal(solo.inputs.soloKey, A);
  // Threshold 1, several voters, execute held by a non-voter: review.
  const split = snapshot({ threshold: 1, members: [member(A, true, false), member(B, true, false), member(C, false, true)] });
  assert.equal(squads.checkThreshold(split, options).verdict, 'review');
  // Below a majority: 2 of 5 voters.
  const five = [A, B, C, D, OUT].map(k => member(k));
  assert.equal(squads.checkThreshold(snapshot({ threshold: 2, members: five }), options).verdict, 'review');
  assert.equal(squads.checkThreshold(snapshot({ threshold: 3, members: five }), options).verdict, 'pass');
  // Votes cannot execute except through one key.
  const oneExec = snapshot({ members: [member(A, true, false), member(B, true, false), member(C, true, true)] });
  const e = squads.checkThreshold(oneExec, options);
  assert.equal(e.verdict, 'review');
  assert.equal(e.inputs.soleExecutor, C);
  // One voter, threshold 1.
  assert.equal(squads.checkThreshold(snapshot({ threshold: 1, members: [member(A)] }), options).verdict, 'review');
  // Nobody can execute.
  assert.equal(squads.checkThreshold(snapshot({ members: [member(A, true, false), member(B, true, false)] }), options).verdict, 'review');
});

test('H3 controlled multisig: any config authority is a stop', () => {
  assert.equal(valid(squads.checkControlled(snapshot(), options)).verdict, 'pass');
  const f = squads.checkControlled(snapshot({ configAuthority: D }), options);
  assert.equal(valid(f).verdict, 'stop');
  assert.equal(f.inputs.configAuthority, D);
});

test('H4 spending limits: outside members and any-recipient limits raise severity', () => {
  assert.equal(valid(squads.checkSpendingLimits(snapshot(), options)).verdict, 'pass');
  const limit = (over: Partial<SquadronSnapshot['spendingLimits'][number]> = {}) => ({
    address: key(70), vaultIndex: 0, mint: 'SOL' as const, amount: '1000000000', remaining: '1000000000', period: 'day' as const, members: [A], destinations: [D], ...over,
  });
  assert.equal(valid(squads.checkSpendingLimits(snapshot({ spendingLimits: [limit()] }), options)).verdict, 'review');
  const outside = squads.checkSpendingLimits(snapshot({ spendingLimits: [limit({ members: [OUT] })] }), options);
  assert.equal(outside.verdict, 'stop');
  assert.equal(outside.inputs.membersOutsideMultisig, OUT);
  const anyoneSmall = squads.checkSpendingLimits(snapshot({ spendingLimits: [limit({ destinations: [] })] }), options);
  assert.equal(anyoneSmall.verdict, 'review');
  assert.equal(anyoneSmall.inputs.anyRecipient, key(70));
  const anyoneLarge = squads.checkSpendingLimits(snapshot({ spendingLimits: [limit({ destinations: [], amount: '10000000000' })] }), options);
  assert.equal(anyoneLarge.verdict, 'stop');
  const tokenCap = snapshot({ spendingLimits: [limit({ mint: D, amount: '500', destinations: [] })] });
  assert.equal(squads.checkSpendingLimits(tokenCap, { ...options, largeSpendingLimit: { [D]: '500' } }).verdict, 'stop');
});

test('H5 approved but unexecuted: stale approvals stop, lingering approvals review', () => {
  const s = snapshot();
  assert.equal(squads.checkApprovedUnexecuted(s, undefined, options).verdict, 'review');
  assert.equal(valid(squads.checkApprovedUnexecuted(s, [], options)).verdict, 'pass');
  const executed = proposal('8', { status: 'executed' });
  assert.equal(squads.checkApprovedUnexecuted(s, [executed], options).verdict, 'pass');
  const fresh = proposal('9', { statusAt: NOW - 60_000, executableAt: NOW + 3_600_000 });
  assert.equal(squads.checkApprovedUnexecuted(s, [fresh], options).verdict, 'pass');
  const lingering = squads.checkApprovedUnexecuted(s, [fresh, proposal('7')], options);
  assert.equal(valid(lingering).verdict, 'review');
  assert.equal(lingering.inputs.lingering, '7');
  const stale = squads.checkApprovedUnexecuted(s, [proposal('3', { stale: true }), proposal('7')], options);
  assert.equal(stale.verdict, 'stop');
  assert.equal(stale.inputs.staleApproved, '3');
  // A stale config transaction never executes.
  assert.equal(squads.checkApprovedUnexecuted(s, [proposal('3', { stale: true, kind: 'config', executableAt: undefined })], options).verdict, 'pass');
});

function innerMessage(ixs: { program: PublicKey; data: number[] }[]): string {
  const keys = [new PublicKey(key(20)), ...ixs.map(i => i.program)];
  return types.transactionMessageBeet.serialize({
    numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 0, accountKeys: keys,
    instructions: ixs.map((ix, i) => ({ programIdIndex: i + 1, accountIndexes: [0], data: ix.data })),
    addressTableLookups: [],
  })[0].toString('base64');
}
const system = new PublicKey(squads.SYSTEM_PROGRAM_ID);
const transferData = [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];

function nonceAccount(authority: string, nonce: string, state = 1): AccountInfo {
  const data = Buffer.alloc(80);
  data.writeUInt32LE(1, 0); data.writeUInt32LE(state, 4);
  new PublicKey(authority).toBuffer().copy(data, 8);
  new PublicKey(nonce).toBuffer().copy(data, 40);
  data.writeBigUInt64LE(5000n, 72);
  return { address: key(90), owner: squads.SYSTEM_PROGRAM_ID, lamports: '1447680', executable: false, dataB64: data.toString('base64'), slot: 400_000_000 };
}

test('H6 durable nonce: signature scan, member nonce accounts and inner messages', () => {
  const s = snapshot();
  const complete = { accounts: { found: [] }, signatures: { proposalsScanned: 2, hits: [] } };
  const p = [proposal('7', { innerMessageB64: innerMessage([{ program: system, data: transferData }]) })];
  const clean = squads.checkDurableNonce(s, p, complete, options);
  assert.equal(valid(clean).verdict, 'pass');
  // Nothing was read: a review that names what did not run, never a pass.
  const blind = squads.checkDurableNonce(s, undefined, undefined, options);
  assert.equal(blind.verdict, 'review');
  assert.match(blind.inputs.notRun!, /signature scan/);
  assert.equal(blind.code, 'NONCE_USE');
  // (a) a durable-nonce approval on a proposal account.
  const hit = squads.checkDurableNonce(s, p, { ...complete, signatures: { proposalsScanned: 1, hits: [{ proposalIndex: '7', signature: 'sig', reason: 'advanceNonceFirst' }] } }, options);
  assert.equal(valid(hit).verdict, 'stop');
  assert.match(hit.inputs.signatureHits!, /^7:advanceNonceFirst:sig/);
  // (b) a nonce account a member can use.
  const acct = squads.checkDurableNonce(s, p, { ...complete, accounts: { found: [{ address: key(90), authority: A, nonce: key(91) }] } }, options);
  assert.equal(valid(acct).verdict, 'review');
  assert.equal(acct.inputs.memberNonceAccounts, '1');
  // (c) an inner message that creates a nonce account.
  const init = [proposal('7', { innerMessageB64: innerMessage([{ program: system, data: [6, 0, 0, 0] }, { program: system, data: [7, 0, 0, 0] }]) })];
  const inner = squads.checkDurableNonce(s, init, complete, options);
  assert.equal(valid(inner).verdict, 'review');
  assert.equal(inner.inputs.innerNonceProposals, '7:initialize+authorize');
});

test('H6 helpers: inner message ops, nonce account decoding, wire transactions, signature scan', async () => {
  assert.deepEqual(squads.nonceOpsInMessage(innerMessage([{ program: system, data: [4, 0, 0, 0] }, { program: system, data: [5, 0, 0, 0, 1] }, { program: system, data: transferData }])), ['advance', 'withdraw']);
  // A program that is not System never counts, whatever its first four data bytes.
  assert.deepEqual(squads.nonceOpsInMessage(innerMessage([{ program: new PublicKey(key(30)), data: [4, 0, 0, 0] }])), []);
  const undecodable = squads.innerNonceHits([proposal('7', { innerMessageB64: 'AAAA' })]);
  assert.deepEqual(undecodable, { hits: [], undecodable: ['7'] });

  const parsed = squads.parseNonceAccount(nonceAccount(A, key(91)));
  assert.deepEqual(parsed, { address: key(90), authority: A, nonce: key(91) });
  assert.equal(squads.parseNonceAccount(nonceAccount(A, key(91), 0)), null);
  assert.equal(squads.parseNonceAccount({ ...nonceAccount(A, key(91)), owner: key(5) }), null);

  const calls: unknown[] = [];
  const rpc = {
    endpoint: 'https://rpc.fixture.invalid',
    async getProgramAccounts(program: string, filters: unknown[]) {
      calls.push([program, filters]);
      return JSON.stringify(filters).includes(A) ? [nonceAccount(A, key(91))] : [];
    },
  } as unknown as Rpc;
  const found = await squads.findMemberNonceAccounts(rpc, [A, B]);
  assert.equal(found.length, 1);
  assert.deepEqual(calls[0], [squads.SYSTEM_PROGRAM_ID, [{ dataSize: 80 }, { memcmp: { offset: 8, bytesB58: A } }]]);

  const advance = new Transaction({ feePayer: new PublicKey(A), recentBlockhash: key(91) }).add(SystemProgram.nonceAdvance({ noncePubkey: new PublicKey(key(90)), authorizedPubkey: new PublicKey(A) }));
  const plain = new Transaction({ feePayer: new PublicKey(A), recentBlockhash: key(92) }).add(SystemProgram.transfer({ fromPubkey: new PublicKey(A), toPubkey: new PublicKey(B), lamports: 1 }));
  const wire = (t: Transaction) => parseWire(t);
  function parseWire(t: Transaction) { return squads.parseWireTransaction(t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64')); }
  assert.equal(squads.advancesNonceFirst(wire(advance)), true);
  assert.equal(squads.advancesNonceFirst(wire(plain)), false);

  const txs: Record<string, ReturnType<typeof wire>> = { s1: wire(advance), s2: wire(plain), s3: { recentBlockhash: key(91), instructions: wire(plain).instructions } };
  const history = {
    async signaturesFor() { return Object.keys(txs).map(signature => ({ signature, failed: false })); },
    async transaction(signature: string) { return txs[signature] ?? null; },
  };
  const scan = await squads.scanProposalSignatures(history, [proposal('7')], { nonceValues: [key(91)] });
  assert.equal(scan.proposalsScanned, 1);
  assert.deepEqual(scan.hits.map(h => [h.signature, h.reason]), [['s1', 'advanceNonceFirst'], ['s3', 'nonceBlockhash']]);
});

test('H7 rent collector: none is the lowest-severity flag', () => {
  assert.equal(valid(squads.checkRentCollector(snapshot(), options)).verdict, 'pass');
  const f = squads.checkRentCollector(snapshot({ rentCollector: null }), options);
  assert.equal(valid(f).verdict, 'review');
  assert.equal(f.inputs.rentCollector, 'none');
});

test('compareExact is exact', () => {
  assert.equal(squads.compareExact('100000', '99999.999999999999999999'), 1);
  assert.equal(squads.compareExact('1.50', '1.5'), 0);
  assert.equal(squads.compareExact('-1', '0'), -1);
  assert.equal(squads.compareExact('-2', '-1'), -1);
  assert.throws(() => squads.compareExact('1e3', '1'));
});

test('healthFindings returns H1 to H7 in order and every finding validates', () => {
  const found = squads.healthFindings(snapshot(), {}, options);
  assert.deepEqual(found.map(f => f.check.split('.')[1]), ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7']);
  found.forEach(valid);
});

test('recorded mainnet snapshots produce findings for all seven checks', () => {
  const receipt = JSON.parse(readFileSync(new URL('../read/evidence/mainnet.json', import.meta.url), 'utf8')) as { results: { snapshot: SquadronSnapshot }[] };
  assert.equal(receipt.results.length, 3);
  for (const { snapshot: s } of receipt.results) {
    const found = squads.healthFindings(s, {}, { now: NOW, endpoint: 'https://api.mainnet-beta.solana.com' });
    assert.equal(found.length, 7);
    found.forEach(valid);
    assert.equal(found[0]!.verdict, 'review'); // each recorded multisig has a zero time lock
    assert.equal(found[2]!.verdict, 'pass');
  }
});
