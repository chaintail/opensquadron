import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import type { PhoenixDecodeFile, PhoenixSequenceFile } from './corpus.ts';
import { generate, outputDirectory } from './generate.ts';
import { CANONICAL_MINT, EMBER_PROGRAM, EMBER_STATE, ETERNAL_PROGRAM, USDC_ASSET, encode, oracle, oracleBytes, sha256 } from './oracle.ts';
import type { Ven07DecodeFile } from './ven07.ts';
import { decompileCompactVaultMessage } from './ven07.ts';

const readIxFile = async (): Promise<PhoenixDecodeFile> =>
  JSON.parse(await readFile(new URL('ix.json', outputDirectory), 'utf8')) as PhoenixDecodeFile;
const readSeqFile = async (): Promise<PhoenixSequenceFile> =>
  JSON.parse(await readFile(new URL('withdraw-approval.json', outputDirectory), 'utf8')) as PhoenixSequenceFile;
const readVen07File = async (): Promise<Ven07DecodeFile> =>
  JSON.parse(await readFile(new URL('ven07.json', outputDirectory), 'utf8')) as Ven07DecodeFile;

const disc = (name: string): Buffer => createHash('sha256').update(name).digest().subarray(0, 8);
const u64 = (raw: string): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(raw));
  return b;
};
const u128 = (raw: string): Buffer => {
  const v = BigInt(raw);
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(v & 0xffff_ffff_ffff_ffffn, 0);
  b.writeBigUInt64LE(v >> 64n, 8);
  return b;
};
const optU64 = (raw: string | null): Buffer => (raw === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), u64(raw)]));

test('Phoenix corpus regenerates byte for byte offline', async () => {
  assert.deepEqual(await generate(true), {
    files: 4,
    cases: 64,
    sha: sha256(await readFile(new URL('manifest.json', outputDirectory))),
  });
});

test('manifest pins @ellipsis-labs/rise@0.12.1, fixture hash, file hashes and counts', async () => {
  const manifestBytes = await readFile(new URL('manifest.json', outputDirectory));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(encode(manifest), manifestBytes.toString('utf8'));
  assert.equal(manifest.format, 'vectors-decode-v1');
  assert.equal(manifest.network, 'offline');
  assert.equal(manifest.programId, ETERNAL_PROGRAM);
  assert.equal(manifest.emberProgramId, EMBER_PROGRAM);
  assert.equal(manifest.emberState, EMBER_STATE);
  assert.equal(manifest.oracle.package, '@ellipsis-labs/rise');
  assert.equal(manifest.oracle.version, '0.12.1');
  assert.equal(manifest.oracle.fixtureSha256, sha256(oracleBytes));

  const ixBytes = await readFile(new URL('ix.json', outputDirectory));
  const seqBytes = await readFile(new URL('withdraw-approval.json', outputDirectory));
  const ven07Bytes = await readFile(new URL('ven07.json', outputDirectory));
  const ixDoc = await readIxFile();
  const seqDoc = await readSeqFile();
  const ven07Doc = await readVen07File();
  assert.equal(encode(ven07Doc), ven07Bytes.toString('utf8'));
  assert.equal(ven07Doc.format, 'vectors-decode-v1');
  assert.equal(ven07Doc.source, 'proof/ven07.json');
  assert.deepEqual(manifest.files['ix.json'], { sha256: sha256(ixBytes), bytes: ixBytes.length, cases: ixDoc.cases.length });
  assert.deepEqual(manifest.files['withdraw-approval.json'], { sha256: sha256(seqBytes), bytes: seqBytes.length, cases: seqDoc.cases.length });
  assert.deepEqual(manifest.files['ven07.json'], {
    sha256: sha256(ven07Bytes),
    bytes: ven07Bytes.length,
    cases: ven07Doc.cases.length + ven07Doc.storedMessages.length,
  });
  assert.equal(manifest.coverage.singleCases, ixDoc.cases.length);
  assert.equal(manifest.coverage.sequenceCases, seqDoc.cases.length);
  assert.equal(manifest.coverage.ven07SingleCases, ven07Doc.cases.length);
  assert.equal(manifest.coverage.ven07StoredMessages, ven07Doc.storedMessages.length);
  assert.equal(new Set(ixDoc.cases.map((c) => c.name)).size, ixDoc.cases.length);
  assert.equal(new Set(seqDoc.cases.map((c) => c.name)).size, seqDoc.cases.length);
  assert.equal(new Set(ven07Doc.cases.map((c) => c.name)).size, ven07Doc.cases.length);
  assert.equal(new Set(ven07Doc.storedMessages.map((m) => m.name)).size, ven07Doc.storedMessages.length);
});

test('ven07 compiled Squads vault messages decompile cleanly with promoted vault/canonical-mint privileges', async () => {
  const ven07Doc = await readVen07File();
  assert.equal(ven07Doc.storedMessages.length, 8);
  assert.equal(ven07Doc.cases.length, 10);

  const byMsgName = new Map(ven07Doc.storedMessages.map((m) => [m.name, m]));
  for (const msg of ven07Doc.storedMessages) {
    const compact = Buffer.from(msg.compactHex, 'hex');
    assert.equal(sha256(compact), msg.payloadSha256, msg.name);
    const decompiled = decompileCompactVaultMessage(compact);
    assert.deepEqual(decompiled, msg.inputs, `${msg.name}: compact decompile mismatch`);
    for (const ix of msg.inputs) IxSchema.parse(ix);
    for (const action of msg.expectedActions) DecodedActionSchema.parse(action);
    for (const flag of msg.expectedFlags) RiskFlagSchema.parse(flag);
  }

  // Verify the four mainnet proof/ven07.json messages carry Squads-promoted flags.
  const depositMsg = byMsgName.get('ven07_msg_deposit')!;
  assert.equal(depositMsg.inputs[0]!.keys[2]!.isSigner, true);
  assert.equal(depositMsg.inputs[0]!.keys[2]!.isWritable, true);
  assert.equal(depositMsg.inputs[0]!.keys[3]!.pubkey, CANONICAL_MINT);
  assert.equal(depositMsg.inputs[0]!.keys[3]!.isSigner, false);
  assert.equal(depositMsg.inputs[0]!.keys[3]!.isWritable, true);
  assert.equal(depositMsg.inputs[1]!.keys[0]!.isWritable, true);
  assert.equal(depositMsg.inputs[2]!.keys[3]!.isWritable, true);

  for (const msgName of ['ven07_msg_open', 'ven07_msg_close']) {
    const msg = byMsgName.get(msgName)!;
    assert.equal(msg.inputs[0]!.keys[3]!.isSigner, true);
    assert.equal(msg.inputs[0]!.keys[3]!.isWritable, true);
  }

  const withdrawMsg = byMsgName.get('ven07_msg_withdraw')!;
  assert.equal(withdrawMsg.inputs[0]!.keys[2]!.isWritable, true);
  assert.equal(withdrawMsg.inputs[1]!.keys[3]!.isWritable, true);
  assert.equal(withdrawMsg.inputs[2]!.keys[0]!.isWritable, true);

  // Every single-instruction ven07 case matches its parent compiled message instruction.
  for (const c of ven07Doc.cases) {
    IxSchema.parse(c.input);
    DecodedActionSchema.parse(c.expected);
    for (const f of c.expectedFlags) RiskFlagSchema.parse(f);
    const parent = byMsgName.get(c.storedMessage);
    assert.ok(parent, `missing parent storedMessage ${c.storedMessage}`);
    assert.deepEqual(c.input, parent.inputs[c.instructionIndex], `${c.name}: input disagrees with parent message`);
  }
});

test('independent wire serialization matches @ellipsis-labs/rise@0.12.1 bytes for every case', async () => {
  const ixDoc = await readIxFile();
  for (const c of ixDoc.cases) {
    IxSchema.parse(c.input);
    DecodedActionSchema.parse(c.expected);
    for (const f of c.expectedFlags) RiskFlagSchema.parse(f);
    const bytes = Buffer.from(c.input.dataB64, 'base64');
    const p = c.parameters;

    if (p.builder === 'buildCreateAssociatedTokenAccountIdempotentSync') {
      assert.deepEqual(bytes, Buffer.from([1]), c.name);
      assert.equal(c.input.keys.length, 6, c.name);
    } else if (p.builder === 'buildEmberDepositIxResolved') {
      assert.deepEqual(bytes, Buffer.concat([disc('global:deposit'), u64(String(p.amount))]), c.name);
      assert.equal(c.input.keys.length, 8, c.name);
    } else if (p.builder === 'buildDepositFundsIx') {
      assert.deepEqual(bytes, Buffer.concat([disc('global:deposit_funds'), u64(String(p.amount))]), c.name);
    } else if (p.builder === 'buildWithdrawFundsIx') {
      assert.deepEqual(bytes, Buffer.concat([disc('global:withdraw_funds'), u64(String(p.amount))]), c.name);
    } else if (p.builder === 'buildEmberWithdrawIxResolved') {
      const expected = p.amount === null
        ? Buffer.concat([disc('global:withdraw'), Buffer.from([0])])
        : Buffer.concat([disc('global:withdraw'), Buffer.from([1]), u64(String(p.amount))]);
      assert.deepEqual(bytes, expected, c.name);
      assert.equal(c.input.keys.length, 8, c.name);
    } else if (p.builder === 'buildSplTokenApprove') {
      assert.deepEqual(bytes, Buffer.concat([Buffer.from([4]), u64(String(p.amount))]), c.name);
      assert.equal(c.input.keys.length, 3, c.name);
    } else if (p.builder === 'buildPlaceMarketOrderIx') {
      const sideByte = p.side === 'Bid' ? 0 : 1;
      const stbByte = p.selfTradeBehavior === 'Abort' ? 0 : p.selfTradeBehavior === 'CancelProvide' ? 1 : 2;
      const flagByte = p.orderFlags === 'ReduceOnly' ? 128 : 0;
      const expected = Buffer.concat([
        disc('global:place_market_order'),
        Buffer.from([2, sideByte]),
        optU64(p.priceInTicks as string | null),
        u64(String(p.numBaseLots)),
        optU64(p.numQuoteLots as string | null),
        u64(String(p.minBaseLotsToFill)),
        u64(String(p.minQuoteLotsToFill)),
        Buffer.from([stbByte]),
        optU64(p.matchLimit as string | null),
        u128(String(p.clientOrderId)),
        optU64(p.lastValidSlot as string | null),
        Buffer.from([flagByte, p.cancelExisting ? 1 : 0]),
      ]);
      assert.deepEqual(bytes, expected, c.name);
    } else if (p.builder === 'buildRegisterTraderIx') {
      const maxPos = Buffer.alloc(4);
      maxPos.writeUInt32LE(Number(p.maxPositions));
      const expected = Buffer.concat([
        disc('global:register_trader'),
        maxPos,
        Buffer.alloc(4),
        Buffer.from([Number(p.traderPdaIndex), Number(p.traderSubaccountIndex)]),
      ]);
      assert.deepEqual(bytes, expected, c.name);
    } else {
      assert.fail(`Unexpected builder ${String(p.builder)}`);
    }
  }
});

test('approval vectors cover pinned Ember state and non-Ember delegate TOKEN_DELEGATE_OR_CLOSE', async () => {
  const ixDoc = await readIxFile();
  const seqDoc = await readSeqFile();

  const pinned = ixDoc.cases.find((c) => c.name === 'approve_ember_state_x1b')!;
  assert.equal(pinned.expected.kind, 'perp.collateral');
  assert.equal(pinned.expected.direction, 'withdraw');
  assert.equal(pinned.expected.venue, 'phoenix');
  assert.deepEqual(pinned.expected.asset, USDC_ASSET);
  assert.equal(pinned.expected.amount, '5.001468');
  assert.deepEqual(pinned.expectedFlags, []);

  for (const name of ['approve_other_delegate', 'approve_wrong_token_account']) {
    const c = ixDoc.cases.find((x) => x.name === name)!;
    assert.equal(c.expected.kind, 'token.authority', name);
    assert.equal(c.expected.op, 'approve', name);
    assert.equal(c.expectedFlags.length, 1, name);
    assert.equal(c.expectedFlags[0]!.code, 'TOKEN_DELEGATE_OR_CLOSE', name);
  }

  const withdrawOk = seqDoc.cases.find((c) => c.name === 'withdraw_with_pinned_ember_approval')!;
  assert.equal(withdrawOk.expectedActions.length, 1);
  assert.equal(withdrawOk.expectedActions[0]!.kind, 'perp.collateral');
  assert.deepEqual(withdrawOk.expectedFlags, []);

  for (const name of [
    'withdraw_with_other_delegate_raises_flag',
    'withdraw_approving_usdc_ata_raises_flag',
    'withdraw_with_excess_approval_raises_flag',
    'standalone_ember_approval_raises_flag',
  ]) {
    const c = seqDoc.cases.find((x) => x.name === name)!;
    assert.ok(c.expectedFlags.some((f) => f.code === 'TOKEN_DELEGATE_OR_CLOSE'), name);
  }

  assert.equal(PublicKey.isOnCurve(new PublicKey(oracle.pdas.traderPda)), false);
  assert.equal(ixDoc.context.canonicalMint, CANONICAL_MINT);
});
