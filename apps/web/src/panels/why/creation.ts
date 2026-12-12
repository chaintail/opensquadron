import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import type { AddressLookupTableAccount } from "@solana/web3.js";
import { generated, instructions, types, utils } from "@sqds/multisig";
import type { accounts } from "@sqds/multisig";
import type { InnerPlan, RpcCompiledInstruction, RpcTransaction } from "@opensquadron/contracts";
import { runIdFromMemo } from "@opensquadron/contracts/agentic";
import { SQUADS_PROGRAM_ID, transactionBufferPda, transactionPda, vaultPda } from "@opensquadron/squads";
import { decodeBase58 } from "../../app/address.ts";

/** Same compact SmallVec message kept by the app’s proposal reader. */
export function storedMessage(vault: accounts.VaultTransaction): Buffer {
  const { message } = vault;
  return types.transactionMessageBeet.serialize({
    ...message,
    instructions: message.instructions.map(ix => ({ ...ix, accountIndexes: [...ix.accountIndexes], data: [...ix.data] })),
    addressTableLookups: message.addressTableLookups.map(table => ({
      ...table, writableIndexes: [...table.writableIndexes], readonlyIndexes: [...table.readonlyIndexes],
    })),
  })[0];
}

/** Compile the executable plan, never its untrusted action labels or prose. The builder tries
 * inline first, even if the plan offers lookup tables. Only tables in the stored message matter. */
export function samePlan(
  vault: accounts.VaultTransaction, plan: InnerPlan, tables: AddressLookupTableAccount[],
): boolean {
  if (!plan.instructions.length || plan.instructions.length > 255 || plan.vaultIndex !== vault.vaultIndex ||
    plan.ephemeralSigners !== vault.ephemeralSignerBumps.length || tables.length !== vault.message.addressTableLookups.length) return false;
  let previous = -1;
  for (const [index, table] of tables.entries()) {
    const next = plan.lookupTables.indexOf(table.key.toBase58());
    if (next <= previous || !table.key.equals(vault.message.addressTableLookups[index]!.accountKey)) return false;
    previous = next;
  }
  const payerKey = new PublicKey(vaultPda(vault.multisig.toBase58(), vault.vaultIndex));
  const message = new TransactionMessage({
    payerKey, recentBlockhash: PublicKey.default.toBase58(),
    instructions: plan.instructions.map(ix => new TransactionInstruction({
      programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, "base64"),
      keys: ix.keys.map(key => ({ ...key, pubkey: new PublicKey(key.pubkey) })),
    })),
  });
  const encoded = utils.transactionMessageToMultisigTransactionMessageBytes({
    message, vaultPda: payerKey, addressLookupTableAccounts: tables,
  });
  return storedMessage(vault).equals(Buffer.from(encoded));
}

function data(ix: RpcCompiledInstruction): Buffer | undefined {
  // A Solana packet is at most 1232 bytes. Bound the quadratic base58 decode.
  const bytes = ix.data.length <= 1683 && decodeBase58(ix.data);
  return bytes && bytes.length <= 1232 ? Buffer.from(bytes) : undefined;
}

function matches(keys: string[], ix: RpcCompiledInstruction, expected: TransactionInstruction): boolean {
  return keys[ix.programIdIndex] === SQUADS_PROGRAM_ID && ix.accounts.length === expected.keys.length &&
    ix.accounts.every((k, i) => keys[k] === expected.keys[i]!.pubkey.toBase58()) && data(ix)?.equals(expected.data) === true;
}

function isBuffer(multisig: string, creator: string, address: string): boolean {
  for (let i = 0; i < 256; i++) if (transactionBufferPda(multisig, creator, i) === address) return true;
  return false;
}

/** Agent submissions have one signer, optional compute settings, then two top-level Squads
 * instructions. A transfer memo, CPI, failed attempt or later vote cannot name a run here.
 * A successful buffer finalization consumes the buffer into the same immutable vault PDA. */
export function creationRunId(tx: RpcTransaction, signature: string, vault: accounts.VaultTransaction): string | null {
  const { signatures, message } = tx.transaction;
  const { accountKeys: keys, instructions: ixs } = message;
  const sig = decodeBase58(signature);
  if (tx.meta?.err !== null || tx.slot < 1 || signatures.length !== 1 || signatures[0] !== signature ||
    sig?.length !== 64 || !sig.some(byte => byte !== 0) || keys[0] !== vault.creator.toBase58() ||
    tx.meta.loadedAddresses?.writable?.length || tx.meta.loadedAddresses?.readonly?.length ||
    new Set(keys).size !== keys.length || ixs.length < 2 || ixs.length > 5) return null;

  const budget = new Set<number>();
  for (const ix of ixs.slice(0, -2)) {
    const bytes = data(ix);
    if (keys[ix.programIdIndex] !== ComputeBudgetProgram.programId.toBase58() || ix.accounts.length || !bytes) return null;
    const op = bytes[0];
    if (op === undefined || budget.has(op) || (op !== 1 && op !== 2 && op !== 3) || bytes.length !== (op === 3 ? 9 : 5)) return null;
    budget.add(op);
  }
  const create = ixs.at(-2)!;
  const bytes = data(create);
  const { multisig, creator, vaultIndex, ephemeralSignerBumps } = vault;
  const index = vault.index.toString();
  if (!bytes || keys[create.programIdIndex] !== SQUADS_PROGRAM_ID ||
    !matches(keys, ixs.at(-1)!, instructions.proposalCreate({
      multisigPda: multisig, transactionIndex: BigInt(index), creator, rentPayer: creator,
    }))) return null;
  const buffer = bytes.subarray(0, 8).equals(Buffer.from(generated.vaultTransactionCreateFromBufferInstructionDiscriminator));
  const transactionMessage = buffer ? new Uint8Array(6) : storedMessage(vault);
  // Discriminator, vault index, ephemeral count, vector length and bytes, option tag, string length.
  const offset = 14 + transactionMessage.length;
  if (bytes.length < offset + 6 || bytes[offset] !== 1 || bytes.readUInt32LE(offset + 1) !== bytes.length - offset - 5) return null;
  const memo = bytes.subarray(offset + 5).toString("utf8");
  const runId = runIdFromMemo(memo);
  if (!runId) return null;
  const transaction = new PublicKey(transactionPda(multisig.toBase58(), index));
  const args = { vaultIndex, ephemeralSigners: ephemeralSignerBumps.length, transactionMessage, memo };
  if (!buffer) {
    const expected = generated.createVaultTransactionCreateInstruction({ multisig, creator, rentPayer: creator, transaction }, { args });
    return matches(keys, create, expected) ? runId : null;
  }
  const address = keys[create.accounts[5] ?? -1];
  if (!address || !isBuffer(multisig.toBase58(), creator.toBase58(), address)) return null;
  const expected = generated.createVaultTransactionCreateFromBufferInstruction({
    vaultTransactionCreateItemMultisig: multisig, vaultTransactionCreateItemTransaction: transaction,
    vaultTransactionCreateItemCreator: creator, vaultTransactionCreateItemRentPayer: creator,
    vaultTransactionCreateItemSystemProgram: SystemProgram.programId, transactionBuffer: new PublicKey(address), creator,
  }, { args });
  return matches(keys, create, expected) ? runId : null;
}
