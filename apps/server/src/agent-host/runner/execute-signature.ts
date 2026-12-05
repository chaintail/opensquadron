/**
 * Two-endpoint verified lookup for Squads v4 `vault_transaction_execute` signatures (AG-11).
 *
 * When a tracked proposal's PDA is confirmed closed between two runner ticks (e.g. fast
 * `approve + execute + close`), this helper queries both independent RPC endpoints for confirmed
 * transactions touching `proposalPda(multisig, index)`, verifies slot agreement, `meta.err === null`,
 * byte-for-byte transaction agreement, and decodes the wire bytes with `@opensquadron/txcheck` to
 * confirm a Squads v4 `vault_transaction_execute` targeting `(multisig, proposalPda, transactionPda)`.
 *
 * Never returns a signature for `proposal_cancel`, `proposal_cancel_v2`, `proposal_reject`, or
 * `vault_transaction_accounts_close`; always fails closed to `null` on missing data or disagreement.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { SigSchema, U64Schema } from "@opensquadron/contracts";
import type { Address, RpcClient, Sig, U64 } from "@opensquadron/contracts";
import { decodeLookupTable } from "@opensquadron/solana";
import {
  SQUADS_PROGRAM_ID,
  parseTransaction,
  proposalPda,
  squadsInstructionName,
  transactionPda,
} from "@opensquadron/txcheck";
import type { ParsedTransaction } from "@opensquadron/txcheck";
import { encodeBase58 } from "../../core/base58.ts";

export const DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT = 20;
const MAX_EXECUTE_SIGNATURE_SCAN_LIMIT = 100;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;

export interface VerifiedExecuteSignatureLookupOptions {
  primaryRpcUrl: string;
  secondaryRpcUrl: string;
  /** Two-endpoint RPC client used for `readVerified` if an execute tx uses lookup tables. */
  rpc: Pick<RpcClient, "readVerified">;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  limit?: number;
}

const SignatureListItemSchema = z.object({
  signature: z.string(),
  err: z.unknown(),
  confirmationStatus: z.enum(["processed", "confirmed", "finalized"]).nullable().optional(),
});

const SignaturesForAddressResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  result: z.array(SignatureListItemSchema),
});

const GetTransactionResultSchema = z.object({
  slot: z.int().nonnegative(),
  meta: z.object({
    err: z.unknown(),
  }).nullable(),
  transaction: z.tuple([z.string().min(1), z.literal("base64")]),
}).nullable();

const GetTransactionResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  result: GetTransactionResultSchema,
});

function normalizeEndpoint(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function isConfirmedSuccessItem(item: z.infer<typeof SignatureListItemSchema>): boolean {
  if (item.err !== null) return false;
  if (item.confirmationStatus !== "confirmed" && item.confirmationStatus !== "finalized") return false;
  return SigSchema.safeParse(item.signature).success;
}

/**
 * Pure check on a canonically decoded Solana transaction (`parseTransaction`): returns `true` ONLY
 * when the transaction contains a Squads v4 `vault_transaction_execute` instruction whose accounts
 * match `(multisig, proposalPda(multisig, index), transactionPda(multisig, index))` with a signing
 * member account. Never matches cancel, reject, approve, or account-close instructions.
 */
export function verifyVaultExecuteTransaction(
  parsed: ParsedTransaction,
  multisig: Address,
  index: U64,
  lookupTables: Readonly<Record<Address, readonly Address[]>> = {},
): boolean {
  if (!U64Schema.safeParse(index).success) return false;
  const txIndex = BigInt(index);
  if (txIndex < 1n) return false;

  const message = parsed.message;
  const writableLoaded: Address[] = [];
  const readonlyLoaded: Address[] = [];
  for (const lookup of message.lookups) {
    const entries = Object.hasOwn(lookupTables, lookup.accountKey) ? lookupTables[lookup.accountKey] : undefined;
    if (!entries) return false;
    for (const i of lookup.writableIndexes) {
      const addr = entries[i];
      if (!addr) return false;
      writableLoaded.push(addr);
    }
    for (const i of lookup.readonlyIndexes) {
      const addr = entries[i];
      if (!addr) return false;
      readonlyLoaded.push(addr);
    }
  }
  const allKeys: readonly Address[] = [...message.staticKeys, ...writableLoaded, ...readonlyLoaded];
  const expectedProposal = proposalPda(multisig, txIndex);
  const expectedTransaction = transactionPda(multisig, txIndex);

  for (const ix of message.instructions) {
    const programId = message.staticKeys[ix.programIdIndex];
    if (programId !== SQUADS_PROGRAM_ID) continue;
    if (squadsInstructionName(ix.data) !== "vault_transaction_execute") continue;
    // `vault_transaction_execute` carries no instruction args beyond the 8-byte Anchor discriminator.
    if (ix.data.length !== 8) continue;
    if (ix.accountIndexes.length < 4) continue;
    const msKey = allKeys[ix.accountIndexes[0]!];
    const propKey = allKeys[ix.accountIndexes[1]!];
    const txKey = allKeys[ix.accountIndexes[2]!];
    const memberIdx = ix.accountIndexes[3]!;
    if (msKey !== multisig || propKey !== expectedProposal || txKey !== expectedTransaction) continue;
    if (memberIdx >= message.header.numRequiredSignatures) continue;
    return true;
  }
  return false;
}

async function resolveVerifiedLookupTables(
  rpc: Pick<RpcClient, "readVerified">,
  tableAddresses: readonly Address[],
): Promise<Record<Address, readonly Address[]> | null> {
  if (tableAddresses.length === 0) return {};
  const unique = [...new Set(tableAddresses)];
  if (unique.length > 100) return null;
  let verified: Awaited<ReturnType<RpcClient["readVerified"]>>;
  try {
    verified = await rpc.readVerified(unique);
  } catch {
    return null;
  }
  const { accounts, read } = verified;
  const [first, second] = read.endpoints;
  if (
    !read.match
    || read.endpoints.length !== 2
    || !first
    || !second
    || normalizeEndpoint(first) === normalizeEndpoint(second)
    || accounts.length !== unique.length
  ) {
    return null;
  }
  const out: Record<Address, readonly Address[]> = {};
  for (let i = 0; i < unique.length; i++) {
    const expectedAddr = unique[i]!;
    const info = accounts[i];
    if (!info || info.address !== expectedAddr) return null;
    const rawBytes = Buffer.from(info.dataB64, "base64");
    const dataHash = createHash("sha256").update(Buffer.from([1])).update(rawBytes).digest("hex");
    const receiptMatches = read.accounts.some(
      (a) => a.address === info.address && a.slot === info.slot && a.dataHash === dataHash,
    );
    if (!receiptMatches) return null;
    try {
      const { state } = decodeLookupTable(info);
      out[expectedAddr] = state.addresses.map((pk) => pk.toBase58());
    } catch {
      return null;
    }
  }
  return out;
}

async function rpcJsonCall(
  fetcher: typeof fetch,
  url: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
): Promise<unknown> {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (!response.ok) return null;
  return response.json();
}

async function fetchCandidateSignatures(
  fetcher: typeof fetch,
  url: string,
  proposalAddress: Address,
  limit: number,
  timeoutMs: number,
): Promise<Sig[]> {
  try {
    const raw = await rpcJsonCall(
      fetcher,
      url,
      "getSignaturesForAddress",
      [proposalAddress, { limit, commitment: "confirmed" }],
      timeoutMs,
    );
    const parsed = SignaturesForAddressResponseSchema.safeParse(raw);
    if (!parsed.success) return [];
    return parsed.data.result
      .filter(isConfirmedSuccessItem)
      .map((item) => item.signature);
  } catch {
    return [];
  }
}

async function fetchConfirmedTransaction(
  fetcher: typeof fetch,
  url: string,
  signature: Sig,
  timeoutMs: number,
): Promise<{ slot: number; bytes: Uint8Array } | null> {
  try {
    const raw = await rpcJsonCall(
      fetcher,
      url,
      "getTransaction",
      [signature, { encoding: "base64", maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
      timeoutMs,
    );
    const parsed = GetTransactionResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.result === null) return null;
    const tx = parsed.data.result;
    if (tx.meta === null || tx.meta.err !== null) return null;
    const bytes = Uint8Array.from(Buffer.from(tx.transaction[0], "base64"));
    if (bytes.length === 0) return null;
    return { slot: tx.slot, bytes };
  } catch {
    return null;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Builds the production `executeSignature(multisig, index)` callback for `AgentHost` (AG-11).
 * Always fails closed (`null`) unless two distinct RPC endpoints agree on a confirmed successful
 * Squads v4 `vault_transaction_execute` transaction for `(multisig, index)`.
 */
export function createVerifiedExecuteSignatureLookup(
  options: VerifiedExecuteSignatureLookupOptions,
): (multisig: Address, index: U64) => Promise<Sig | null> {
  const primaryUrl = normalizeEndpoint(options.primaryRpcUrl);
  const secondaryUrl = normalizeEndpoint(options.secondaryRpcUrl);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const limit = options.limit ?? DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXECUTE_SIGNATURE_SCAN_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_SCAN_LIMIT}`);
  }

  return async (multisig: Address, index: U64): Promise<Sig | null> => {
    if (!primaryUrl || !secondaryUrl || primaryUrl === secondaryUrl) return null;
    if (!U64Schema.safeParse(index).success) return null;
    const txIndex = BigInt(index);
    if (txIndex < 1n) return null;

    const proposalAddress = proposalPda(multisig, txIndex);
    const [primarySigs, secondarySigs] = await Promise.all([
      fetchCandidateSignatures(fetcher, primaryUrl, proposalAddress, limit, timeoutMs),
      fetchCandidateSignatures(fetcher, secondaryUrl, proposalAddress, limit, timeoutMs),
    ]);
    const candidates = [...new Set([...primarySigs, ...secondarySigs])].slice(0, limit * 2);
    if (candidates.length === 0) return null;

    for (const sig of candidates) {
      const [primaryTx, secondaryTx] = await Promise.all([
        fetchConfirmedTransaction(fetcher, primaryUrl, sig, timeoutMs),
        fetchConfirmedTransaction(fetcher, secondaryUrl, sig, timeoutMs),
      ]);
      if (!primaryTx || !secondaryTx) continue;
      if (primaryTx.slot !== secondaryTx.slot) continue;
      if (!bytesEqual(primaryTx.bytes, secondaryTx.bytes)) continue;

      let parsed: ParsedTransaction;
      try {
        parsed = parseTransaction(primaryTx.bytes);
      } catch {
        continue;
      }
      if (parsed.signatures.length === 0 || encodeBase58(parsed.signatures[0]!) !== sig) {
        continue;
      }

      const lookupTableKeys = parsed.message.lookups.map((l) => l.accountKey);
      const lookupTables = lookupTableKeys.length > 0
        ? await resolveVerifiedLookupTables(options.rpc, lookupTableKeys)
        : {};
      if (lookupTables === null) continue;

      if (verifyVaultExecuteTransaction(parsed, multisig, index, lookupTables)) {
        return sig;
      }
    }
    return null;
  };
}
