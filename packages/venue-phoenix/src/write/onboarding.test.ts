import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import type { AccountInfo, Ctx, Rpc } from '@opensquadron/contracts';
import { OnboardingBuildSchema } from '@opensquadron/contracts';
import { PHOENIX_API_URL, PHOENIX_ETERNAL_PROGRAM_ID, PHOENIX_GLOBAL_CONFIG, PHOENIX_LOG_AUTHORITY } from '../pins.ts';
import {
  ACCOUNT_DISCRIMINANTS,
  SYSTEM_PROGRAM_ID,
  buildOnboardingSubmitRequest,
  buildRegisterTraderKitIx,
  createPhoenixOnboarding,
  kitToWeb3Instruction,
  phoenixTraderAddress,
  submitOnboarding,
  verifyRegisterInstructions,
} from './index.ts';
import type { BuildRegisterIxsResponse, OnboardingFetchFn } from './index.ts';

const recording = JSON.parse(
  readFileSync(new URL('./fixtures/onboarding-x1a.json', import.meta.url), 'utf8'),
) as {
  vault: string;
  feePayer: string;
  traderPda: string;
  maxPositions: number;
  buildRegisterResponse: BuildRegisterIxsResponse;
  sendRegisterResponse: {
    signature: string;
    traderPda: string;
    traderOnboarder: string;
    txFeePayer: string;
    maxPositions: number;
    includeRegisterTrader: boolean;
  };
};

const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';

function makeTraderAccount(params: {
  address: string;
  authority: string;
  positionAuthority?: string;
  flags: number;
  owner?: string;
}): AccountInfo {
  const buf = Buffer.alloc(1520);
  Buffer.from(ACCOUNT_DISCRIMINANTS.TRADER).copy(buf, 0);
  new PublicKey(params.address).toBuffer().copy(buf, 24);
  new PublicKey(params.authority).toBuffer().copy(buf, 56);
  buf.writeUInt32LE(params.flags, 96);
  buf.writeUInt32LE(32, 112);
  new PublicKey(params.positionAuthority ?? params.authority).toBuffer().copy(buf, 120);
  buf.writeBigUInt64LE(0n, 224);
  buf.writeBigUInt64LE(32n, 232);
  return {
    address: params.address,
    owner: params.owner ?? PHOENIX_ETERNAL_PROGRAM_ID,
    lamports: '8371840',
    executable: false,
    dataB64: buf.toString('base64'),
    slot: 477_502_721,
  };
}

function makeRpc(traderAccount: AccountInfo | null): Rpc {
  return {
    endpoint: 'offline-recording',
    getAccount: async (address: string) => (traderAccount && traderAccount.address === address ? traderAccount : null),
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 300_000_000, slot: 477_502_700 }),
  } as unknown as Rpc;
}

test('onboarding.build verifies recorded G-X1a instructions and compiles an unsigned v0 transaction for the fee payer', async () => {
  const seenRequests: { url: string; method?: string; body?: string }[] = [];
  const fetchFn: OnboardingFetchFn = async (url, init) => {
    seenRequests.push({ url, method: init?.method, body: init?.body });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(recording.buildRegisterResponse),
    };
  };

  const onboarding = createPhoenixOnboarding({ fetch: fetchFn });
  const ctx: Ctx = { rpc: makeRpc(null), now: 1_796_414_950_000 };
  const built = OnboardingBuildSchema.parse(await onboarding.build(ctx, recording.vault, recording.feePayer));

  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0]!.url, `${PHOENIX_API_URL}/v1/exchange/build-register-ixs`);
  assert.equal(seenRequests[0]!.method, 'POST');
  assert.deepEqual(JSON.parse(seenRequests[0]!.body!), {
    traderAuthority: recording.vault,
    txFeePayer: recording.feePayer,
    maxPositions: 32,
  });

  assert.equal(built.submitUrl, `${PHOENIX_API_URL}/v1/exchange/send-register-ixs`);
  const txBytes = Buffer.from(built.txB64, 'base64');
  assert.equal(txBytes.length, 583);
  const tx = VersionedTransaction.deserialize(txBytes);
  assert.equal(tx.version, 0);
  assert.equal(tx.message.header.numRequiredSignatures, 2);
  assert.equal(tx.message.staticAccountKeys[0]!.toBase58(), recording.feePayer);
  assert.equal(tx.message.staticAccountKeys[1]!.toBase58(), recording.buildRegisterResponse.traderOnboarder);
  // The vault PDA is never a signer in onboarding.
  assert.equal(tx.message.staticAccountKeys.slice(0, 2).some((k) => k.toBase58() === recording.vault), false);
  assert.equal(tx.signatures.every((s) => s.every((b) => b === 0)), true);
});

test('fee payer signs v0 onboarding tx and buildOnboardingSubmitRequest prepares HTTP submit without sending', async () => {
  const payer = Keypair.generate();
  const payerAddr = payer.publicKey.toBase58();
  const vault = recording.vault;
  const traderPda = phoenixTraderAddress(vault, 0, 0);
  assert.equal(traderPda, recording.traderPda);

  const regIx = kitToWeb3Instruction(buildRegisterTraderKitIx({
    payer: payerAddr,
    trader: vault,
    traderAccount: traderPda,
    maxPositions: 32,
  }));
  const customResponse: BuildRegisterIxsResponse = {
    ...recording.buildRegisterResponse,
    txFeePayer: payerAddr,
    instructions: [
      {
        programId: regIx.programId.toBase58(),
        keys: regIx.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
        data: [...regIx.data],
      },
      recording.buildRegisterResponse.instructions[1]!,
    ],
  };

  const onboarding = createPhoenixOnboarding({
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(customResponse) }),
  });
  const ctx: Ctx = { rpc: makeRpc(null), now: 1_796_414_950_000 };
  const built = await onboarding.build(ctx, vault, payerAddr);

  // Unsigned transaction is rejected before building the submit request.
  assert.throws(
    () => buildOnboardingSubmitRequest({ signedTxB64: built.txB64, vault, feePayer: payerAddr }),
    /must be signed by the fee payer/,
  );

  // Fee payer signs offline; onboarder signature remains blank for Phoenix's API.
  const tx = VersionedTransaction.deserialize(Buffer.from(built.txB64, 'base64'));
  tx.sign([payer]);
  assert.equal(tx.signatures[0]!.some((b) => b !== 0), true);
  assert.equal(tx.signatures[1]!.every((b) => b === 0), true);
  const signedTxB64 = Buffer.from(tx.serialize()).toString('base64');

  const request = buildOnboardingSubmitRequest({ signedTxB64, vault, feePayer: payerAddr });
  assert.equal(request.url, `${PHOENIX_API_URL}/v1/exchange/send-register-ixs`);
  assert.equal(request.method, 'POST');
  assert.deepEqual(request.body, {
    transaction: signedTxB64,
    traderAuthority: vault,
    txFeePayer: payerAddr,
    maxPositions: 32,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
  });

  // Exercise submitOnboarding against recorded response via offline fetch (nothing hits the network).
  // Independent base-256 to base-58 conversion of this throwaway wallet's signature.
  const digits = [0];
  for (const byte of tx.signatures[0]!) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i]! * 256;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) { digits.push(carry % 58); carry = Math.floor(carry / 58); }
  }
  const signature = '1'.repeat(tx.signatures[0]!.findIndex(b => b !== 0)) +
    digits.reverse().map(d => '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[d]).join('');
  const reply = { ...recording.sendRegisterResponse, txFeePayer: payerAddr, signature };
  const receipt = await submitOnboarding(request, async (url, init) => {
    assert.equal(url, request.url);
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(init!.body!), request.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(reply),
    };
  });
  assert.equal(receipt.signature, signature);
  assert.equal(receipt.traderPda, traderPda);
  assert.equal(receipt.txFeePayer, payerAddr);
  for (const invalid of [
    { signature: recording.sendRegisterResponse.signature }, { traderPda: vault }, { txFeePayer: vault },
    { traderOnboarder: vault }, { maxPositions: 31 }, { includeRegisterTrader: false },
  ]) {
    await assert.rejects(submitOnboarding(request, async () => ({
      ok: true, status: 200, text: async () => JSON.stringify({ ...reply, ...invalid }),
    })), /receipt does not match/);
  }
  let requests = 0;
  const refuseFetch = async () => { requests++; throw new Error('No submit expected'); };
  const tamper = (change: (tx: VersionedTransaction) => void) => {
    const edited = VersionedTransaction.deserialize(tx.serialize());
    change(edited);
    return { ...request, body: { ...request.body, transaction: Buffer.from(edited.serialize()).toString('base64') } };
  };
  await assert.rejects(submitOnboarding(tamper(t => t.signatures[0]!.fill(3)), refuseFetch), /signature did not verify/);
  await assert.rejects(submitOnboarding(tamper(t => t.signatures[1]!.fill(2)), refuseFetch), /wire format/);
  await assert.rejects(submitOnboarding(tamper(t => t.message.compiledInstructions[1]!.data.fill(0)), refuseFetch), /differs/);
  await assert.rejects(submitOnboarding({ ...request, body: { ...request.body, traderAuthority: payerAddr } }, refuseFetch), /distinct/);
  assert.equal(requests, 0);
});

test('verifyRegisterInstructions rejects tampered API instructions before the fee payer signs', () => {
  const expected = { vault: recording.vault, feePayer: recording.feePayer, maxPositions: 32 };
  const clone = (): BuildRegisterIxsResponse => JSON.parse(JSON.stringify(recording.buildRegisterResponse)) as BuildRegisterIxsResponse;

  // Baseline passes.
  assert.equal(verifyRegisterInstructions(clone(), expected).length, 2);

  // Foreign program rejected.
  const foreign = clone();
  (foreign.instructions[1] as { programId: string }).programId = SYSTEM_PROGRAM_ID;
  assert.throws(() => verifyRegisterInstructions(foreign, expected), /foreign program/);

  // Capability instruction referencing fee payer rejected.
  const touchesPayer = clone();
  (touchesPayer.instructions[1]!.keys as { pubkey: string; isSigner: boolean; isWritable: boolean }[]).push({
    pubkey: recording.feePayer,
    isSigner: false,
    isWritable: true,
  });
  assert.throws(() => verifyRegisterInstructions(touchesPayer, expected), /fee payer/);

  // Tampered RegisterTrader maxPositions rejected.
  const badData = clone();
  (badData.instructions[0]!.data as number[])[8] = 64;
  assert.throws(() => verifyRegisterInstructions(badData, expected), /RegisterTrader data/);

  // Wrong traderPda rejected.
  const wrongPda = clone();
  (wrongPda as { traderPda: string }).traderPda = PHOENIX_GLOBAL_CONFIG;
  assert.throws(() => verifyRegisterInstructions(wrongPda, expected), /traderPda mismatch/);

  // Capability-only onboarding (`includeRegisterTrader: false`) accepted when valid.
  const capOnly: BuildRegisterIxsResponse = {
    ...clone(),
    includeRegisterTrader: false,
    instructions: [clone().instructions[1]!],
  };
  const verifiedCapOnly = verifyRegisterInstructions(capOnly, expected);
  assert.equal(verifiedCapOnly.length, 1);
  assert.equal(verifiedCapOnly[0]!.keys[1]!.pubkey.toBase58(), PHOENIX_LOG_AUTHORITY);
});

test('capability profile binds all eight account addresses, roles, changes and the six enabled capabilities', () => {
  const response = recording.buildRegisterResponse;
  const cap = response.instructions[1]!;
  const expected = { vault: recording.vault, feePayer: recording.feePayer };
  const verify = (patch: Partial<typeof cap>) => verifyRegisterInstructions({
    ...response, instructions: [response.instructions[0]!, { ...cap, ...patch }],
  }, expected);
  for (const index of cap.keys.keys()) {
    const key = cap.keys[index]!;
    for (const mutation of [
      { pubkey: recording.vault }, { isSigner: !key.isSigner }, { isWritable: !key.isWritable },
      { isWritable: String(key.isWritable) as unknown as boolean },
    ]) {
      assert.throws(() => verify({ keys: cap.keys.with(index, { ...key, ...mutation }) }));
    }
  }
  for (const index of cap.data.keys()) {
    assert.throws(() => verify({ data: cap.data.with(index, cap.data[index]! ^ 1) }));
  }
  assert.throws(() => verify({ keys: [...cap.keys, cap.keys[5]!] }));
  assert.throws(() => verify({ keys: cap.keys.slice(0, -1) }));
  assert.throws(() => verify({ data: [...cap.data, 1] }));
  assert.throws(() => verifyRegisterInstructions({ ...response, maxPositions: 31 }, expected));
  assert.throws(() => verifyRegisterInstructions({ ...response, traderOnboarder: recording.vault }, expected));
});

test('onboarding.confirm checks chain-only Trader authority and capability flags', async () => {
  const onboarding = createPhoenixOnboarding();
  const missing: Ctx = { rpc: makeRpc(null), now: 1_796_414_960_000 };
  assert.equal(await onboarding.confirm(missing, recording.vault), false);

  const ready: Ctx = {
    rpc: makeRpc(makeTraderAccount({ address: recording.traderPda, authority: recording.vault, flags: 62 })),
    now: 1_796_414_960_000,
  };
  assert.equal(await onboarding.confirm(ready, recording.vault), true);

  const disabledCaps: Ctx = {
    rpc: makeRpc(makeTraderAccount({ address: recording.traderPda, authority: recording.vault, flags: 0 })),
    now: 1_796_414_960_000,
  };
  assert.equal(await onboarding.confirm(disabledCaps, recording.vault), false);

  const wrongAuthority: Ctx = {
    rpc: makeRpc(makeTraderAccount({ address: recording.traderPda, authority: recording.feePayer, flags: 62 })),
    now: 1_796_414_960_000,
  };
  assert.equal(await onboarding.confirm(wrongAuthority, recording.vault), false);
});
