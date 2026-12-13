/** Transfer-only lookup provenance. No site-supplied account bytes participate. */
import { utils } from "@sqds/multisig";
import { PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import type { AddressLookupTableAccount, VersionedMessage } from "@solana/web3.js";
import type { Address, Ix, Rpc, RpcHelpers, VerifiedRead, AccountInfo } from "@opensquadron/contracts";
import { verifiedReadPreimage } from "@opensquadron/contracts";
import { decompileStoredMessage, EndpointMismatchError } from "@opensquadron/decode";
import { checkEndpointPair, forgetSharedReads, MAX_CLOCK_SECONDS_GAP, MAX_SLOT_GAP, signingLookupTable } from "@opensquadron/solana";
import { decodeVaultMessage, sha256Hex } from "@opensquadron/txcheck";
import { fromB64, sameInstructions } from "./review.ts";
import { ImportStop } from "./stops.ts";

const stale = "The address lookup is out of date. Check both RPC providers and review again.";
const conflict = "The lookup table addresses or indices overlap. Ask for a transaction with unique accounts.";
const invalid = "The lookup table or index is invalid. Ask for a new transaction.";
const delayed = "These addresses were just added to a lookup table. Wait for the next slot and review again.";
const clockProblem = "Couldn’t verify a current slot with both RPC providers. Review again.";
const badRead = "Couldn’t verify the lookup table with both RPC providers. Review again.";
export const LOOKUP_CHANGED = "A lookup table changed. Request a new transaction and check every address.";

function stop(message: string): never { throw new ImportStop("lookupTables", message); }
const slotOk = (slot: number, floor = 0) => Number.isSafeInteger(slot) && slot >= floor;
const timeOk = (ts: number) => Number.isSafeInteger(ts) && Math.abs(Date.now() / 1000 - ts) <= MAX_CLOCK_SECONDS_GAP;
const pairOK = (endpoints: [string, string]) => endpoints.length === 2 && checkEndpointPair(...endpoints).ok;

export interface LookupEntry {
  address: Address;
  dataHash: string;
  lamports: string;
  writable: { index: number; address: Address }[];
  readonly: { index: number; address: Address }[];
}

export interface LookupProof {
  endpoints: [string, string];
  slot: number;
  entries: LookupEntry[];
  tables: AddressLookupTableAccount[];
}

/** Refuse aliases, outside signers and unused table keys before sending any table ID to RPC. */
export function lookupIds(message: VersionedMessage, vault: Address, multisig: Address): Address[] {
  if (message.version === "legacy" || !message.addressTableLookups.length) return [];
  if (message.header.numRequiredSignatures !== 1 || message.header.numReadonlySignedAccounts !== 0 ||
      message.staticAccountKeys[0]?.toBase58() !== vault)
    stop("Use the selected vault as the only signer and fee payer for a lookup transaction.");
  const refs = message.addressTableLookups;
  const ids = refs.map(t => t.accountKey.toBase58());
  const keys = message.staticAccountKeys.map(k => k.toBase58());
  const used = new Set(message.compiledInstructions.flatMap(ix => [...ix.accountKeyIndexes]));
  let count = keys.length;
  for (const ref of refs) {
    const indices = [...ref.writableIndexes, ...ref.readonlyIndexes];
    if (!indices.length) stop(invalid);
    if (new Set(indices).size !== indices.length) stop(conflict);
    count += indices.length;
  }
  if (refs.length > 4 || count > 64) stop("Use at most four lookup tables and 64 accounts for a payment request.");
  if (new Set([...keys, ...ids, multisig]).size !== keys.length + ids.length + 1) stop(conflict);
  for (let i = keys.length; i < count; i++) if (!used.has(i)) stop("Remove unused addresses from the lookup request.");
  return ids;
}

type Batch = { accounts: (AccountInfo | null)[]; read: VerifiedRead; minContextSlot: number };

/** The earlier paired clock sets a lower bound for both legs. Both legs must be recent even when the account bytes agree. */
async function tableClock(rpc: Rpc & Partial<Pick<RpcHelpers, "readClock">>, minContextSlot: number) {
  if (!rpc.readClock) stop(clockProblem);
  const { read, clock } = await rpc.readClock({ commitment: "confirmed", minContextSlot }).catch(() => stop(clockProblem));
  if (!read.match || !clock || !pairOK(read.endpoints)) throw new EndpointMismatchError();
  if (read.slots.length !== 2 || read.slots.some(slot => !slotOk(slot, minContextSlot)) ||
      !slotOk(clock.slot, minContextSlot) || !timeOk(clock.unixTimestamp) ||
      Math.max(...read.slots, clock.slot) - Math.min(...read.slots, clock.slot) > MAX_SLOT_GAP) stop(stale);
  return { endpoints: read.endpoints, floor: Math.max(minContextSlot, clock.slot, Math.min(...read.slots)), time: clock.unixTimestamp };
}

export async function readBatch(rpc: Rpc, addresses: Address[], floor: number, lookup: boolean): Promise<Batch> {
  forgetSharedReads();
  const clock = lookup ? await tableClock(rpc, floor) : null;
  const minContextSlot = clock?.floor ?? floor;
  const { accounts, read } = await rpc.readVerified(addresses, { commitment: "confirmed", minContextSlot })
    .catch(error => { if (lookup) stop(badRead); throw error; });
  if (!read.match || !pairOK(read.endpoints) || (clock && read.endpoints.some((endpoint, i) => endpoint !== clock.endpoints[i])))
    throw new EndpointMismatchError();
  if (clock && (!timeOk(clock.time) || read.accounts.some(a => !slotOk(a.slot, minContextSlot) ||
    a.slot - minContextSlot > MAX_SLOT_GAP))) stop(stale);
  if (accounts.length !== addresses.length || read.accounts.length !== addresses.length ||
      addresses.some((address, i) => {
        const info = accounts[i];
        const proof = read.accounts[i];
        return proof?.address !== address || !slotOk(proof.slot, minContextSlot) ||
          (info !== null && (info?.address !== address || info.slot !== proof.slot)) ||
          proof.dataHash !== sha256Hex(verifiedReadPreimage(info ? fromB64(info.dataB64) : null));
      })) throw new ImportStop("missing", lookup ? badRead : "Account data is incomplete or out of date. Refresh and try again.");
  return { accounts, read, minContextSlot };
}

/** Reconstruct the exact loaded account order from the original message after both providers agree. */
export function resolveLookups(message: VersionedMessage, multisig: Address, ids: Address[], batch: Batch, offset = 0): LookupProof {
  const { accounts, read } = batch;
  if (message.version !== 0 || ids.length !== message.addressTableLookups.length || !ids.length) stop(invalid);
  const entries: LookupEntry[] = [];
  const tables = message.addressTableLookups.map((ref, i) => {
    const address = ids[i]!;
    const account = accounts[offset + i];
    if (!account || account.lamports === "0") stop("A lookup table is missing or closed. Ask for a new transaction.");
    if (ref.accountKey.toBase58() !== address || account.address !== address || !/^[1-9]\d{0,19}$/.test(account.lamports)) stop(invalid);
    let table: AddressLookupTableAccount;
    try { table = signingLookupTable(account, address); }
    catch (error) {
      if (error instanceof Error && /deactivated/i.test(error.message))
        stop("A lookup table is deactivated. Ask for a new transaction.");
      stop(invalid);
    }
    const { addresses, lastExtendedSlot, lastExtendedSlotStartIndex } = table.state;
    if (addresses.length > 256 || !addresses.length || lastExtendedSlotStartIndex >= addresses.length) stop(invalid);
    if (!slotOk(lastExtendedSlot) || lastExtendedSlot > account.slot) stop(stale);
    const at = (index: number) => {
      const key = addresses[index];
      if (!key) stop(invalid);
      // The account slot describes the primary leg only. Both providers must be
      // past the extension slot before a new index is usable, even when bytes match.
      if (lastExtendedSlot >= batch.minContextSlot && index >= lastExtendedSlotStartIndex) stop(delayed);
      return { index, address: key.toBase58() };
    };
    entries.push({ address, dataHash: read.accounts[offset + i]!.dataHash, lamports: account.lamports,
      writable: [...ref.writableIndexes].map(at), readonly: [...ref.readonlyIndexes].map(at) });
    return table;
  });
  const keys = message.getAccountKeys({ addressLookupTableAccounts: tables });
  const expanded = Array.from({ length: keys.length }, (_, i) => keys.get(i)!.toBase58());
  if (new Set([...expanded, ...ids, multisig]).size !== keys.length + ids.length + 1) stop(conflict);
  return { entries, tables, slot: Math.max(...read.accounts.map(a => a.slot)), endpoints: [...read.endpoints] };
}

export function sameLookups(original: LookupProof | undefined, latest: LookupProof | undefined) {
  if (!latest || !original) return latest === original;
  if (original.tables.length !== latest.tables.length) return false;
  for (const [i, table] of latest.tables.entries()) {
    const prior = original.tables[i]!;
    if (!prior.key.equals(table.key) || !prior.isActive() ||
        table.state.lastExtendedSlot !== prior.state.lastExtendedSlot ||
        table.state.lastExtendedSlotStartIndex !== prior.state.lastExtendedSlotStartIndex ||
        table.state.authority?.toBase58() !== prior.state.authority?.toBase58() ||
        table.state.addresses.length !== prior.state.addresses.length ||
        table.state.addresses.some((address, index) => !address.equals(prior.state.addresses[index]!))) return false;
  }
  return latest.slot >= original.slot &&
    JSON.stringify(original.entries) === JSON.stringify(latest.entries) &&
    JSON.stringify(original.endpoints) === JSON.stringify(latest.endpoints);
}

/** Squads prefers static keys when they fit. Only admit its compressed fallback
 * when it preserves the very same table IDs, indices, privileges and instruction bytes. */
export function lookupPayload(vault: Address, instructions: Ix[], proof: LookupProof): string | null {
  const vaultPda = new PublicKey(vault);
  const message = new TransactionMessage({
    payerKey: vaultPda, recentBlockhash: PublicKey.default.toBase58(),
    instructions: instructions.map(ix => new TransactionInstruction({
      programId: new PublicKey(ix.programId),
      keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
      data: Buffer.from(ix.dataB64, "base64"),
    })),
  });
  const compact = Uint8Array.from(utils.transactionMessageToMultisigTransactionMessageBytes({
    message, addressLookupTableAccounts: proof.tables, vaultPda,
  }));
  const actual = decodeVaultMessage(compact, 0).addressTableLookups;
  const expected = proof.entries.map(e => ({ accountKey: e.address,
    writableIndexes: e.writable.map(k => k.index), readonlyIndexes: e.readonly.map(k => k.index) }));
  if (JSON.stringify(actual) !== JSON.stringify(expected) ||
      !sameInstructions(instructions, decompileStoredMessage(compact, { encoding: "compact", lookupTables: proof.tables }))) return null;
  return sha256Hex(compact);
}
