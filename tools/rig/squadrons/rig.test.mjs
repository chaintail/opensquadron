import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, SystemProgram } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { makeSvm, sendV0, requireSuccess, advance } from '@opensquadron/testkit';
import { MINT, CAPS, definitions, assertMultisig, assertToken, withinCap, exact, readBoth, rpc } from './core.mjs';

test('spending reservations include prior fees and refuse either cap before send', () => {
  withinCap({ lamports: CAPS.lamports - 5000n, usdc: 0n }, { lamports: 5000n, usdc: CAPS.usdc });
  assert.throws(() => withinCap({ lamports: CAPS.lamports, usdc: 0n }, { lamports: 1n, usdc: 0n }), /lamports/);
  assert.throws(() => withinCap({ lamports: 0n, usdc: CAPS.usdc }, { lamports: 0n, usdc: 1n }), /usdc/);
  assert.throws(() => withinCap({ lamports: 0n, usdc: 0n }, { lamports: -1n, usdc: 0n }), /negative/);
  assert.throws(() => exact(Number.MAX_SAFE_INTEGER + 1), /unsafe/);
});
test('RPC decisions compare account bytes and use only approved public endpoints', async () => {
  const response = { context: { slot: 1 }, value: [{ data: ['AQ==', 'base64'], lamports: 1 }] };
  const call = async () => response;
  assert.deepEqual((await readBoth([call, call], ['address'])).slots, [1, 1]);
  assert.throws(() => rpc('https://unapproved.invalid'), /keyless/);
  let calls = 0;
  const lagging = async () => ++calls === 1 ? { ...response, value: [{ ...response.value[0], data: ['Ag==', 'base64'] }] } : response;
  assert.deepEqual((await readBoth([call, lagging], ['address'])).accounts, response.value);
  assert.equal(calls, 2, 'mismatched account bytes must not be returned');
});
test('three exact memberships, vault rent collectors, ATA ownership and funding run on pinned mainnet SVM', () => {
  const rig = Keypair.fromSeed(new Uint8Array(32).fill(1));
  const roles = ['rehearsal-voter-1', 'rehearsal-voter-2', 'demo-agent', 'test-agent'];
  const keys = roles.map((role, i) => ({ role, address: Keypair.fromSeed(new Uint8Array(32).fill(i + 2)).publicKey.toBase58() }));
  const specs = definitions(keys, rig);
  assert.equal(new Set(specs.map(s => s.multisig.toBase58())).size, 3);
  assert.deepEqual(specs.map(s => s.create.publicKey.toBase58()), definitions(keys, rig).map(s => s.create.publicKey.toBase58()));
  const publicSpecs = definitions(keys, { publicKey: rig.publicKey }, specs.map(s => ({ name: s.name, createKey: s.create.publicKey.toBase58() })));
  assert.deepEqual(publicSpecs.map(s => s.multisig.toBase58()), specs.map(s => s.multisig.toBase58()));
  const svm = makeSvm({ programs: [squads.PROGRAM_ID] });
  svm.airdrop(rig.publicKey, 1000000000n);
  const configAccount = svm.getAccount(squads.getProgramConfigPda({})[0]);
  const [config] = squads.accounts.ProgramConfig.deserialize(configAccount.data);
  if (!svm.getAccount(config.treasury)) svm.airdrop(config.treasury, 1000000000n);
  const rigToken = getAssociatedTokenAddressSync(MINT, rig.publicKey);
  requireSuccess(sendV0(svm, rig, [rig], [createAssociatedTokenAccountIdempotentInstruction(rig.publicKey, rigToken, rig.publicKey, MINT)]));
  advance(svm);
  const rigAccount = svm.getAccount(rigToken); rigAccount.data.writeBigUInt64LE(50000000n, 64); svm.setAccount(rigToken, rigAccount);
  for (const spec of specs) {
    requireSuccess(sendV0(svm, rig, [rig, spec.create], [squads.instructions.multisigCreateV2({ treasury: config.treasury,
      creator: rig.publicKey, createKey: spec.create.publicKey, multisigPda: spec.multisig, configAuthority: null,
      threshold: spec.threshold, timeLock: spec.timeLock, members: spec.members, rentCollector: spec.vault })]));
    advance(svm);
    const account = svm.getAccount(spec.multisig);
    const encoded = { owner: account.owner.toBase58(), data: [account.data.toString('base64'), 'base64'] };
    assertMultisig(spec, encoded);
    assert.throws(() => assertMultisig({ ...spec, threshold: spec.threshold + 1 }, encoded), /threshold/);
    assert.throws(() => assertMultisig({ ...spec, members: [] }, encoded), /member/);
    requireSuccess(sendV0(svm, rig, [rig], [createAssociatedTokenAccountIdempotentInstruction(rig.publicKey, spec.token, spec.vault, MINT)]));
    advance(svm);
    const token = svm.getAccount(spec.token);
    const encodedToken = { owner: token.owner.toBase58(), data: [token.data.toString('base64'), 'base64'] };
    assert.equal(assertToken(encodedToken, spec.vault), 0n);
    assert.throws(() => assertToken(encodedToken, rig.publicKey), /owner/);
    if (spec.name === 'rehearsal') {
      requireSuccess(sendV0(svm, rig, [rig], [SystemProgram.transfer({ fromPubkey: rig.publicKey, toPubkey: spec.vault, lamports: 500000000n })]));
      assert.equal(svm.getAccount(spec.vault).lamports, 500000000n);
      advance(svm);
      requireSuccess(sendV0(svm, rig, [rig], [createTransferCheckedInstruction(rigToken, MINT, spec.token, rig.publicKey, 25000000n, 6)]));
      assert.equal(svm.getAccount(spec.token).data.readBigUInt64LE(64), 25000000n);
      assert.equal(svm.getAccount(rigToken).data.readBigUInt64LE(64), 25000000n);
    }
  }
});
