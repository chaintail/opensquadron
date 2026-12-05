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
import type { ExecuteSignatureLookupHint } from "@opensquadron/agent";
import { encodeBase58 } from "../../core/base58.ts";

/** Default signatures requested per `getSignaturesForAddress` page (AG-23; Solana RPC allows up to 1000). */
export const DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT = 100;
/** Default maximum pages scanned per PDA across each endpoint (10 * 100 = 1,000 signatures/PDA, AG-23). */
export const DEFAULT_EXECUTE_SIGNATURE_MAX_PAGES = 10;
/** Default hard ceiling on total `getTransaction` pair verifications per lookup (AG-23). */
export const DEFAULT_EXECUTE_SIGNATURE_MAX_TX_CHECKS = 1_000;
const MAX_EXECUTE_SIGNATURE_SCAN_LIMIT = 1_000;
const MAX_EXECUTE_SIGNATURE_MAX_PAGES = 25;
const MAX_EXECUTE_SIGNATURE_MAX_TX_CHECKS = 2_500;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;

export interface VerifiedExecuteSignatureLookupOptions {
  primaryRpcUrl: string;
  secondaryRpcUrl: string;
  /** Two-endpoint RPC client used for `readVerified` if an execute tx uses lookup tables. */
  rpc: Pick<RpcClient, "readVerified">;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Signatures per `getSignaturesForAddress` page (1..1000, default 100). */
  limit?: number;
  /** Maximum pages scanned per PDA on each endpoint (1..25, default 10). */
  maxPages?: number;
  /** Maximum total `getTransaction` verifications across the entire lookup (1..2500, default 1000). */
  maxTxChecks?: number;
}

const SignatureListItemSchema = z.object({
  signature: z.string(),
  slot: z.int().nonnegative().optional(),
  err: z.unknown(),
  confirmationStatus: z.enum(["processed", "confirmed", "finalized"]).nullable().optional(),
});

type SignatureListItem = z.infer<typeof SignatureListItemSchema>;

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

async function fetchSignaturePage(
  fetcher: typeof fetch,
  url: string,
  address: Address,
  limit: number,
  timeoutMs: number,
  before?: Sig,
  until?: Sig,
): Promise<SignatureListItem[] | null> {
  try {
    const config: Record<string, unknown> = {
      limit,
      commitment: "confirmed",
      ...(before !== undefined ? { before } : {}),
      ...(until !== undefined ? { until } : {}),
    };
    const raw = await rpcJsonCall(
      fetcher,
      url,
      "getSignaturesForAddress",
      [address, config],
      timeoutMs,
    );
    const parsed = SignaturesForAddressResponseSchema.safeParse(raw);
    if (!parsed.success) return null;
    return parsed.data.result;
  } catch {
    return null;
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
 * Builds the production `executeSignature(multisig, index, hint)` callback for `AgentHost` (AG-11, AG-23).
 *
 * Pages through confirmed history on BOTH independent endpoints using `before` cursors (up to
 * `maxPages` pages of `limit` signatures per PDA, stopping once history crosses `hint.minSlot` or
 * reaches `hint.untilSig`), checking `proposalPda` first and falling back to `transactionPda` so
 * cheap spam transactions referencing only one PDA cannot hide a real `vault_transaction_execute`.
 * Always fails closed (`null`) unless both distinct endpoints agree on slot, `meta.err === null`,
 * exact transaction bytes, and canonical `vault_transaction_execute` decode.
 */
export function createVerifiedExecuteSignatureLookup(
  options: VerifiedExecuteSignatureLookupOptions,
): (multisig: Address, index: U64, hint?: ExecuteSignatureLookupHint) => Promise<Sig | null> {
  const primaryUrl = normalizeEndpoint(options.primaryRpcUrl);
  const secondaryUrl = normalizeEndpoint(options.secondaryRpcUrl);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const limit = options.limit ?? DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXECUTE_SIGNATURE_SCAN_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_SCAN_LIMIT}`);
  }
  const maxPages = options.maxPages ?? DEFAULT_EXECUTE_SIGNATURE_MAX_PAGES;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_EXECUTE_SIGNATURE_MAX_PAGES) {
    throw new RangeError(`maxPages must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_MAX_PAGES}`);
  }
  const maxTxChecks = options.maxTxChecks ?? DEFAULT_EXECUTE_SIGNATURE_MAX_TX_CHECKS;
  if (!Number.isInteger(maxTxChecks) || maxTxChecks < 1 || maxTxChecks > MAX_EXECUTE_SIGNATURE_MAX_TX_CHECKS) {
    throw new RangeError(`maxTxChecks must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_MAX_TX_CHECKS}`);
  }

  return async (
    multisig: Address,
    index: U64,
    hint?: ExecuteSignatureLookupHint,
  ): Promise<Sig | null> => {
    if (!primaryUrl || !secondaryUrl || primaryUrl === secondaryUrl) return null;
    if (!U64Schema.safeParse(index).success) return null;
    const txIndex = BigInt(index);
    if (txIndex < 1n) return null;

    const minSlot = hint?.minSlot !== undefined && Number.isSafeInteger(hint.minSlot) && hint.minSlot >= 0
      ? hint.minSlot
      : undefined;
    const untilSig = hint?.untilSig && SigSchema.safeParse(hint.untilSig).success
      ? hint.untilSig
      : undefined;

    const checkedSigs = new Set<Sig>();
    let txChecks = 0;

    const verifyCandidate = async (sig: Sig): Promise<boolean> => {
      const [primaryTx, secondaryTx] = await Promise.all([
        fetchConfirmedTransaction(fetcher, primaryUrl, sig, timeoutMs),
        fetchConfirmedTransaction(fetcher, secondaryUrl, sig, timeoutMs),
      ]);
      if (!primaryTx || !secondaryTx) return false;
      if (primaryTx.slot !== secondaryTx.slot) return false;
      if (minSlot !== undefined && primaryTx.slot < minSlot) return false;
      if (!bytesEqual(primaryTx.bytes, secondaryTx.bytes)) return false;

      let parsed: ParsedTransaction;
      try {
        parsed = parseTransaction(primaryTx.bytes);
      } catch {
        return false;
      }
      if (parsed.signatures.length === 0 || encodeBase58(parsed.signatures[0]!) !== sig) {
        return false;
      }

      const lookupTableKeys = parsed.message.lookups.map((l) => l.accountKey);
      const lookupTables = lookupTableKeys.length > 0
        ? await resolveVerifiedLookupTables(options.rpc, lookupTableKeys)
        : {};
      if (lookupTables === null) return false;

      return verifyVaultExecuteTransaction(parsed, multisig, index, lookupTables);
    };

    const advanceCursor = (
      items: readonly SignatureListItem[] | null,
      prevBefore: Sig | undefined,
    ): { nextBefore: Sig | undefined; hasMore: boolean } => {
      if (items === null || items.length < limit) {
        return { nextBefore: undefined, hasMore: false };
      }
      for (const item of items) {
        if (untilSig !== undefined && item.signature === untilSig) {
          return { nextBefore: undefined, hasMore: false };
        }
        if (minSlot !== undefined && item.slot !== undefined && item.slot < minSlot) {
          return { nextBefore: undefined, hasMore: false };
        }
      }
      const lastSig = items.at(-1)?.signature;
      if (!lastSig || !SigSchema.safeParse(lastSig).success || lastSig === prevBefore) {
        return { nextBefore: undefined, hasMore: false };
      }
      return { nextBefore: lastSig, hasMore: true };
    };

    const eligibleSigsFrom = (items: readonly SignatureListItem[] | null): Sig[] => {
      if (!items) return [];
      const out: Sig[] = [];
      for (const item of items) {
        if (untilSig !== undefined && item.signature === untilSig) break;
        if (minSlot !== undefined && item.slot !== undefined && item.slot < minSlot) break;
        if (isConfirmedSuccessItem(item)) out.push(item.signature);
      }
      return out;
    };

    const scanAddress = async (targetAddress: Address): Promise<Sig | null> => {
      let primaryBefore: Sig | undefined;
      let secondaryBefore: Sig | undefined;
      let primaryHasMore = true;
      let secondaryHasMore = true;

      for (let page = 0; page < maxPages && (primaryHasMore || secondaryHasMore); page++) {
        if (txChecks >= maxTxChecks) return null;
        const [primaryItems, secondaryItems] = await Promise.all([
          primaryHasMore
            ? fetchSignaturePage(fetcher, primaryUrl, targetAddress, limit, timeoutMs, primaryBefore, untilSig)
            : Promise.resolve(null),
          secondaryHasMore
            ? fetchSignaturePage(fetcher, secondaryUrl, targetAddress, limit, timeoutMs, secondaryBefore, untilSig)
            : Promise.resolve(null),
        ]);

        const primarySigs = eligibleSigsFrom(primaryItems);
        const secondarySigs = eligibleSigsFrom(secondaryItems);
        const secondarySet = new Set(secondarySigs);
        // Check signatures reported by both endpoints first, then any remaining union candidates.
        const orderedCandidates = [
          ...primarySigs.filter((s) => secondarySet.has(s)),
          ...primarySigs.filter((s) => !secondarySet.has(s)),
          ...secondarySigs,
        ];

        for (const sig of orderedCandidates) {
          if (checkedSigs.has(sig)) continue;
          if (txChecks >= maxTxChecks) return null;
          checkedSigs.add(sig);
          txChecks++;
          if (await verifyCandidate(sig)) {
            return sig;
          }
        }

        if (primaryHasMore) {
          const next = advanceCursor(primaryItems, primaryBefore);
          primaryBefore = next.nextBefore;
          primaryHasMore = next.hasMore;
        }
        if (secondaryHasMore) {
          const next = advanceCursor(secondaryItems, secondaryBefore);
          secondaryBefore = next.nextBefore;
          secondaryHasMore = next.hasMore;
        }
      }
      return null;
    };

    const fromProposal = await scanAddress(proposalPda(multisig, txIndex));
    if (fromProposal !== null) return fromProposal;
    if (txChecks >= maxTxChecks) return null;
    return scanAddress(transactionPda(multisig, txIndex));
  };
}
