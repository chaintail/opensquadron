import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';

export const ENDPOINTS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
export const MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const CAPS = { lamports: 720000000n, usdc: 25000000n };
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const exact = value => {
  if (typeof value === 'number') assert(Number.isSafeInteger(value), 'unsafe RPC integer');
  return BigInt(value);
};
export function withinCap(spent, next) {
  for (const asset of Object.keys(CAPS)) {
    assert(exact(next[asset]) >= 0n, 'negative spending reservation');
    assert(exact(spent[asset]) + exact(next[asset]) <= CAPS[asset], `${asset} spending cap exceeded`);
  }
}
export function definitions(keys, rig, savedCreates = null) {
  const address = role => new PublicKey(keys.find(key => key.role === role).address);
  const member = (key, mask = 7) => ({ key, permissions: { mask } });
  return [
    { name: 'R1', threshold: 1, timeLock: 0, members: [member(rig.publicKey)] },
    { name: 'R2', threshold: 1, timeLock: 0, members: [member(rig.publicKey), member(address('test-agent'), 1)] },
    { name: 'rehearsal', threshold: 2, timeLock: 60, members: [member(address('rehearsal-voter-1')), member(address('rehearsal-voter-2')), member(address('demo-agent'), 1)] },
  ].map(spec => {
    // Domain-separated create signers are reproducible from the authorized rig
    // key. Only their public addresses ever leave this process.
    let create;
    if (savedCreates) create = { publicKey: new PublicKey(savedCreates.find(s => s.name === spec.name).createKey) };
    else {
      const seed = createHmac('sha256', rig.secretKey).update(`opensquadron:F-06b:v1:${spec.name}`).digest();
      create = Keypair.fromSeed(seed);
      seed.fill(0);
    }
    const [multisig] = squads.getMultisigPda({ createKey: create.publicKey });
    const [vault] = squads.getVaultPda({ multisigPda: multisig, index: 0 });
    return { ...spec, create, multisig, vault, token: getAssociatedTokenAddressSync(MINT, vault, true) };
  });
}
export function assertMultisig(spec, account) {
  assert(account?.owner === squads.PROGRAM_ID.toBase58(), `${spec.name}: wrong owner`);
  const [value] = squads.accounts.Multisig.deserialize(Buffer.from(account.data[0], 'base64'));
  assert(value.createKey.equals(spec.create.publicKey), 'create key mismatch');
  assert(value.configAuthority.equals(PublicKey.default), 'controlled multisig refused');
  assert.equal(value.threshold, spec.threshold, 'threshold mismatch');
  assert.equal(value.timeLock, spec.timeLock, 'time lock mismatch');
  assert(value.rentCollector?.equals(spec.vault), 'rent collector mismatch');
  const normalize = members => members.map(m => [m.key.toBase58(), m.permissions.mask]).sort();
  assert.deepEqual(normalize(value.members), normalize(spec.members), 'member or permission mismatch');
  return { members: normalize(value.members), threshold: value.threshold, timeLock: value.timeLock,
    rentCollector: value.rentCollector.toBase58(), configAuthority: value.configAuthority.toBase58(), dataSha256: hash(Buffer.from(account.data[0], 'base64')) };
}
export function assertToken(account, owner) {
  assert(account, 'missing USDC token account');
  assert.equal(account.owner, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const bytes = Buffer.from(account.data[0], 'base64');
  assert.equal(bytes.length, 165);
  assert(new PublicKey(bytes.subarray(0, 32)).equals(MINT), 'mint mismatch');
  assert(new PublicKey(bytes.subarray(32, 64)).equals(owner), 'token owner mismatch');
  assert.equal(bytes[108], 1, 'token account must be initialized and unfrozen');
  return bytes.readBigUInt64LE(64);
}
export function rpc(endpoint) {
  assert(ENDPOINTS.includes(endpoint), 'only approved keyless RPCs allowed');
  let id = 0;
  return async (method, params = []) => {
    for (let attempt = 0; attempt < 7; attempt++) {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(30000), redirect: 'error' });
      if (response.status === 429) { await sleep(Math.min(2000 * 2 ** attempt, 30000)); continue; }
      assert(response.ok, `${method}: HTTP ${response.status}`);
      const body = await response.json();
      if (body.error?.code === 429) { await sleep(Math.min(2000 * 2 ** attempt, 30000)); continue; }
      assert(!body.error, `${method}: ${JSON.stringify(body.error)}`);
      return body.result;
    }
    throw new Error(`${method}: rate-limit retry budget exhausted`);
  };
}
export async function readBoth(clients, addresses) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const snapshots = await Promise.all(clients.map(call => call('getMultipleAccounts', [addresses.map(String), { commitment: 'finalized', encoding: 'base64' }])));
    try {
      assert.deepEqual(snapshots[0].value, snapshots[1].value, 'RPC account mismatch: Stop');
      return { accounts: snapshots[0].value, slots: snapshots.map(s => s.context.slot) };
    } catch (error) { if (attempt === 5) throw error; await sleep(2000); }
  }
}
