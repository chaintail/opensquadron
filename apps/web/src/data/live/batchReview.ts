import "./runtime.ts";
import { PublicKey, type AddressLookupTableAccount } from "@solana/web3.js";
import { getBatchTransactionPda, getEphemeralSignerPda, getTransactionPda, getVaultPda, types } from "@sqds/multisig";
import type { ProposalView, Rpc } from "@opensquadron/contracts";
import { decodeSquadsAccount, loadVerifiedTables, requireAddress } from "@opensquadron/squads";
import { batchVersion, BATCH_WINDOW, type BatchItem, type BatchReview } from "../api/batch.ts";
import { LiveDataError } from "./errors.ts";

type Decode = (encoded: string, floor: number, tables: AddressLookupTableAccount[]) => Promise<Pick<BatchItem, "actions" | "flags">>;

function invalid(message: string): never { throw new LiveDataError("INVALID_DATA", message); }

/** The batch counter is one-based. A partial execution changes the header, not the item ordinals.
 * Check the parent and every item in the same read, below the ten-key limit of the public pair.
 * Never expose an individual entry as a vault proposal that could be signed independently.
 */
export async function readBatchReview(p: ProposalView, first: number, rpc: Rpc, signal: AbortSignal, decode: Decode): Promise<BatchReview> {
  signal.throwIfAborted();
  if (p.kind !== "batch" || !p.read.match || !Number.isSafeInteger(first) || first < 1 ||
      first > 0xffff_ffff || (first - 1) % BATCH_WINDOW !== 0) invalid("Invalid batch page");
  const multisigPda = new PublicKey(p.multisig);
  const batchIndex = BigInt(p.index);
  const [parent, bump] = getTransactionPda({ multisigPda, index: batchIndex });
  if (p.pdas.transaction !== parent.toBase58()) invalid("Invalid batch address");
  const children = Array.from({ length: Math.min(BATCH_WINDOW, 0x1_0000_0000 - first) }, (_, i) =>
    getBatchTransactionPda({ multisigPda, batchIndex, transactionIndex: first + i }));
  const header = [p.multisig, p.pdas.proposal, p.pdas.transaction];
  const floor = Math.max(...p.read.accounts.map(a => a.slot));
  const { accounts, read } = await rpc.readVerified([...header, ...children.map(([key]) => key.toBase58())], { minContextSlot: floor });
  signal.throwIfAborted();
  if (!read.match || read.endpoints.some((endpoint, i) => endpoint !== p.read.endpoints[i])) {
    throw new LiveDataError("ENDPOINT_MISMATCH", "The verification endpoints changed. Refresh the proposal.");
  }
  if (header.some((address, i) => !accounts[i] ||
      read.accounts.find(r => r.address === address)?.dataHash !== p.read.accounts.find(r => r.address === address)?.dataHash)) {
    invalid("The batch changed. Refresh the proposal.");
  }
  const batch = decodeSquadsAccount(requireAddress(accounts[2], p.pdas.transaction, floor), "Batch");
  const { vaultIndex, size, executedTransactionIndex: executed } = batch;
  if (batch.multisig.toBase58() !== p.multisig || batch.index.toString() !== p.index ||
      batch.bump !== bump || batch.creator.toBase58() !== p.creator || vaultIndex !== p.vaultIndex ||
      batch.vaultBump !== getVaultPda({ multisigPda, index: vaultIndex })[1] ||
      size < executed || first > Math.max(1, size) ||
      (size > 0 && (p.status === "executed") !== (executed === size))) invalid("Invalid batch header");
  const messages: Pick<BatchItem, "ordinal" | "address" | "innerMessageB64">[] = [];
  for (const [i, [key, expectedBump]] of children.entries()) {
    signal.throwIfAborted();
    const ordinal = first + i;
    if (ordinal > size) break;
    const address = key.toBase58();
    const info = accounts[header.length + i];
    if (!info) {
      // A closed child needn't prevent voting on its parent. NOT_FOUND can
      // also mean a missing proposal or lookup table, so bind this case to
      // the exact parent bytes observed together with the absent child.
      const version = batchVersion(p);
      const receipts = read.accounts.filter(row => row.address === address);
      if (info !== null || !version || batchVersion({ ...p, read }) !== version ||
          receipts.length !== 1 || !Number.isSafeInteger(receipts[0]!.slot) || receipts[0]!.slot < floor) {
        invalid("The missing item could not be verified.");
      }
      const error = new LiveDataError("NOT_FOUND", "A batch transaction is unavailable or closed.");
      throw Object.defineProperty(error, "batchVersion", { value: version });
    }
    const row = decodeSquadsAccount(requireAddress(info, address, floor), "VaultBatchTransaction");
    if (row.bump !== expectedBump || row.ephemeralSignerBumps.length > 255 ||
        row.ephemeralSignerBumps.some((value, ephemeralSignerIndex) =>
          getEphemeralSignerPda({ transactionPda: parent, ephemeralSignerIndex })[1] !== value)) invalid("Invalid batch transaction address");
    const message = row.message;
    const innerMessageB64 = types.transactionMessageBeet.serialize({
      ...message,
      instructions: message.instructions.map(ix => ({ ...ix, accountIndexes: [...ix.accountIndexes], data: [...ix.data] })),
      addressTableLookups: message.addressTableLookups.map(t => ({
        ...t, writableIndexes: [...t.writableIndexes], readonlyIndexes: [...t.readonlyIndexes],
      })),
    })[0].toString("base64");
    messages.push({ ordinal, address, innerMessageB64 });
  }
  // Bind all table lookups to this exact page. Never combine new child bytes with older results.
  const resolved = await loadVerifiedTables(rpc, read,
    [...header, ...messages.map(item => item.address)], messages.map(item => item.innerMessageB64),
    { minContextSlot: floor, signal });
  const slot = Math.max(...resolved.read.accounts.map(a => a.slot));
  const items: BatchItem[] = [];
  for (const item of messages) {
    signal.throwIfAborted();
    const details = await decode(item.innerMessageB64, slot, resolved.lookupTables);
    items.push({ ...item, ...details });
  }
  signal.throwIfAborted();
  return { size, executed, first, vaultIndex, items, read: resolved.read };
}
