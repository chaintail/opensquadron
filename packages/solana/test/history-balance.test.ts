import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VerifiedTransactionReadSchema } from '@opensquadron/contracts';
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM, type HistoryBalanceTarget } from '../src/index.ts';
import { parseWire, wireNumber } from '../src/wire.ts';
import { A, B, ENDPOINTS, MINT, SIG, SYS, fixture } from './support.ts';

const id = '1'.repeat(63) + '2';
const sol = { kind: 'sol', address: B } as const;
const token = { kind: 'token', address: B, mint: MINT, program: TOKEN_PROGRAM, owner: A, decimals: 6 } as const;
const options = (balanceFor: HistoryBalanceTarget) => ({ commitment: 'finalized', includeStaticHeader: true, balanceFor } as const);
const maximum = 18_446_744_073_709_551_615n;
const huge = 9_007_199_254_740_993n;
const observed = (a: bigint, b: bigint) => ({ kind: 'observed', beforeRaw: String(a), afterRaw: String(b) });
const absent = (reason: string) => ({ kind: 'unavailable', reason });
function account(amount: bigint, accountIndex = 1, programId: string = token.program) {
  return {
    accountIndex, owner: A, mint: MINT, programId,
    uiTokenAmount: { decimals: 6, amount: String(amount), uiAmount: -30.001, uiAmountString: 'ignore me' },
  };
}

function transaction() {
  return {
    slot: 30, version: 'legacy',
    meta: {
      err: null, status: { Ok: null }, fee: 5_000,
      preBalances: [1_000_000n, huge, 1n], postBalances: [994_999n, huge + 1n, 1n],
      preTokenBalances: [account(maximum)], postTokenBalances: [account(maximum - 1n)],
      innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 2, accounts: [0, 1], data: '43k' }] }],
    },
    transaction: {
      signatures: [id],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        accountKeys: [A, B, SYS], recentBlockhash: MINT,
        instructions: [
          { programIdIndex: 2, accounts: [0, 1], data: '12' },
          { programIdIndex: 2, accounts: [1], data: '' },
        ],
      },
    },
  };
}

async function inspect(left: unknown, target: HistoryBalanceTarget = sol, right: unknown = left, signature = id) {
  const { rpc, calls } = fixture(({ endpoint }) => endpoint === ENDPOINTS[0] ? left : right);
  const result = await rpc.getTransactionVerified(signature, options(target));
  assert.deepEqual(calls.map(call => call.endpoint).sort(), ENDPOINTS);
  for (const { method, params } of calls) {
    assert.equal(method, 'getTransaction');
    assert.deepEqual(params, [signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 1 }]);
  }
  return result;
}

test('wire tagging keeps the public lossless values identical and distinguishes escaped strings and numeric scalars', () => {
  const text = String.raw`[{"0123" : "s", "s":"\u0031", "1":18446744073709551615, "value":"a\"3:123"}, ["s1",123, "123", 1.54e-9, -0]]`;
  const [row, list] = parseWire(text, true) as [Record<string, string>, string[]];
  assert.deepEqual([row, list], parseWire(text));
  assert.deepEqual(row, { '0123': 's', s: '1', '1': String(maximum), value: 'a"3:123' });
  assert.equal(wireNumber(row, '1'), true);
  assert.equal(wireNumber(row, 's'), false);
  assert.deepEqual(list.map((_, i) => wireNumber(list, i)), [false, true, false, true, true]);
});

test('one paired finalized read observes one lamport above 2^53, zero and loss including fees independently of opaque CPI', async () => {
  const row = transaction();
  const res = await inspect(row);
  assert.deepEqual(res.balance, observed(huge, huge + 1n));
  assert.deepEqual(res.read, { match: true, endpoints: ENDPOINTS });
  assert.deepEqual(res.staticHeader, row.transaction.message.header);
  assert.deepEqual((await inspect(row, { ...sol, address: A })).balance, observed(1_000_000n, 994_999n));
  assert.deepEqual((await inspect(row, { ...sol, address: MINT })).balance, absent('unrelated'));
  for (const [pre, post] of [[0n, 0n], [0n, 1n], [maximum, 0n], [maximum, maximum]] as const) {
    row.meta.preBalances[1] = pre;
    row.meta.postBalances[1] = post;
    assert.deepEqual((await inspect(row)).balance, observed(pre, post));
  }
});

test('token balances are selected by index and raw u64 on each side for either supported program', async () => {
  for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const row = transaction();
    row.meta.preTokenBalances = [account(0n, 0), account(maximum, 1, program)];
    row.meta.postTokenBalances = [account(maximum - 1n, 1, program), account(1n, 0)];
    const other = structuredClone(row);
    other.meta.postTokenBalances[0]!.uiTokenAmount.uiAmountString = '1.5000';
    other.meta.postTokenBalances.reverse();
    assert.deepEqual((await inspect(row, { ...token, program }, other)).balance, observed(maximum, maximum - 1n));
    row.meta.postTokenBalances = [account(maximum, 1, program)];
    assert.deepEqual((await inspect(row, { ...token, program })).balance, observed(maximum, maximum));
    row.meta.preTokenBalances = [account(0n, 1, program)];
    row.meta.postTokenBalances = [account(1n, 1, program)];
    assert.deepEqual((await inspect(row, { ...token, program })).balance, observed(0n, 1n));
  }
});

test('missing token rows are distinct from measured zero, including first and last appearances', async () => {
  const row = transaction();
  for (const missing of [null, undefined, [], [account(500n, 0)]]) {
    const pre = { ...row, meta: { ...row.meta, preTokenBalances: missing } };
    const post = { ...row, meta: { ...row.meta, postTokenBalances: missing } };
    assert.deepEqual((await inspect(pre, token)).balance, absent('token-before'));
    assert.deepEqual((await inspect(post, token)).balance, absent('token-after'));
  }
  assert.deepEqual((await inspect({ ...row, meta: { err: null } }, token)).balance, absent('missing'));
  assert.deepEqual((await inspect({ ...row, meta: { err: null } })).balance, absent('missing'));
});

test('ambiguous or mistyped amounts, duplicate indexes and incomplete or changed identity yield no token observation', async () => {
  const row = transaction();
  const valid = account(1n);
  for (const field of ['preTokenBalances', 'postTokenBalances']) {
    const check = async (entries: unknown[], reason = 'invalid') => {
      const result = await inspect({ ...row, meta: { ...row.meta, [field]: entries } }, token);
      assert.deepEqual(result.balance, absent(reason));
    };
    for (const patch of [
      { mint: A }, { owner: SYS }, { programId: TOKEN_2022_PROGRAM }, { owner: undefined }, { programId: null }, { mint: undefined },
      ...[5, 256, '6', null, undefined].map(decimals => ({ uiTokenAmount: { ...valid.uiTokenAmount, decimals } })),
    ]) await check([{ ...valid, ...patch }], 'identity');
    for (const amount of [null, undefined, 1, huge, -1, '-1', '01', '1.25', '1e2', String(maximum + 1n)]) {
      await check([{ ...valid, uiTokenAmount: { ...valid.uiTokenAmount, amount } }]);
    }
    for (const accountIndex of [-1, '1', 1.5, 3, 256, null, undefined]) await check([{ ...valid, accountIndex }]);
    await check([valid, valid]);
    await check([account(1n, 0), valid, account(2n, 0)]);
  }
});

test('SOL requires two complete aligned JSON u64 arrays and a writable key to show any movement', async () => {
  const row = transaction();
  for (const field of ['preBalances', 'postBalances']) {
    for (const list of [[], [1, 2], [1, 2, 3, 4], [1, '123', 3], [1, -1, 3], [1, maximum + 1n, 3], [1, 0, 2.1], [null, 2, 3]]) {
      const result = await inspect({ ...row, meta: { ...row.meta, [field]: list } });
      assert.deepEqual(result.balance, absent('invalid'));
    }
  }
  row.transaction.message.header.numReadonlyUnsignedAccounts = 2;
  assert.deepEqual((await inspect(row)).balance, absent('invalid'));
  assert.deepEqual((await inspect(row, token)).balance, absent('invalid'));
});

test('static v0 and v1 retain exact evidence only with a complete, comparable context', async () => {
  const row = transaction();
  const make = (version: number, fields: object) => ({
    ...row, version, transaction: { ...row.transaction, message: { ...row.transaction.message, ...fields } },
  });
  const v0 = make(0, { addressTableLookups: [] });
  assert.deepEqual((await inspect(v0)).balance, observed(huge, huge + 1n));
  const v1 = (priorityFee: bigint | string) => make(1, { transactionConfig: {
    priorityFee, computeUnitLimit: 20_000, heapSize: null, loadedAccountsDataSizeLimit: null,
  } });
  assert.deepEqual((await inspect(v1(huge))).balance, observed(huge, huge + 1n));
  assert.deepEqual((await inspect(v1(String(huge)))).balance, absent('invalid'));
  assert.deepEqual((await inspect(v1(huge), sol, v1(huge + 1n))).balance, absent('different'));
});

function loaded() {
  const row = transaction();
  const message = {
    ...row.transaction.message, accountKeys: [A, SYS],
    addressTableLookups: [
      { accountKey: TOKEN_PROGRAM, writableIndexes: [3], readonlyIndexes: [2] },
      { accountKey: TOKEN_2022_PROGRAM, writableIndexes: [2], readonlyIndexes: [] as number[] },
    ],
    instructions: [{ programIdIndex: 1, accounts: [0, 3, 2, 4], data: '2a' }],
  };
  const meta = {
    ...row.meta, loadedAddresses: { writable: [MINT, B], readonly: [TOKEN_PROGRAM] },
    innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 4, accounts: [2, 3], data: '34' }] }],
    preBalances: [11_000n, 1n, 5_000n, huge, 1n], postBalances: [6_000n, 1n, 4_999n, huge + 1n, 1n],
    preTokenBalances: [account(0n, 3)], postTokenBalances: [account(1n, 3)],
  };
  return { ...row, transaction: { ...row.transaction, message }, meta, version: 0 };
}

test('v0 resolves all writable keys before readonly keys and does not expose a static header', async () => {
  const row = loaded();
  const res = await inspect(row, token);
  assert.deepEqual(res.balance, observed(0n, 1n));
  assert.equal(res.staticHeader, null);
  assert.deepEqual((await inspect(row)).balance, observed(huge, huge + 1n));
  for (const change of [
    (x: typeof row) => x.meta.loadedAddresses.writable.reverse(),
    (x: typeof row) => { x.transaction.message.addressTableLookups[0]!.writableIndexes = [7]; },
  ]) {
    const other = structuredClone(row);
    change(other);
    const disagree = await inspect(row, token, other);
    assert.equal(disagree.read.match, false);
    assert.deepEqual(disagree.balance, absent('different'));
  }
});

test('missing, ambiguous or inconsistent v0 loaded keys cannot produce a balance', async () => {
  const changes: ((x: ReturnType<typeof loaded>) => void)[] = [
    x => { x.meta.loadedAddresses.writable[1] = A; },
    x => { x.meta.loadedAddresses.readonly = []; },
    x => { x.meta.loadedAddresses.writable.pop(); },
    x => { x.transaction.message.addressTableLookups.length = 0; },
    x => { x.transaction.message.addressTableLookups[0]!.writableIndexes = [2]; },
    x => { x.transaction.message.addressTableLookups[1]!.accountKey = TOKEN_PROGRAM; },
    x => { x.transaction.message.instructions[0]!.programIdIndex = 4; },
    x => { x.meta.innerInstructions[0]!.instructions[0]!.accounts = [2, 5]; },
    x => { x.meta.innerInstructions.push(...x.meta.innerInstructions); },
    x => { x.meta.innerInstructions[0]!.index++; },
    x => { x.transaction.message.instructions[0]!.data = '0'; },
    x => { Object.assign(x.transaction.message, { addressTableLookups: undefined }); },
    x => { Object.assign(x, { version: '0' }); },
  ];
  for (const change of changes) {
    const row = loaded();
    change(row);
    assert.deepEqual((await inspect(row, token)).balance, absent('invalid'), String(change));
  }
});

test('missing, failed, malformed or incomplete transactions do not reveal balances', async () => {
  const row = transaction();
  assert.deepEqual((await inspect(null)).balance, absent('missing'));
  assert.deepEqual((await inspect({ ...row, meta: null })).balance, absent('missing'));
  assert.deepEqual((await inspect({ ...row, version: undefined })).balance, absent('context'));
  assert.deepEqual((await inspect({ ...row, meta: { ...row.meta, err: 'failed' } })).balance, absent('failed'));
  for (const bad of [
    { ...row, slot: 0 }, { ...row, slot: '30' },
    { ...row, meta: { ...row.meta, status: { Err: 'failed' } } },
    { ...row, transaction: { ...row.transaction, message: { ...row.transaction.message, instructions: [{ programIdIndex: '2', accounts: [], data: '' }] } } },
  ]) assert.deepEqual((await inspect(bad)).balance, absent('invalid'));
  for (const signature of [SIG, '2'.repeat(64), 'z'.repeat(88)]) {
    const bad = { ...row, transaction: { ...row.transaction, signatures: [signature] } };
    assert.deepEqual((await inspect(bad, sol, bad, signature)).balance, absent('invalid'));
  }
  await assert.rejects(inspect(row, sol, row, SIG), /signature mismatch/);
});

test('disagreement about the complete pair, slot or signed message suppresses every amount on the opt-in read', async () => {
  const row = transaction();
  const changed = { ...row.meta, preBalances: [1n, 0n, 1n], postBalances: [1n, 1n, 1n] };
  for (const other of [
    null, { ...row, slot: 31 }, { ...row, meta: changed }, { ...row, meta: { ...row.meta, postBalances: null } },
    { ...row, transaction: { ...row.transaction, message: { ...row.transaction.message, recentBlockhash: SYS } } },
  ]) {
    const result = await inspect(row, sol, other);
    assert.deepEqual(result, { read: { match: false, endpoints: ENDPOINTS }, staticHeader: null, transaction: null, balance: absent('different') });
  }
  const moved = { ...row.meta, preTokenBalances: [account(2n)], postTokenBalances: [account(1n)] };
  assert.deepEqual((await inspect(row, token, { ...row, meta: moved })).balance, absent('different'));
});

test('generic and header-only reads keep their contract when balances disagree or are missing', async () => {
  const original = transaction();
  const { rpc } = fixture(({ endpoint }) => endpoint === ENDPOINTS[0] ? original :
    { ...original, meta: { ...original.meta, preBalances: null, postTokenBalances: undefined } });
  const generic = await rpc.getTransactionVerified(id);
  assert.deepEqual(VerifiedTransactionReadSchema.parse(generic), generic);
  assert.equal(generic.read.match, true);
  assert.deepEqual(await rpc.getTransactionVerified(id, { includeStaticHeader: true }),
    { ...generic, staticHeader: original.transaction.message.header });
});

test('capture target at entry, refuse invalid targets and require explicit finalized history', async () => {
  const { rpc, calls } = fixture(() => transaction());
  const mutable: HistoryBalanceTarget = { ...token };
  const pending = rpc.getTransactionVerified(id, options(mutable));
  mutable.address = SYS;
  mutable.owner = MINT;
  mutable.decimals++;
  assert.deepEqual((await pending).balance, observed(maximum, maximum - 1n));
  for (const change of [{ decimals: -1 }, { decimals: 10.1 }, { decimals: 256 }, { program: SYS }, { owner: B }]) {
    await assert.rejects(rpc.getTransactionVerified(id, options({ ...token, ...change })), /Invalid token balance target/);
  }
  const invalid = { ...options(token), commitment: 'confirmed' as const };
  await assert.rejects(rpc.getTransactionVerified(id, invalid), /finalized/);
  assert.equal(calls.length, 2);
});

test('out-of-order batches keep wire origin and selected observations independent', async () => {
  const alt = '1'.repeat(63) + '3';
  const { rpc, batches } = fixture(({ params }) => {
    const row = transaction();
    if (params[0] === alt) {
      row.transaction.signatures = [alt];
      row.meta.preBalances[1] = 4n;
      row.meta.postBalances[1] = 2n;
    }
    return row;
  }, { batchSize: 2 });
  const [first, second] = await Promise.all([
    rpc.getTransactionVerified(id, options(token)), rpc.getTransactionVerified(alt, options(sol)),
  ]);
  assert.deepEqual(first.balance, observed(maximum, maximum - 1n));
  assert.deepEqual(second.balance, observed(4n, 2n));
  assert.deepEqual(batches, [2, 2]);
});
