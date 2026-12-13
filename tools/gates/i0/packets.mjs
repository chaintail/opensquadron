// Only public, offline examples can be issued. Never source a payer, RPC, message
// or blockhash from a URL, callback, local server, wallet or user input.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { buildTransactions } from '../../gate-server/build.mjs';

const read = path => readFileSync(new URL('../../../' + path, import.meta.url));
const txDir = 'apps/ios/ChainCore/Sources/Tx/';
const issued = new WeakMap();
const hash = data => createHash('sha256').update(data).digest();

function packet(id, wire, payer, version) {
  assert.ok(wire.length > 65 && wire.length <= 1232);
  assert.equal(wire[0], 1);
  assert.ok(wire.subarray(1, 65).equals(Buffer.alloc(64)));
  const tx = VersionedTransaction.deserialize(wire);
  const member = tx.message.staticAccountKeys[0];
  assert.equal(tx.message.version, version === 'legacy' ? 'legacy' : 0);
  assert.equal(tx.message.header.numRequiredSignatures, 1);
  assert.equal(member.toBase58(), payer);
  assert.ok(PublicKey.isOnCurve(member.toBytes()));
  assert.ok(wire.equals(Buffer.from(tx.serialize())));
  assert.ok(wire.subarray(65).equals(Buffer.from(tx.message.serialize())));
  const result = Object.freeze({ id, version, wireBytes: wire.length, sha256: hash(wire).toString('hex') });
  issued.set(result, { wire: Buffer.from(wire), payer: member.toBuffer() });
  return result;
}

export function unsignedBytes(example) {
  return Buffer.from(issued.get(example).wire);
}

// Public verifier only. No signing key or submission path exists here.
export function validEd25519(payer, message, signature) {
  if (payer.length !== 32 || signature.length !== 64) return false;
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), payer]),
    type: 'spki', format: 'der',
  });
  return verify(null, message, key, signature);
}

export function verifiedReturn(example, returned) {
  const trusted = issued.get(example);
  if (!trusted || !Buffer.isBuffer(returned) || returned.length !== trusted.wire.length) return false;
  // These fixtures all use one canonical signature slot. The only bytes
  // allowed to differ are that slot, including for a versioned message.
  if (returned[0] !== 1 || !returned.subarray(65).equals(trusted.wire.subarray(65))) return false;
  const signature = returned.subarray(1, 65);
  return !signature.equals(Buffer.alloc(64)) && validEd25519(trusted.payer, returned.subarray(65), signature);
}

async function build(input) {
  assert.ok(['approve', 'execute', 'execute-with-lookup-table'].includes(input.kind));
  const { transactions } = await buildTransactions(input);
  assert.equal(transactions.length, 1);
  const [tx] = transactions;
  assert.deepEqual(tx.requiredSigners, [input.payer]);
  assert.equal(tx.multisig, input.multisig);
  assert.equal(tx.transactionIndex, input.transactionIndex);
  return Buffer.from(tx.txB64, 'base64');
}

function execution(input) {
  return { kind: input.lookupTables.length ? 'execute-with-lookup-table' : 'execute',
    transactionAccountB64: Buffer.from(input.vaultTransactionDataHex, 'hex').toString('base64'),
    lookupTables: input.lookupTables };
}

function fanout(common) {
  // Exercise the long end of the request envelope. This synthetic stored
  // account has 24 destinations, outside the four-row Send flow.
  const multisig = new PublicKey(common.multisig);
  const index = BigInt(common.transactionIndex);
  const [, bump] = squads.getTransactionPda({ multisigPda: multisig, index });
  const [vault, vaultBump] = squads.getVaultPda({ multisigPda: multisig, index: 0 });
  const instructions = Array.from({ length: 24 }, (_, i) => SystemProgram.transfer({
    fromPubkey: vault, toPubkey: new PublicKey(hash('i0/public-destination/' + i)), lamports: 1n,
  }));
  const msg = new TransactionMessage({
    payerKey: vault, recentBlockhash: common.blockhash, instructions,
  }).compileToV0Message();
  const h = msg.header;
  const account = squads.accounts.VaultTransaction.fromArgs({
    multisig, creator: new PublicKey(common.payer), index, bump, vaultIndex: 0, vaultBump,
    ephemeralSignerBumps: new Uint8Array(),
    message: {
      numSigners: h.numRequiredSignatures,
      numWritableSigners: h.numRequiredSignatures - h.numReadonlySignedAccounts,
      numWritableNonSigners: msg.staticAccountKeys.length - h.numRequiredSignatures - h.numReadonlyUnsignedAccounts,
      accountKeys: msg.staticAccountKeys,
      instructions: msg.compiledInstructions.map(ix => ({ programIdIndex: ix.programIdIndex,
        accountIndexes: Uint8Array.from(ix.accountKeyIndexes), data: Uint8Array.from(ix.data) })),
      addressTableLookups: [],
    },
  });
  return { ...common, kind: 'execute', transactionAccountB64: account.serialize()[0].toString('base64') };
}

function payments(payer) {
  // The original fixture's creator is an off-curve synthetic address. Use
  // the public vector payer instead, changing only that one static key.
  const source = read(txDir + 'Tests/PaymentWire.swift').toString();
  assert.match(read(txDir + 'VaultPayments.swift').toString(), /public static let maximum = 4\b/);
  return [['sol', 581], ['spl', 752], ['four', 1035]].map(([id, expectedLength]) => {
    const pattern = new RegExp('static let ' + id + ' = Self\\(([\\s\\S]*?)\\n    \\)');
    const [, record] = source.match(pattern);
    const value = name => record.match(new RegExp(name + ': "([^"]+)"'))[1];
    const original = Buffer.from(value('proposalOnly'), 'base64');
    assert.equal(original.length, expectedLength);
    const tx = VersionedTransaction.deserialize(original);
    const keys = tx.message.staticAccountKeys;
    assert.equal(keys[0].toBase58(), value('creator'));
    assert.equal(PublicKey.isOnCurve(keys[0].toBytes()), false);
    const [create, propose] = tx.message.compiledInstructions.slice(-2);
    for (const ix of [create, propose]) assert.ok(keys[ix.programIdIndex].equals(squads.PROGRAM_ID));
    const [args] = squads.generated.vaultTransactionCreateStruct.deserialize(Buffer.from(create.data));
    assert.ok(Buffer.from(args.args.transactionMessage).equals(Buffer.from(value('compact'), 'base64')));
    assert.equal(args.args.memo, value('memo'));
    if (id === 'four') {
      assert.equal(Buffer.byteLength(args.args.memo), 64);
      assert.ok(record.includes('create: [true, true, true, true]'));
    }
    const offset = original.indexOf(keys[0].toBuffer(), 65);
    assert.ok(offset > 65);
    keys[0] = new PublicKey(payer);
    const expected = Buffer.from(original);
    keys[0].toBuffer().copy(expected, offset);
    const wire = Buffer.from(tx.serialize());
    assert.ok(expected.equals(wire));
    return packet(id, wire, payer, 'v0');
  });
}

export async function examples() {
  const document = JSON.parse(read('packages/vectors/out/squads/tx.json'));
  assert.equal(document.format, 'vectors-v1');
  const records = [];
  let common;
  for (const name of ['approve_legacy', 'execute_v0_0_tables', 'execute_v0_1_tables',
    'execute_v0_2_tables', 'execute_v0_0_tables_ephemeral']) {
    const { input, expected } = document.cases.find(item => item.name === name);
    const approve = name === 'approve_legacy';
    assert.equal(input.feePayer, input.member);
    const base = { payer: input.member, blockhash: input.blockhash, multisig: input.multisig,
      transactionIndex: input.transactionIndex, lastValidBlockHeight: 1 };
    common ??= base;
    assert.deepEqual(base, common);
    const wire = await build({ ...base, ...(approve ? { kind: 'approve' } : execution(input)) });
    assert.equal(wire.length, expected.byteLength);
    assert.ok(wire.equals(Buffer.from(expected.wireHex, 'hex')), 'Gate server and SDK vector differ');
    assert.ok(wire.subarray(65).equals(Buffer.from(expected.messageHex, 'hex')));
    records.push(packet(name, wire, base.payer, approve ? 'legacy' : 'v0'));
  }
  const long = await build(fanout(common));
  assert.equal(long.length, 1137);
  return [...records, packet('long', long, common.payer, 'v0'), ...payments(common.payer)];
}
