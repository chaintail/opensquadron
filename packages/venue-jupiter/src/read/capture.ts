/** Read-only, keyless acceptance capture. Never imported by the runtime entry point. */
import { PublicKey } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { JUPITER_POOL, JUPITER_PROGRAM_ID, JUPITER_CUSTODIES, JUPITER_IDL, DOVES_PROGRAM_ID } from '../pins.ts';

const endpoint = 'https://api.mainnet-beta.solana.com';
const vault = '7LdHT9DUys31vKLPUum9UkiyeKUTRdqNRDFyXRoPq5RX';
async function rpc(method: string, params: unknown[]) {
  if (!['getMultipleAccounts', 'getBlockTime'].includes(method)) throw new Error('Read method required');
  const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(JSON.stringify({ status: res.status, error: body.error }));
  return body.result;
}
const positions: string[] = [];
for (const market of ['SOL', 'BTC', 'ETH'] as const) {
  for (const [side, collateral] of [[1, JUPITER_CUSTODIES[market]], [2, JUPITER_CUSTODIES.USDC], [2, JUPITER_CUSTODIES.USDT]] as const) {
    positions.push(PublicKey.findProgramAddressSync([Buffer.from('position'), new PublicKey(vault).toBuffer(),
      new PublicKey(JUPITER_POOL).toBuffer(), new PublicKey(JUPITER_CUSTODIES[market]).toBuffer(),
      new PublicKey(collateral).toBuffer(), Buffer.from([side])], new PublicKey(JUPITER_PROGRAM_ID))[0].toBase58());
  }
}
// Pool's variable-length name is followed by its custody vector, including newer pool assets.
const dovesProgram = new PublicKey(DOVES_PROGRAM_ID);
const dovesIdl = await PublicKey.createWithSeed(PublicKey.findProgramAddressSync([], dovesProgram)[0], 'anchor:idl', dovesProgram);
const first = await rpc('getMultipleAccounts', [[JUPITER_POOL, JUPITER_IDL, dovesIdl.toBase58()], { encoding: 'base64', commitment: 'finalized' }]);
const pool = Buffer.from(first.value[0].data[0], 'base64');
const start = 12 + pool.readUInt32LE(8);
const custodies = Array.from({ length: pool.readUInt32LE(start) }, (_, i) => new PublicKey(pool.subarray(start + 4 + i * 32, start + 36 + i * 32)).toBase58());
const addresses = [JUPITER_POOL, ...custodies, ...positions];
const current = await rpc('getMultipleAccounts', [addresses, { encoding: 'base64', commitment: 'finalized' }]);
const accounts: Record<string, unknown> = {};
for (const [i, address] of addresses.entries()) {
  const value = current.value[i];
  if (value) accounts[address] = { address, owner: value.owner, executable: value.executable,
    lamports: String(value.lamports), dataB64: value.data[0], slot: current.context.slot };
}
// Collect Doves aggregate identities from the on-chain IDL's fixed Custody prefix (offset 384).
const oracles = custodies.map((_, i) => {
  const b = Buffer.from(current.value[i + 1].data[0], 'base64');
  return new PublicKey(b.subarray(384, 416)).toBase58();
});
const feeds = await rpc('getMultipleAccounts', [oracles, { encoding: 'base64', commitment: 'finalized', minContextSlot: current.context.slot }]);
for (const [i, address] of oracles.entries()) {
  const value = feeds.value[i];
  if (value) accounts[address] = { address, owner: value.owner, executable: value.executable,
    lamports: String(value.lamports), dataB64: value.data[0], slot: feeds.context.slot };
}
const blockTime = await rpc('getBlockTime', [current.context.slot]);
const rawIdl = Buffer.from(first.value[1].data[0], 'base64');
const idl = inflateSync(rawIdl.subarray(44, 44 + rawIdl.readUInt32LE(40)));
const definition = JSON.parse(idl.toString('utf8'));
const selected = definition.accounts.filter((a: { name: string }) => ['Position', 'Custody', 'Pool'].includes(a.name));
const needed = new Set<string>();
function references(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if ('defined' in value && typeof value.defined === 'string') needed.add(value.defined);
  for (const child of Object.values(value)) references(child);
}
references(selected);
let previous = -1;
while (previous !== needed.size) { previous = needed.size; references(definition.types.filter((a: { name: string }) => needed.has(a.name))); }
const layouts = { source: JUPITER_IDL, slot: first.context.slot, fullIdlSha256: createHash('sha256').update(idl).digest('hex'),
  accounts: selected, types: definition.types.filter((a: { name: string }) => needed.has(a.name)) };
writeFileSync(new URL('fixtures/onchain-idl.json', import.meta.url), JSON.stringify(layouts, null, 2) + '\n');
const dovesRaw = Buffer.from(first.value[2].data[0], 'base64');
const dovesDefinition = inflateSync(dovesRaw.subarray(44, 44 + dovesRaw.readUInt32LE(40)));
const doves = JSON.parse(dovesDefinition.toString('utf8'));
writeFileSync(new URL('fixtures/doves-idl.json', import.meta.url), JSON.stringify({ source: dovesIdl.toBase58(),
  fullIdlSha256: createHash('sha256').update(dovesDefinition).digest('hex'), accounts: doves.accounts,
  types: doves.types.filter((t: { name: string }) => ['AgPriceFeed', 'PriceFeed', 'Config', 'PythLazerConfig'].includes(t.name)) }, null, 2) + '\n');
const result = { endpoint, observedAt: Date.now(), slot: current.context.slot, blockTime, vault, custodies, positionAddresses: positions, accounts };
const bytes = JSON.stringify(result, null, 2) + '\n';
writeFileSync(new URL('fixtures/mainnet.json', import.meta.url), bytes);
console.log(JSON.stringify({ accounts: Object.keys(accounts).length, positions: positions.filter(a => accounts[a]).length,
  sha256: createHash('sha256').update(bytes).digest('hex'), slot: current.context.slot }));

const files = ['mainnet.json', 'onchain-idl.json', 'doves-idl.json', 'formulas.json'];
const { readFileSync } = await import('node:fs');
const integrity = Object.fromEntries(files.map(file => [file, createHash('sha256').update(readFileSync(new URL(`fixtures/${file}`, import.meta.url))).digest('hex')]));
writeFileSync(new URL('fixtures/integrity.json', import.meta.url), JSON.stringify(integrity, null, 2) + '\n');
