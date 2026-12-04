import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { Transaction, VersionedTransaction } from '@solana/web3.js';
import { buildTransactions } from './build.mjs';
import { createGateServer } from './server.mjs';
import { requests } from './fixtures.mjs';

// The F-03 file is mandatory in acceptance mode; fixtures never replace it silently.
const fixtureMode = process.argv.includes('--fixtures');
const vectorOption = process.argv.indexOf('--vectors');
const vectorPath = vectorOption < 0 ? 'packages/vectors/out/squads/tx.json' : process.argv[vectorOption + 1];
const evidencePath = resolve(process.env.GATE_RECEIPT ?? '/tmp/gt-01-evidence/http-verification.json');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);
const started = performance.now();
let server;
const receipt = { mode: fixtureMode ? 'http-fixtures' : 'golden-vectors', cases: [], errors: [] };

try {
  let cases;
  if (fixtureMode) {
    cases = [];
    for (const item of requests()) cases.push({ ...item, expected: (await buildTransactions(item.request)).transactions });
  } else {
    const bytes = await readFile(vectorPath);
    receipt.vectorPath = vectorPath;
    receipt.vectorSha256 = digest(bytes);
    const document = JSON.parse(bytes);
    // These are gate replay records, not instructions emitted by our application.
    const records = Array.isArray(document) ? document : document.cases;
    assert.ok(Array.isArray(records) && records.length > 0, 'tx.json must be an array or contain cases[]');
    cases = records.map((item) => {
      if (document.format === 'vectors-v1') {
        const input = item.input;
        const common = { payer: input.feePayer ?? input.creator, blockhash: input.blockhash, lastValidBlockHeight: 0 };
        let request;
        if (item.name === 'approve_legacy') {
          assert.equal(input.member, input.feePayer, 'vector member must equal the wallet payer');
          request = { ...common, kind: 'approve', multisig: input.multisig, transactionIndex: input.transactionIndex };
        } else if (item.name.startsWith('execute_v0_')) {
          assert.equal(input.member, input.feePayer, 'vector member must equal the wallet payer');
          request = { ...common, kind: input.lookupTables.length ? 'execute-with-lookup-table' : 'execute', multisig: input.multisig,
            transactionIndex: input.transactionIndex, transactionAccountB64: Buffer.from(input.vaultTransactionDataHex, 'hex').toString('base64'), lookupTables: input.lookupTables };
        } else if (item.name === 'create_v0_with_create_key') {
          request = { ...common, kind: 'create', treasury: input.treasury, createKey: input.createKey,
            threshold: input.threshold, members: input.members.map((member) => ({ key: member.key, permissions: member.permissions.mask })),
            timeLockSec: input.timeLock, configAuthority: input.configAuthority, rentCollector: input.rentCollector };
        } else throw new Error(`unsupported vectors-v1 case ${item.name}`);
        return { id: item.name, request, expected: [{ txB64: Buffer.from(item.expected.wireHex, 'hex').toString('base64') }] };
      }
      return { id: item.id, request: item.request ?? item.input,
        expected: item.transactions ?? item.expected?.transactions ?? [{ txB64: item.txB64 ?? item.expected?.txB64 }] };
    });
    const kinds = new Set(cases.map((item) => item.request?.kind));
    for (const kind of ['approve', 'execute', 'execute-with-lookup-table', 'create']) assert.ok(kinds.has(kind), `missing ${kind} vector`);
    assert.ok(cases.some((item) => item.request?.lookupTables?.length === 2), 'missing two-table execute vector');
    // The pair gate uses the same vector approval twice with the same payer.
    const approval = cases.find((item) => item.request.kind === 'approve');
    cases.push({ id: 'pair-from-vectors', request: { ...approval.request, kind: 'pair', transactions: [approval.request, approval.request] }, expected: [approval.expected[0], approval.expected[0]] });
  }
  const port = Number(process.env.PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'set PORT using port-for or the unmigrated backend allocation');
  server = createGateServer();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${port}`;
  async function curl(path, input) {
    const args = ['--silent', '--show-error', '--max-time', '10', '--write-out', '\n%{http_code}', endpoint + path];
    if (input !== undefined) args.push('-H', 'Content-Type: application/json', '--data-binary', '@-');
    const { stdout } = await new Promise((accept, reject) => {
      const child = execFile('curl', args, { maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(error);
        else accept({ stdout, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input === undefined ? '' : JSON.stringify(input));
    });
    const split = stdout.lastIndexOf('\n');
    return { status: Number(stdout.slice(split + 1)), body: JSON.parse(stdout.slice(0, split)) };
  }
  assert.equal((await curl('/health')).status, 200);
  for (const item of cases) {
    try {
      assert.ok(item.request && item.id && item.expected.every((tx) => typeof tx.txB64 === 'string'), 'vector requires id, request/input and expected transaction bytes');
      const { status, body } = await curl('/v1/transactions', item.request);
      assert.equal(status, 200, `${item.id}: ${JSON.stringify(body)}`);
      assert.equal(body.transactions.length, item.expected.length);
      const hashes = [];
      for (const [n, actual] of body.transactions.entries()) {
        const bytes = Buffer.from(actual.txB64, 'base64');
        assert.deepEqual(bytes, Buffer.from(item.expected[n].txB64, 'base64'), `${item.id}[${n}] bytes differ`);
        assert.equal(bytes.length, actual.byteLength);
        assert.ok(bytes.length <= 1232);
        if (actual.format === 'legacy') assert.equal(Transaction.from(bytes).feePayer.toBase58(), item.request.payer);
        else assert.equal(VersionedTransaction.deserialize(bytes).message.staticAccountKeys[0].toBase58(), item.request.payer);
        hashes.push(digest(bytes));
      }
      receipt.cases.push({ id: item.id, pass: true, transactionSha256: hashes });
    } catch (error) {
      receipt.cases.push({ id: item.id, pass: false, error: error.message });
    }
  }
  if (!fixtureMode) assert.equal(digest(await readFile(vectorPath)), receipt.vectorSha256, 'pinned vector file changed during verification');
  if (fixtureMode) {
    const approval = cases[0].request;
    const invalid = [null, { ...approval, transactionIndex: 12 }, { ...approval, kind: 'sendTransaction' }, { ...approval, payer: 'bad' }, { ...approval, memo: 'x'.repeat(512 * 1024) }];
    for (const input of invalid) assert.equal((await curl('/v1/transactions', input)).status, 400);
    assert.equal((await curl('/missing')).status, 404);
    assert.equal((await curl('/v1/transactions/unknown?payer=' + approval.payer)).status, 400);
    // Malformed JSON gets a structured error and does not kill the process.
    const { stdout } = await run('curl', ['-sS', '--max-time', '10', '-w', '\n%{http_code}', '-H', 'Content-Type: application/json', '--data-binary', '{', endpoint + '/v1/transactions']);
    assert.ok(stdout.endsWith('\n400'));
    assert.equal((await curl('/health')).status, 200);
    receipt.invalidRequests = invalid.length + 3;
  }
} catch (error) {
  receipt.errors.push(error.message);
} finally {
  if (server) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
receipt.pass = receipt.errors.length === 0 && receipt.cases.length > 0 && receipt.cases.every((item) => item.pass);
receipt.durationMs = Math.round(performance.now() - started);
await mkdir(resolve(evidencePath, '..'), { recursive: true });
const encoded = JSON.stringify(receipt, null, 2) + '\n';
await writeFile(evidencePath, encoded);
const expectedHash = digest(encoded);
const matches = digest(await readFile(evidencePath)) === expectedHash;
console.log(`${receipt.pass && matches ? 'PASS' : 'FAIL'} cases=${receipt.cases.filter((item) => item.pass).length}/${receipt.cases.length} invalid=${receipt.invalidRequests ?? 0} sha=${expectedHash} duration=${receipt.durationMs}ms receipt=${evidencePath} hash=${matches ? 'match' : 'mismatch'}`);
if (!receipt.pass || !matches) process.exitCode = 1;
