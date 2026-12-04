import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import { SQUADS } from '@opensquadron/testkit';
import type { Rpc } from '@opensquadron/contracts';
import type * as Creation from './index.ts';
import { fixture } from './support/chain.ts';

test('browser bundle with SDK shims creates successfully; unconfigured SDK bootstrap is refused', async () => {
  const f = fixture();
  const verified = await f.rpc.readVerified([SQUADS.programConfig.toBase58(), f.args.creator]);
  const block = await f.rpc.getLatestBlockhash({ minContextSlot: 0 });
  const unavailable = async (): Promise<never> => { throw new Error('Only frozen verified reads are available'); };
  const rpc: Rpc = { ...f.rpc, readVerified: async () => verified, getLatestBlockhash: async () => block,
    getAccount: unavailable, getAccounts: unavailable, getProgramAccounts: unavailable,
    simulate: unavailable, send: unavailable, getSignatureStatuses: unavailable };
  const entryPoints = [new URL('./index.ts', import.meta.url).pathname];
  const unconfigured = await build({ entryPoints,
    bundle: true, platform: 'browser', format: 'iife', globalName: 'SquadronCreation', write: false });
  assert.throws(() => runInNewContext(unconfigured.outputFiles[0]!.text, { TextEncoder, TextDecoder, crypto: globalThis.crypto }),
    /process is not defined/);
  const bundle = await build({ entryPoints,
    bundle: true, platform: 'browser', format: 'iife', globalName: 'SquadronCreation', write: false,
    inject: [new URL('./support/browser-polyfills.ts', import.meta.url).pathname] });
  const sandbox: Record<string, unknown> & { SquadronCreation?: typeof Creation } = {
    TextEncoder, TextDecoder, atob, btoa, crypto: globalThis.crypto, setTimeout, clearTimeout,
  };
  runInNewContext(bundle.outputFiles[0]!.text, sandbox);
  assert.ok(sandbox.SquadronCreation);
  assert.equal(sandbox.Buffer, undefined);
  assert.equal(sandbox.process, undefined);
  const prepared = await sandbox.SquadronCreation.createSquadsCreateBuilders(rpc).createSquadron(f.args);
  const tx = VersionedTransaction.deserialize(Buffer.from(prepared.txB64, 'base64'));
  assert.ok(tx.signatures[0]!.every(b => b === 0));
  assert.ok(tx.signatures[1]!.some(b => b !== 0));
  tx.sign([f.wallet]);
  const result = f.svm.sendTransaction(tx);
  assert.ok(!('err' in result), 'err' in result ? result.toString() : '');
  assert.ok(f.svm.getAccount(new PublicKey(prepared.multisig)));
});
