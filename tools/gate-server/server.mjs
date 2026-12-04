import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Connection } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { address, buildTransactions, index, InputError, KINDS, requireInput } from './build.mjs';

const ENDPOINTS = {
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
};
const MAX_BODY = 256 * 1024;

/** Public, uncredentialed read-only RPC only. No user-supplied URL or submission. */
export async function hydrate(input) {
  const endpoint = ENDPOINTS[input.cluster];
  requireInput(endpoint, 'cluster must be mainnet-beta, devnet or testnet');
  const connection = new Connection(endpoint, {
    commitment: 'confirmed', disableRetryOnRateLimit: true,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
  });
  const latest = await connection.getLatestBlockhash('confirmed');
  const common = { ...input, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight };
  async function populate(item) {
    if (item.kind === 'create') {
      // ProgramConfig is only used to choose the current fee treasury.
      const config = await squads.accounts.ProgramConfig.fromAccountAddress(connection, squads.getProgramConfigPda({})[0]);
      return { ...item, treasury: config.treasury.toBase58() };
    }
    if (item.kind === 'execute' || item.kind === 'execute-with-lookup-table') {
      const multisigPda = address(item.multisig, 'multisig');
      const [pda] = squads.getTransactionPda({ multisigPda, index: index(item.transactionIndex) });
      const info = await connection.getAccountInfo(pda, 'confirmed');
      requireInput(info && info.owner.equals(squads.PROGRAM_ID), 'VaultTransaction is missing or has the wrong owner');
      const [account] = squads.accounts.VaultTransaction.deserialize(info.data);
      const tables = [];
      requireInput(item.lookupTableKeys === undefined || (Array.isArray(item.lookupTableKeys) && item.lookupTableKeys.length <= 32), 'lookupTableKeys must be an array of at most 32 addresses');
      const keys = new Set([...account.message.addressTableLookups.map((lookup) => lookup.accountKey.toBase58()), ...(item.lookupTableKeys ?? [])]);
      for (const key of keys) {
        const tableKey = address(key, 'lookupTableKeys');
        const { value } = await connection.getAddressLookupTable(tableKey);
        requireInput(value, `lookup table ${tableKey} is missing`);
        tables.push({ key: value.key.toBase58(), addresses: value.state.addresses.map((key) => key.toBase58()) });
      }
      return { ...item, transactionAccountB64: info.data.toString('base64'), lookupTables: tables };
    }
    return item;
  }
  if (input.kind === 'pair') {
    requireInput(Array.isArray(input.transactions) && input.transactions.length === 2, 'pair requires exactly two transactions');
    common.transactions = [];
    for (const item of input.transactions) common.transactions.push(await populate({ ...common, ...item }));
    return common;
  }
  return populate(common);
}

async function readBody(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length <= MAX_BODY) chunks.push(chunk);
  }
  requireInput(length <= MAX_BODY, 'request exceeds 256 KiB');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('body must be valid JSON'); }
}
function reply(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export function createGateServer() {
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/health') {
        reply(response, 200, { status: 'ok', kinds: KINDS });
        return;
      }
      let input;
      if (request.method === 'POST' && url.pathname === '/v1/transactions') {
        requireInput(request.headers['content-type']?.split(';')[0] === 'application/json', 'Content-Type must be application/json');
        input = await readBody(request);
      } else if (request.method === 'GET' && url.pathname.startsWith('/v1/transactions/')) {
        input = Object.fromEntries(url.searchParams);
        input.kind = url.pathname.slice('/v1/transactions/'.length);
        input.cluster ??= 'devnet';
        if (input.lookupTableKeys !== undefined) input.lookupTableKeys = input.lookupTableKeys.split(',');
        if (input.kind === 'create') {
          try { input.members = input.members === undefined ? [{ key: input.payer, permissions: 7 }] : JSON.parse(input.members); }
          catch { throw new InputError('members must be a JSON array'); }
          input.threshold = Number(input.threshold ?? 1);
          input.timeLockSec = Number(input.timeLockSec ?? 60);
        }
        if (input.kind === 'pair') input.transactions = [
          { kind: 'approve', multisig: input.multisig, transactionIndex: input.transactionIndex },
          { kind: 'approve', multisig: input.multisig, transactionIndex: input.secondTransactionIndex },
        ];
      } else {
        reply(response, 404, { error: 'route not found' });
        return;
      }
      requireInput(input && typeof input === 'object' && !Array.isArray(input), 'body must be an object');
      requireInput(KINDS.includes(input.kind), 'unknown transaction kind');
      address(input.payer, 'payer');
      if (input.memo !== undefined) requireInput(typeof input.memo === 'string' && Buffer.byteLength(input.memo) <= 512, 'memo must be a string of at most 512 bytes');
      if (input.cluster !== undefined) {
        try { input = await hydrate(input); }
        catch (error) {
          if (error instanceof InputError) throw error;
          reply(response, 502, { error: 'public RPC read failed' });
          return;
        }
      }
      try { reply(response, 200, await buildTransactions(input)); }
      catch (error) {
        // SDK deserializers and compilers also reject malformed account data.
        reply(response, 400, { error: error instanceof InputError ? error.message : 'transaction inputs could not be compiled' });
      }
    } catch (error) {
      reply(response, error instanceof InputError ? 400 : 500, { error: error instanceof InputError ? error.message : 'gate request failed' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT);
  requireInput(process.env.PORT && Number.isInteger(port) && port > 0 && port <= 65535, 'set PORT to the worktree port before starting the gate server');
  const server = createGateServer();
  server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
    process.stdout.write(`gate server listening on ${JSON.stringify(server.address())}\n`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
