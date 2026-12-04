import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { buildTransactions } from './build.mjs';
import { hydrate } from './server.mjs';
import { approve, common, create, execute, key } from './fixtures.mjs';

test('public RPC adapter only reads blockhash, account and lookup table state for all cases', async () => {
  const originalFetch = globalThis.fetch;
  const methods = [];
  let accountData;
  let tables = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.devnet.solana.com');
    const request = JSON.parse(init.body);
    methods.push(request.method);
    let value;
    if (request.method === 'getLatestBlockhash') value = { blockhash: common.blockhash, lastValidBlockHeight: common.lastValidBlockHeight };
    else {
      assert.equal(request.method, 'getAccountInfo');
      const table = tables.find((table) => table.key === request.params[0]);
      let data = accountData;
      if (table) {
        data = Buffer.alloc(56 + table.addresses.length * 32);
        data.writeUInt32LE(1, 0);
        data.writeBigUInt64LE((1n << 64n) - 1n, 4);
        for (const [i, address] of table.addresses.entries()) new PublicKey(address).toBuffer().copy(data, 56 + i * 32);
      }
      value = { data: [data.toString('base64'), 'base64'], executable: false, lamports: 0, owner: squads.PROGRAM_ID.toBase58(), rentEpoch: 0 };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { context: { slot: 1 }, value } }), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const builtApproval = await hydrate({ ...approve, cluster: 'devnet' });
    assert.equal(builtApproval.blockhash, common.blockhash);
    for (const count of [0, 1, 2]) {
      const request = execute(count);
      tables = request.lookupTables;
      accountData = Buffer.from(request.transactionAccountB64, 'base64');
      const hydrated = await hydrate({ ...request, transactionAccountB64: undefined, lookupTables: undefined, cluster: 'devnet' });
      assert.equal(hydrated.transactionAccountB64, request.transactionAccountB64);
      assert.deepEqual(hydrated.lookupTables, request.lookupTables);
      assert.equal((await buildTransactions(hydrated)).transactions.length, 1);
    }
    tables = [];
    const treasury = key('treasury').publicKey;
    accountData = squads.accounts.ProgramConfig.fromArgs({ authority: key('config-authority').publicKey, multisigCreationFee: 0n, treasury, reserved: Array(64).fill(0) }).serialize()[0];
    const hydratedCreate = await hydrate({ ...create().request, treasury: undefined, cluster: 'devnet' });
    assert.equal(hydratedCreate.treasury, treasury.toBase58());
    assert.equal((await buildTransactions(hydratedCreate)).transactions.length, 1);
    const pair = await hydrate({ ...approve, kind: 'pair', cluster: 'devnet', transactions: [approve, approve] });
    assert.equal(pair.transactions.length, 2);
    await assert.rejects(() => hydrate({ ...approve, cluster: 'https://paid.invalid' }), /cluster must/);
    assert.deepEqual([...new Set(methods)].sort(), ['getAccountInfo', 'getLatestBlockhash']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
