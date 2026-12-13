import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PublicKey, SYSVAR_RECENT_BLOCKHASHES_PUBKEY, SYSVAR_RENT_PUBKEY, SystemProgram, Transaction } from '@solana/web3.js';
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

const system = new PublicKey(squads.SYSTEM_PROGRAM_ID);
const sourceVault = squads.vaultPda(key(50), 0);
const transferData = [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
const advanceData = [4, 0, 0, 0];
const authorizeData = [7, 0, 0, 0, ...new PublicKey(A).toBytes()];
const initializeData = [6, 0, 0, 0, ...new PublicKey(A).toBytes()];
function innerMessage(ixs: { program?: PublicKey; data: number[]; accounts?: number[] }[], signer = sourceVault): string {
  const keys = [new PublicKey(signer), new PublicKey(key(90)), new PublicKey(B),
    SYSVAR_RECENT_BLOCKHASHES_PUBKEY, SYSVAR_RENT_PUBKEY, ixs[0]?.program ?? system];
  const accounts: Record<number, number[]> = { 2: [0, 2], 4: [1, 3, 0], 5: [1, 2, 3, 4, 0], 6: [1, 3, 4], 7: [1, 0] };
  return types.transactionMessageBeet.serialize({
    numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 2, accountKeys: keys,
    instructions: ixs.map(ix => ({ programIdIndex: 5, accountIndexes: ix.accounts ?? accounts[ix.data[0]!] ?? [], data: ix.data })),
    addressTableLookups: [],
  })[0].toString('base64');
}

const observed = snapshot({ transactionIndex: '1', staleTransactionIndex: '0', vaults: [{ index: 0, address: sourceVault }] });
const checked = { checkedMembers: [A, B, C], found: [] };
const row = proposal('1', {
  vaultIndex: 0, innerMessageB64: innerMessage([{ data: transferData }]),
  pdas: { proposal: squads.proposalPda(observed.multisig, '1'), transaction: squads.transactionPda(observed.multisig, '1') },
});

/** Artificial public wire identifiers, without a keypair or actual signatures. */
function packet(id: number, o: { advance?: boolean; signer?: string; recipient?: string; hash?: string; failed?: boolean } = {}) {
  const fromPubkey = new PublicKey(o.signer ?? A);
  const t = new Transaction({ feePayer: fromPubkey, recentBlockhash: o.hash ?? key(92) });
  if (o.advance) t.add(SystemProgram.nonceAdvance({ noncePubkey: new PublicKey(key(90)), authorizedPubkey: fromPubkey }));
  t.add(SystemProgram.transfer({ fromPubkey, toPubkey: new PublicKey(o.recipient ?? row.pdas.proposal), lamports: 1 }));
  const raw = t.serialize({ requireAllSignatures: false, verifySignatures: false });
  raw[64] = id;
  const encoded = raw.toString('base64');
  const tx = { ...squads.parseWireTransaction(encoded), failed: o.failed ?? false };
  return { entry: { signature: tx.wire!.signature, failed: tx.failed }, tx, encoded };
}
function records(...packets: ReturnType<typeof packet>[]): squads.HealthHistory {
  return {
    async signaturesFor(target, limit) {
      assert.equal(target, row.pdas.proposal);
      return packets.slice(0, limit).map(p => p.entry);
    },
    async transaction(id) { return packets.find(p => p.entry.signature === id)?.tx ?? null; },
  };
}
const goodHistory = () => records(packet(1));
const scanned = (history = goodHistory(), o?: squads.ScanOptions) => squads.scanProposalSignatures(history, [row], o);
const result = (nonce: squads.NonceEvidence, proposals = [row]) => valid(squads.checkDurableNonce(observed, proposals, nonce, options));

function nonceAccount(authority: string, nonce: string, state = 1): AccountInfo {
  const data = Buffer.alloc(80);
  data.writeUInt32LE(1, 0); data.writeUInt32LE(state, 4);
  new PublicKey(authority).toBuffer().copy(data, 8);
  new PublicKey(nonce).toBuffer().copy(data, 40);
  data.writeBigUInt64LE(5000n, 72);
  return { address: key(90), owner: squads.SYSTEM_PROGRAM_ID, lamports: '1447680', executable: false, dataB64: data.toString('base64'), slot: 400_000_000 };
}

test('H6 requires a complete bounded negative sample and names each missing part', async () => {
  const signatures = await scanned();
  const full = { accounts: checked, signatures };
  assert.equal(signatures.proposalsScanned, 1);
  assert.equal(signatures.coverage?.limit, 25);
  assert.equal(result(full).verdict, 'pass');
  assert.equal(result(full).inputs.membersChecked, '3');
  const blind = squads.checkDurableNonce(observed, undefined, undefined, options);
  assert.equal(blind.verdict, 'review');
  assert.match(blind.inputs.notRun!, /signature scan/);
  assert.match(blind.inputs.notRun!, /member nonce accounts/);
  assert.match(blind.inputs.notRun!, /inner messages/);
  assert.equal(blind.code, 'NONCE_USE');
  assert.equal(result({}).inputs.memberNonceAccounts, undefined);
  assert.equal(result({ signatures, accounts: { found: [] } }).verdict, 'review');
  assert.equal(result({ accounts: checked, signatures: { hits: [], proposalsScanned: 1 } }).verdict, 'review');
  assert.equal(result(full, []).verdict, 'review');
  assert.equal(result(full, [row, row]).verdict, 'review');
  assert.equal(squads.checkDurableNonce(snapshot(), [row], full, options).verdict, 'review');
  assert.equal(result({ ...full, signatures: { ...signatures, proposalsScanned: 2 } }).verdict, 'review');
  assert.equal(result({ ...full, accounts: { ...checked, checkedMembers: [A, B, B] } }).verdict, 'review');
});

test('H6 distinguishes proposal instructions from references and from account authority', async () => {
  const signatures = await scanned();
  const init = { ...row, innerMessageB64: innerMessage([{ data: initializeData }, { data: authorizeData }]) };
  const inner = result({ accounts: checked, signatures }, [init]);
  assert.equal(inner.verdict, 'review');
  assert.equal(inner.inputs.innerNonceProposals, '1:initialize+authorize');
  const authority = { address: key(90), authority: A, nonce: key(91) };
  const acct = result({ signatures, accounts: { ...checked, found: [authority] } });
  assert.equal(acct.verdict, 'review');
  assert.equal(acct.inputs.memberNonceAccounts, '1');
  assert.equal(acct.inputs.nonceAccounts, key(90) + ':' + A);
  assert.match(acct.title, /lists a current member as authority/);
  const foreign = result({ signatures, accounts: { ...checked, found: [{ ...authority, authority: OUT }] } });
  assert.equal(foreign.verdict, 'review');
  assert.equal(foreign.inputs.nonceAccounts, undefined);
  assert.equal(foreign.inputs.memberNonceAccounts, undefined);

  const failed = packet(2, { advance: true, failed: true });
  const partial = await scanned(records(failed));
  const hit = result({ signatures: partial, accounts: { found: [authority], checkedMembers: [A] } }, [init]);
  assert.equal(hit.verdict, 'stop');
  assert.equal(hit.inputs.signatureHits, '1:advanceNonceFirst:' + failed.entry.signature);
  assert.equal(hit.inputs.nonceAccounts, key(90) + ':' + A);
  assert.equal(hit.inputs.innerNonceProposals, '1:initialize+authorize');
  assert.match(hit.inputs.historyIssues!, /failed/);
  assert.match(hit.inputs.notRun!, /member nonce accounts/);
  assert.doesNotMatch(hit.title, /voted|approved|approval|signed|member/i);
});

test('H6 incomplete and unknown inner instructions cannot become a pass or erase other markers', async () => {
  const full = { accounts: checked, signatures: await scanned() };
  for (const patch of [
    { innerMessageB64: undefined }, { innerMessageB64: 'AAAA' }, { innerMessageB64: row.innerMessageB64 + 'AA==' },
    { innerMessageB64: innerMessage([{ data: [4, 0, 0, 0, 0] }]) },
    { innerMessageB64: innerMessage([{ data: [99] }]) },
    { innerMessageB64: innerMessage([{ data: advanceData, accounts: [1, 3, 2] }]) },
    { innerMessageB64: innerMessage([{ data: transferData }], OUT) },
    { innerMessageB64: innerMessage([{ program: new PublicKey(key(30)), data: advanceData }]) },
    { kind: 'batch' as const }, { vaultIndex: 1 }, { multisig: OUT },
    { pdas: { ...row.pdas, proposal: OUT } }, { pdas: { ...row.pdas, transaction: OUT } },
    { read: { ...row.read, match: false } },
    { actions: [{ kind: 'unknown' as const, programId: OUT, accounts: [], dataHex: 'ff' }] },
  ]) {
    const f = result(full, [{ ...row, ...patch }]);
    assert.equal(f.verdict, 'review');
    assert.ok(f.inputs.notRun);
    assert.equal(f.inputs.innerNonceProposals, undefined);
  }
  const mixed = result(full, [{ ...row, innerMessageB64: innerMessage([{ data: advanceData }, { data: [255] }]) }]);
  assert.equal(mixed.inputs.innerNonceProposals, '1:advance');
  assert.equal(mixed.inputs.undecodableInner, '1');
  assert.equal(mixed.verdict, 'review');
});

test('H6 helpers identify direct nonce operations and validate member nonce account fields', async () => {
  assert.deepEqual(squads.nonceOpsInMessage(innerMessage([{ data: advanceData }, { data: [5, ...transferData.slice(1)] },
    { data: transferData }])), ['advance', 'withdraw']);
  assert.deepEqual(squads.nonceOpsInMessage(innerMessage([{ program: new PublicKey(key(30)), data: advanceData }])), []);
  const undecodable = squads.innerNonceHits([{ ...row, innerMessageB64: 'AAAA' }]);
  assert.deepEqual(undecodable, { hits: [], undecodable: ['1'] });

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

  assert.equal(squads.parseNonceAccount({ ...nonceAccount(A, key(91)), executable: true }), null);
  assert.equal(squads.parseNonceAccount({ ...nonceAccount(A, key(91)), dataB64: 'AA==' }), null);
});

test('H6 wire marker and stored hash match stay distinct', async () => {
  const advance = packet(1, { advance: true });
  const plain = packet(2);
  const blockhash = packet(3, { hash: key(91) });
  assert.equal(advance.entry.signature, '1'.repeat(63) + '2');
  assert.equal(squads.advancesNonceFirst(advance.tx), true);
  assert.equal(squads.advancesNonceFirst(plain.tx), false);
  assert.throws(() => squads.parseWireTransaction(advance.encoded + 'AAAA'));
  const scan = await scanned(records(advance, plain, blockhash), { nonceValues: [key(91)] });
  assert.equal(scan.proposalsScanned, 1);
  assert.deepEqual(scan.hits.map(h => [h.signature, h.reason]), [
    [advance.entry.signature, 'advanceNonceFirst'], [blockhash.entry.signature, 'nonceBlockhash'],
  ]);
});

test('H6 missing, refused, failed, unbound and truncated records leave the sample incomplete', async () => {
  const ref = packet(1);
  const failed = packet(2, { failed: true });
  const unexpected = packet(3, { signer: OUT });
  const mismatch = packet(4, { advance: true, recipient: B });
  for (const history of [
    { ...goodHistory(), transaction: async () => null },
    { ...goodHistory(), transaction: async () => ({ ...ref.tx, recentBlockhash: '' }) },
    { ...goodHistory(), transaction: async () => ({ ...ref.tx, failed: undefined }) },
    { ...goodHistory(), transaction: async () => packet(2, { advance: true }).tx },
    { ...goodHistory(), transaction: async () => { throw new Error('private URL'); } },
    { ...goodHistory(), signaturesFor: async () => { throw new Error('private URL'); } },
    records(failed), records(unexpected), records(mismatch), records(ref, ref), records(),
  ]) {
    const f = result({ accounts: checked, signatures: await scanned(history) });
    assert.equal(f.verdict, 'review');
    assert.match(f.inputs.notRun!, /signature scan/);
    assert.equal(f.inputs.signatureHits, undefined);
    assert.doesNotMatch(JSON.stringify(f), /private URL/);
  }
  const capped = await scanned(goodHistory(), { perProposal: 1 });
  assert.deepEqual(capped.coverage?.incomplete, ['truncated']);
  assert.equal(result({ accounts: checked, signatures: capped }).verdict, 'review');
  const first = packet(2, { advance: true });
  const partial = await scanned({ ...records(first, ref), transaction: async id => id === first.entry.signature ? first.tx : null });
  assert.equal(partial.proposalsScanned, 0);
  assert.equal(partial.coverage?.references, 2);
  assert.equal(partial.coverage?.inspected, 1);
  assert.equal(partial.hits.length, 1);
  assert.equal(result({ accounts: checked, signatures: partial }).verdict, 'stop');
});

test('H6 a refused member read keeps earlier observations, and cancellation and disagreement propagate', async () => {
  const calls: number[] = [];
  const rpc = { async getProgramAccounts() {
    calls.push(calls.length);
    if (calls.length === 1) return [nonceAccount(A, key(91))];
    throw new Error('refused');
  } } as unknown as Rpc;
  const evidence = await squads.readMemberNonceEvidence(rpc, [A, B, C]);
  assert.equal(calls.length, 2);
  assert.deepEqual(evidence.checkedMembers, [A]);
  assert.equal(evidence.found.length, 1);
  const f = result({ accounts: evidence, signatures: await scanned() });
  assert.equal(f.inputs.membersChecked, '1');
  assert.equal(f.inputs.memberNonceAccounts, '1');
  assert.equal(f.verdict, 'review');
  assert.match(f.inputs.notRun!, /member nonce accounts/);
  await assert.rejects(squads.findMemberNonceAccounts(rpc, [A]), /refused/);
  const invalid = { async getProgramAccounts() { return [nonceAccount(OUT, key(91))]; } } as unknown as Rpc;
  assert.deepEqual(await squads.readMemberNonceEvidence(invalid, [A]), { checkedMembers: [], found: [] });
  const controller = new AbortController();
  const cancelled = { async getProgramAccounts() { controller.abort(); return []; } } as unknown as Rpc;
  await assert.rejects(squads.readMemberNonceEvidence(cancelled, [A], { signal: controller.signal }), { name: 'AbortError' });
  const disagree = async () => { throw Object.assign(new Error('stop'), { code: 'ENDPOINT_MISMATCH' }); };
  await assert.rejects(squads.readMemberNonceEvidence({ getProgramAccounts: disagree } as unknown as Rpc, [A]), /stop/);
  await assert.rejects(scanned({ ...goodHistory(), transaction: disagree }), /stop/);
});

test('H6 cancellation during a pending read stops the sample before another call', async () => {
  const controller = new AbortController();
  let active: AbortSignal | undefined;
  const read = squads.readMemberNonceEvidence({
    getProgramAccounts: (_program: string, _filters: unknown[], options: { signal?: AbortSignal }) => {
      active = options.signal;
      return new Promise<never>(() => {});
    },
  } as unknown as Rpc, [A, B], { signal: controller.signal });
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.equal(active?.aborted, true);

  const tx = new AbortController();
  const pending = scanned({ ...goodHistory(), transaction: () => new Promise<never>(() => {}) }, { signal: tx.signal });
  await new Promise(resolve => setImmediate(resolve));
  tx.abort();
  await assert.rejects(pending, { name: 'AbortError' });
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
