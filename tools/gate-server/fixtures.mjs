// Public deterministic test identities, never funded or used on a network.
import { createHash } from 'node:crypto';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { lookupTables } from './build.mjs';

export const key = (name) => Keypair.fromSeed(createHash('sha256').update(`GT-01 offline test: ${name}`).digest());
export const payer = key('payer').publicKey;
export const multisig = squads.getMultisigPda({ createKey: key('multisig').publicKey })[0];
export const common = { payer: payer.toBase58(), blockhash: key('blockhash').publicKey.toBase58(), lastValidBlockHeight: 999_999 };
export const approve = { ...common, kind: 'approve', multisig: multisig.toBase58(), transactionIndex: '18446744073709551614' };

export function execute(tableCount = 0) {
  const transactionIndex = '9007199254740993';
  const [transactionPda, bump] = squads.getTransactionPda({ multisigPda: multisig, index: BigInt(transactionIndex) });
  const [vault, vaultBump] = squads.getVaultPda({ multisigPda: multisig, index: 0 });
  const destinations = [key('recipient-1').publicKey, key('recipient-2').publicKey];
  const instructions = destinations.map((toPubkey) => SystemProgram.transfer({ fromPubkey: vault, toPubkey, lamports: 123456789012345n }));
  const tables = Array.from({ length: tableCount }, (_, n) => ({
    key: key(`table-${n}`).publicKey.toBase58(), addresses: [destinations[n].toBase58()],
  }));
  const message = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message(lookupTables(tables));
  const account = squads.accounts.VaultTransaction.fromArgs({
    multisig, creator: payer, index: BigInt(transactionIndex), bump, vaultIndex: 0, vaultBump,
    ephemeralSignerBumps: new Uint8Array(),
    message: {
      numSigners: message.header.numRequiredSignatures,
      numWritableSigners: message.header.numRequiredSignatures - message.header.numReadonlySignedAccounts,
      numWritableNonSigners: message.staticAccountKeys.length - message.header.numRequiredSignatures - message.header.numReadonlyUnsignedAccounts,
      accountKeys: message.staticAccountKeys,
      instructions: message.compiledInstructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accountIndexes: Uint8Array.from(ix.accountKeyIndexes), data: Uint8Array.from(ix.data) })),
      addressTableLookups: message.addressTableLookups.map((lookup) => ({ ...lookup, writableIndexes: Uint8Array.from(lookup.writableIndexes), readonlyIndexes: Uint8Array.from(lookup.readonlyIndexes) })),
    },
  });
  return {
    ...common, kind: tableCount ? 'execute-with-lookup-table' : 'execute', multisig: multisig.toBase58(), transactionIndex,
    transactionAccountB64: account.serialize()[0].toString('base64'), lookupTables: tables,
    // Exported separately for an oracle that builds its own remaining accounts.
    transactionPda, vault, destinations,
  };
}

export function create() {
  const signer = key('create');
  const request = {
    ...common, kind: 'create', treasury: key('treasury').publicKey.toBase58(),
    members: [{ key: payer.toBase58(), permissions: 7 }], threshold: 1, timeLockSec: 60,
    configAuthority: null, rentCollector: payer.toBase58(), createKey: signer.publicKey.toBase58(),
  };
  const tx = squads.transactions.multisigCreateV2({
    blockhash: request.blockhash, treasury: new PublicKey(request.treasury), creator: payer, createKey: signer.publicKey,
    multisigPda: squads.getMultisigPda({ createKey: signer.publicKey })[0], threshold: 1,
    members: [{ key: payer, permissions: squads.types.Permissions.all() }], timeLock: 60,
    configAuthority: null, rentCollector: payer,
  });
  tx.sign([signer]);
  const signerIndex = tx.message.staticAccountKeys.findIndex((address) => address.equals(signer.publicKey));
  request.createKeySignatureB64 = Buffer.from(tx.signatures[signerIndex]).toString('base64');
  return { request, expected: Buffer.from(tx.serialize()).toString('base64') };
}

export function requests() {
  return [
    ['approve', approve], ['execute', execute()], ['execute-one-table', execute(1)], ['execute-two-tables', execute(2)],
    ['pair', { ...common, kind: 'pair', transactions: [approve, { ...approve, transactionIndex: '18446744073709551615' }] }],
    ['create', create().request],
  ].map(([id, request]) => ({ id, request }));
}
