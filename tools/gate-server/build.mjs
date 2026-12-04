import { verify } from 'node:crypto';
import {
  AddressLookupTableAccount, Keypair, PublicKey, Transaction,
  TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import * as squads from '@sqds/multisig';

export const KINDS = ['approve', 'execute', 'execute-with-lookup-table', 'pair', 'create'];
const U64_MAX = (1n << 64n) - 1n;

export class InputError extends Error {}
export function requireInput(condition, message) {
  if (!condition) throw new InputError(message);
}
export function address(value, field) {
  requireInput(typeof value === 'string', `${field} must be a base58 address`);
  try { return new PublicKey(value); }
  catch { throw new InputError(`${field} must be a base58 address`); }
}
export function index(value, field = 'transactionIndex') {
  requireInput(typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value), `${field} must be a decimal u64 string`);
  const parsed = BigInt(value);
  requireInput(parsed <= U64_MAX, `${field} exceeds u64`);
  return parsed;
}
function integer(value, field, max) {
  requireInput(Number.isSafeInteger(value) && value >= 0 && value <= max, `${field} is out of range`);
  return value;
}
export function base64(value, field) {
  requireInput(typeof value === 'string' && value.length > 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value), `${field} must be base64`);
  return Buffer.from(value, 'base64');
}
export function lookupTables(values = []) {
  requireInput(Array.isArray(values) && values.length <= 32, 'lookupTables must be an array of at most 32 tables');
  const seen = new Set();
  return values.map((table) => {
    requireInput(table && typeof table === 'object', 'lookup table must be an object');
    const key = address(table.key, 'lookupTables.key');
    requireInput(!seen.has(key.toBase58()), 'lookup table keys must be unique');
    seen.add(key.toBase58());
    requireInput(Array.isArray(table.addresses) && table.addresses.length <= 256, 'table addresses must be an array of at most 256 keys');
    return new AddressLookupTableAccount({ key, state: {
      deactivationSlot: U64_MAX, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
      addresses: table.addresses.map((key) => address(key, 'lookupTables.addresses')),
    } });
  });
}

// Only these two read methods reach the SDK. There is no transaction submission API.
export function offlineConnection(multisig, transactionIndex, data, tables) {
  const [expected] = squads.getTransactionPda({ multisigPda: multisig, index: transactionIndex });
  return {
    async getAccountInfo(key) {
      requireInput(key.equals(expected), 'SDK requested an unexpected account');
      return { data, owner: squads.PROGRAM_ID, executable: false, lamports: 0, rentEpoch: 0 };
    },
    async getAddressLookupTable(key) {
      const value = tables.find((table) => table.key.equals(key));
      requireInput(value, `lookup table ${key} is missing`);
      return { value, context: { slot: 0 } };
    },
  };
}

function signatureValid(pubkey, message, signature) {
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return signature.length === 64 && verify(null, message, {
    key: Buffer.concat([prefix, pubkey.toBuffer()]), format: 'der', type: 'spki',
  }, signature);
}

/** Build directly with the independent SDK; no application builder or RPC is used. */
export async function buildTransactions(input) {
  requireInput(input && typeof input === 'object' && !Array.isArray(input), 'body must be an object');
  requireInput(KINDS.includes(input.kind), `kind must be one of ${KINDS.join(', ')}`);
  if (input.memo !== undefined) requireInput(typeof input.memo === 'string' && Buffer.byteLength(input.memo) <= 512, 'memo must be a string of at most 512 bytes');
  const payer = address(input.payer, 'payer');
  requireInput(PublicKey.isOnCurve(payer.toBytes()), 'payer must be an on-curve wallet');
  const blockhash = address(input.blockhash, 'blockhash').toBase58();
  const lastValidBlockHeight = integer(input.lastValidBlockHeight, 'lastValidBlockHeight', Number.MAX_SAFE_INTEGER);
  if (input.kind === 'pair') {
    requireInput(Array.isArray(input.transactions) && input.transactions.length === 2, 'pair requires exactly two transactions');
    const transactions = [];
    for (const item of input.transactions) {
      requireInput(item && typeof item === 'object' && item.kind !== 'pair', 'nested pairs are not supported');
      const built = await buildTransactions({ ...input, ...item, payer: input.payer, blockhash, lastValidBlockHeight });
      transactions.push(...built.transactions);
    }
    return { transactions };
  }
  let multisig;
  let tx;
  let createKey;
  let tables = [];
  let transactionIndex;
  if (input.kind === 'create') {
    // Only an expendable anti-front-running key lives here; never a member key.
    requireInput(input.createKeySignatureB64 === undefined || input.createKey !== undefined, 'createKeySignatureB64 requires createKey');
    const signer = input.createKey === undefined ? Keypair.generate() : undefined;
    createKey = signer?.publicKey ?? address(input.createKey, 'createKey');
    requireInput(!createKey.equals(payer), 'create key must be separate from the wallet payer');
    multisig = squads.getMultisigPda({ createKey })[0];
    const treasury = address(input.treasury, 'treasury');
    requireInput(Array.isArray(input.members) && input.members.length > 0 && input.members.length <= 32, 'members must contain 1 to 32 members');
    const members = input.members.map((member) => {
      requireInput(member && typeof member === 'object', 'member must be an object');
      const mask = integer(member.permissions, 'member.permissions', 7);
      requireInput(mask > 0, 'member permissions must be nonzero');
      return { key: address(member.key, 'member.key'), permissions: { mask } };
    });
    requireInput(new Set(members.map((member) => member.key.toBase58())).size === members.length, 'members must be unique');
    const threshold = integer(input.threshold, 'threshold', members.length);
    requireInput(threshold > 0 && threshold <= members.filter((member) => member.permissions.mask & 2).length, 'threshold exceeds voting members');
    requireInput(members.some((member) => member.permissions.mask & 1) && members.some((member) => member.permissions.mask & 4), 'members need Initiate and Execute permissions');
    const ix = squads.instructions.multisigCreateV2({
      treasury, creator: payer, multisigPda: multisig, createKey,
      configAuthority: input.configAuthority == null ? null : address(input.configAuthority, 'configAuthority'),
      rentCollector: input.rentCollector == null ? null : address(input.rentCollector, 'rentCollector'),
      threshold, members, timeLock: integer(input.timeLockSec, 'timeLockSec', 7_776_000),
      memo: input.memo,
    });
    tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message());
    if (signer) tx.sign([signer]);
    else if (input.createKeySignatureB64 !== undefined) {
      const signature = base64(input.createKeySignatureB64, 'createKeySignatureB64');
      requireInput(signatureValid(createKey, tx.message.serialize(), signature), 'create-key signature does not match the message');
      tx.addSignature(createKey, signature);
    }
  } else {
    multisig = address(input.multisig, 'multisig');
    transactionIndex = index(input.transactionIndex);
    if (input.kind === 'approve') {
      tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(squads.instructions.proposalApprove({
        multisigPda: multisig, transactionIndex, member: payer, memo: input.memo,
      }));
    } else {
      const data = base64(input.transactionAccountB64, 'transactionAccountB64');
      requireInput(data.subarray(0, 8).equals(Buffer.from(squads.generated.vaultTransactionDiscriminator)), 'transactionAccountB64 has the wrong discriminator');
      let account;
      try { [account] = squads.accounts.VaultTransaction.deserialize(data); }
      catch { throw new InputError('transactionAccountB64 is not a VaultTransaction'); }
      requireInput(account.multisig.equals(multisig) && BigInt(account.index.toString()) === transactionIndex, 'VaultTransaction does not match multisig and index');
      tables = lookupTables(input.lookupTables);
      const connection = offlineConnection(multisig, transactionIndex, data, tables);
      const { instruction } = await squads.instructions.vaultTransactionExecute({ connection, multisigPda: multisig, transactionIndex, member: payer });
      const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [instruction] }).compileToV0Message(tables);
      requireInput(input.kind !== 'execute' || message.addressTableLookups.length === 0, 'execute requires zero lookup tables; use execute-with-lookup-table');
      requireInput(input.kind !== 'execute-with-lookup-table' || message.addressTableLookups.length > 0, 'execute-with-lookup-table requires a used lookup table');
      tx = new VersionedTransaction(message);
    }
  }
  const legacy = tx instanceof Transaction;
  const bytes = legacy ? tx.serialize({ requireAllSignatures: false, verifySignatures: false }) : Buffer.from(tx.serialize());
  requireInput(bytes.length <= 1232, 'transaction exceeds the 1232-byte packet limit');
  const message = legacy ? tx.compileMessage() : tx.message;
  const keys = legacy ? message.accountKeys : message.staticAccountKeys;
  return { transactions: [{
    kind: input.kind, format: legacy ? 'legacy' : 'v0', txB64: bytes.toString('base64'), byteLength: bytes.length,
    feePayer: payer.toBase58(), multisig: multisig.toBase58(),
    ...(transactionIndex === undefined ? {} : { transactionIndex: transactionIndex.toString() }),
    ...(createKey === undefined ? {} : { createKey: createKey.toBase58() }),
    requiredSigners: keys.slice(0, message.header.numRequiredSignatures).map((key) => key.toBase58()),
    lastValidBlockHeight,
    lookupTables: tables.map((table) => ({ key: table.key.toBase58(), addresses: table.state.addresses.map((key) => key.toBase58()) })),
  }] };
}
