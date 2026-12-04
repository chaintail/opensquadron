/** Read-only public RPC probe. No signer, transaction, API key or submission. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { PublicKey } from '@solana/web3.js';
import { SolanaRpc } from '../src/index.ts';
const program = new PublicKey('SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf');
const config = PublicKey.findProgramAddressSync([Buffer.from('multisig'), Buffer.from('program_config')], program)[0].toBase58();
const rpc = new SolanaRpc([process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com'], { retries: 1, timeoutMs: 10_000 });
const info = await rpc.getAccount(config, { commitment: 'finalized' });
assert.ok(info, 'Squads ProgramConfig is absent');
assert.equal(info.owner, program.toBase58());
assert.equal(info.executable, false);
const data = Buffer.from(info.dataB64, 'base64');
assert.equal(data.length, 144);
assert.ok(data.subarray(0, 8).equals(createHash('sha256').update('account:ProgramConfig').digest().subarray(0, 8)), 'ProgramConfig discriminator differs');
const evidence = {
  address: config, owner: info.owner, slot: info.slot, lamports: info.lamports,
  authority: new PublicKey(data.subarray(8, 40)).toBase58(),
  multisigCreationFee: data.readBigUInt64LE(40).toString(),
  treasury: new PublicKey(data.subarray(48, 80)).toBase58(),
  dataSha256: createHash('sha256').update(data).digest('hex'),
};
await writeFile(new URL('../proof/program-config.json', import.meta.url), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(`ProgramConfig address=${config} slot=${info.slot} bytes=${data.length} sha=${evidence.dataSha256}`);
