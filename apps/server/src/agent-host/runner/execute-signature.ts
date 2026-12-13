/**
 * Two-endpoint verified lookup for Squads v4 closed-proposal outcomes (`vault_transaction_execute`,
 * `proposal_reject`, `proposal_cancel` / `proposal_cancel_v2`, AG-11, AG-23, AG-24).
 *
 * When a tracked proposal's PDA is confirmed closed between two runner ticks (e.g. fast
 * `approve + execute + close`, `reject + close`, `cancel + close`, or `stale + close`), this helper:
 * 1. Scans `proposalPda(multisig, index)` history first, then `transactionPda(multisig, index)` with
 *    its own dedicated budget slice, resuming from persisted per-PDA `before` cursors so later runs
 *    never rescan earlier pages and ignore post-close spam.
 * 2. Skips failed (`err !== null`), unconfirmed, pre-creation (`slot < minSlot`), already-scanned
 *    (`untilSig`), and endpoint-slot-disagreeing signatures directly from `getSignaturesForAddress`
 *    with zero `getTransaction` calls.
 * 3. Fetches `getTransaction` from the primary endpoint first and runs a cheap static pre-filter on
 *    program (`SQUADS_PROGRAM_ID`), instruction discriminator, signer set, and static accounts;
 *    unrelated transactions are rejected in 1 primary call with 0 secondary calls and 0 ALT reads.
 * 4. Only matching candidates fetch the secondary transaction, verify slot and byte-for-byte
 *    equality and all signatures. Resolve v0 ALTs via `readVerified`. V1 accounts are inline.
 * 5. Strictly obeys the shared per-run RPC call budget, per-proposal signature scan bound, and
 *    run-deadline `AbortSignal`, returning `{ status: "unfinished", cursor }` when bounded early.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { SigSchema, U64Schema } from "@opensquadron/contracts";
import type { Address, RpcClient, Sig, U64 } from "@opensquadron/contracts";
import { decodeLookupTable } from "@opensquadron/solana";
import {
  SQUADS_PROGRAM_ID,
  proposalPda,
  squadsInstructionName,
  transactionPda,
} from "@opensquadron/txcheck";
import { hasValidOutcomeSignatures, outcomeBytes, readOutcomeTransaction } from "./outcome-wire.ts";
import type { OutcomeTransaction } from "./outcome-wire.ts";
import {
  DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  createLookupRunBudget,
} from "@opensquadron/agent";
import type {
  ExecuteLookupAddressCursor,
  ExecuteLookupCursor,
  ExecuteLookupRunBudget,
  ExecuteSignatureLookupHint,
  ExecuteSignatureLookupOutcome,
} from "@opensquadron/agent";
import { encodeBase58 } from "../../core/base58.ts";

/** Default signatures requested per `getSignaturesForAddress` page (AG-24: matches 25/PDA slice). */
export const DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT = 25;
/** Default maximum pages scanned per PDA on standalone calls without an explicit per-run budget (AG-24). */
export const DEFAULT_EXECUTE_SIGNATURE_MAX_PAGES = 4;
/** Default hard ceiling on `getTransaction` checks per PDA on standalone calls (AG-24). */
export const DEFAULT_EXECUTE_SIGNATURE_MAX_TX_CHECKS = 100;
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
  /** Signatures per `getSignaturesForAddress` page (1..1000, default 25). */
  limit?: number;
  /** Maximum pages scanned per PDA on each endpoint on standalone calls (1..25, default 4). */
  maxPages?: number;
  /** Maximum `getTransaction` checks per PDA on standalone calls (1..2500, default 100). */
  maxTxChecks?: number;
}

/**
 * Production closed-proposal lookup returned by `createVerifiedExecuteSignatureLookup`:
 * callable directly as `(multisig, index, hint?) => Promise<Sig | null>` for backwards compatibility,
 * and exposes `.inspect(multisig, index, hint?)` for budgeted incremental outcome classification (AG-24).
 */
export interface VerifiedExecuteSignatureLookup {
  (multisig: Address, index: U64, hint?: ExecuteSignatureLookupHint): Promise<Sig | null>;
  inspect(
    multisig: Address,
    index: U64,
    hint?: ExecuteSignatureLookupHint,
  ): Promise<ExecuteSignatureLookupOutcome>;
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
  id: z.literal(1),
  error: z.null().optional(),
  result: z.array(SignatureListItemSchema),
});

const GetTransactionResultSchema = z.object({
  slot: z.int().nonnegative(),
  version: z.union([z.literal("legacy"), z.literal(0), z.literal(1)]).optional(),
  meta: z.object({
    err: z.unknown(),
    status: z.unknown().optional(),
    loadedAddresses: z.object({ writable: z.array(z.string()), readonly: z.array(z.string()) }).optional(),
  }).nullable(),
  transaction: z.tuple([z.string().min(1), z.literal("base64")]),
}).nullable();

const GetTransactionResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  error: z.null().optional(),
  result: GetTransactionResultSchema,
});

type RpcFetchOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; aborted: boolean; reason: string };

function normalizeEndpoint(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function isConfirmedSuccessItem(item: SignatureListItem): boolean {
  if (item.err !== null) return false;
  if (item.confirmationStatus !== "confirmed" && item.confirmationStatus !== "finalized") return false;
  return SigSchema.safeParse(item.signature).success;
}

type V1Message = Extract<OutcomeTransaction["message"], { version: 1 }>;

function v1Writable(m: V1Message, i: number): boolean {
  const h = m.header;
  return i < h.numRequiredSignatures
    ? i < h.numRequiredSignatures - h.numReadonlySignedAccounts
    : i < m.staticKeys.length - h.numReadonlyUnsignedAccounts;
}

// ProposalVote has a mutable member and proposal, followed by System Program for cancel_v2.
// Its sole argument is a Borsh Option<String>. A discriminator alone cannot cast a vote.
function validV1Vote(m: V1Message, ix: V1Message["instructions"][number], name: string): boolean {
  const { accountIndexes: a, data } = ix;
  if (!v1Writable(m, a[1]!) || !v1Writable(m, a[2]!)) return false;
  if (name === "proposal_cancel_v2" && m.staticKeys[a[3]!] !== "11111111111111111111111111111111") return false;
  if (data[8] === 0) return data.length === 9;
  if (data[8] !== 1 || data.length < 13 || Buffer.from(data).readUInt32LE(9) !== data.length - 13) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(13)); }
  catch { return false; }
  return true;
}

function resolveAllMessageKeys(
  parsed: OutcomeTransaction,
  lookupTables: Readonly<Record<Address, readonly Address[]>>,
): readonly Address[] | null {
  const message = parsed.message;
  const writableLoaded: Address[] = [];
  const readonlyLoaded: Address[] = [];
  for (const lookup of message.lookups) {
    const entries = Object.hasOwn(lookupTables, lookup.accountKey) ? lookupTables[lookup.accountKey] : undefined;
    if (!entries) return null;
    for (const i of lookup.writableIndexes) {
      const addr = entries[i];
      if (!addr) return null;
      writableLoaded.push(addr);
    }
    for (const i of lookup.readonlyIndexes) {
      const addr = entries[i];
      if (!addr) return null;
      readonlyLoaded.push(addr);
    }
  }
  return [...message.staticKeys, ...writableLoaded, ...readonlyLoaded];
}

/**
 * Pure check on a canonically decoded Solana receipt: returns `true` ONLY
 * when the transaction contains a Squads v4 `vault_transaction_execute` instruction whose accounts
 * match `(multisig, proposalPda(multisig, index), transactionPda(multisig, index))` with a signing
 * member account. Never matches cancel, reject, approve, or account-close instructions.
 */
export function verifyVaultExecuteTransaction(
  parsed: OutcomeTransaction,
  multisig: Address,
  index: U64,
  lookupTables: Readonly<Record<Address, readonly Address[]>> = {},
  executeSigners?: ReadonlySet<Address>,
): boolean {
  if (!U64Schema.safeParse(index).success) return false;
  const txIndex = BigInt(index);
  if (txIndex < 1n) return false;

  const allKeys = resolveAllMessageKeys(parsed, lookupTables);
  if (!allKeys) return false;
  const message = parsed.message;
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
    if (executeSigners && !executeSigners.has(message.staticKeys[memberIdx]!)) continue;
    if (message.version === 1 && !v1Writable(message, ix.accountIndexes[1]!)) continue;
    return true;
  }
  return false;
}

/**
 * Pure check on a canonically decoded Solana transaction: returns `"cancelled"` when it contains a
 * Squads v4 `proposal_cancel` / `proposal_cancel_v2` instruction for `(multisig, proposalPda)` with
 * a signing member, `"rejected"` when it contains `proposal_reject`, or `null` otherwise (AG-11, AG-24).
 */
export function verifyProposalVoteTransaction(
  parsed: OutcomeTransaction,
  multisig: Address,
  index: U64,
  lookupTables: Readonly<Record<Address, readonly Address[]>> = {},
  voteSigners?: ReadonlySet<Address>,
): "cancelled" | "rejected" | null {
  if (!U64Schema.safeParse(index).success) return null;
  const txIndex = BigInt(index);
  if (txIndex < 1n) return null;

  const allKeys = resolveAllMessageKeys(parsed, lookupTables);
  if (!allKeys) return null;
  const message = parsed.message;
  const expectedProposal = proposalPda(multisig, txIndex);

  let vote: "cancelled" | "rejected" | null = null;
  for (const ix of message.instructions) {
    const programId = message.staticKeys[ix.programIdIndex];
    if (programId !== SQUADS_PROGRAM_ID) continue;
    const name = squadsInstructionName(ix.data);
    if (name !== "proposal_reject" && name !== "proposal_cancel" && name !== "proposal_cancel_v2") continue;
    if (ix.accountIndexes.length < 3) continue;
    const msKey = allKeys[ix.accountIndexes[0]!];
    const memberIdx = ix.accountIndexes[1]!;
    const propKey = allKeys[ix.accountIndexes[2]!];
    if (msKey !== multisig || propKey !== expectedProposal) continue;
    if (memberIdx >= message.header.numRequiredSignatures) continue;
    if (voteSigners && !voteSigners.has(message.staticKeys[memberIdx]!)) continue;
    if (message.version === 1 && !validV1Vote(message, ix, name)) continue;
    if (name === "proposal_cancel" || name === "proposal_cancel_v2") return "cancelled";
    vote = "rejected";
  }
  return vote;
}

/**
 * Fast static pre-filter applied to the primary transaction BEFORE fetching the secondary endpoint
 * or resolving ALTs (AG-24 point 5). Rejects any transaction whose program list, Squads instruction
 * discriminator, static signer set, or static account keys cannot match an execute/cancel/reject for
 * `(multisig, index)`.
 */
export function preFilterSquadsCandidate(
  parsed: OutcomeTransaction,
  multisig: Address,
  index: U64,
  options: {
    executeSigners?: ReadonlySet<Address>;
    voteSigners?: ReadonlySet<Address>;
  } = {},
): "executed" | "cancelled" | "rejected" | null {
  if (!U64Schema.safeParse(index).success) return null;
  const txIndex = BigInt(index);
  if (txIndex < 1n) return null;

  const { message } = parsed;
  const staticKeys = message.staticKeys;
  // Solana runtime requires every invoked top-level program id to live in staticKeys.
  if (!staticKeys.includes(SQUADS_PROGRAM_ID)) return null;

  const expectedProposal = proposalPda(multisig, txIndex);
  const expectedTransaction = transactionPda(multisig, txIndex);
  const signerCount = message.header.numRequiredSignatures;

  let voteMatch: "cancelled" | "rejected" | null = null;
  for (const ix of message.instructions) {
    if (staticKeys[ix.programIdIndex] !== SQUADS_PROGRAM_ID) continue;
    const name = squadsInstructionName(ix.data);
    if (name === "vault_transaction_execute") {
      if (ix.data.length !== 8 || ix.accountIndexes.length < 4) continue;
      const memberIdx = ix.accountIndexes[3]!;
      // Solana runtime requires every transaction signer to live in staticKeys[0..numRequiredSignatures-1].
      if (memberIdx >= signerCount || memberIdx >= staticKeys.length) continue;
      if (options.executeSigners && !options.executeSigners.has(staticKeys[memberIdx]!)) continue;
      const msIdx = ix.accountIndexes[0]!;
      const propIdx = ix.accountIndexes[1]!;
      const txIdx = ix.accountIndexes[2]!;
      if (msIdx < staticKeys.length && staticKeys[msIdx] !== multisig) continue;
      if (propIdx < staticKeys.length && staticKeys[propIdx] !== expectedProposal) continue;
      if (txIdx < staticKeys.length && staticKeys[txIdx] !== expectedTransaction) continue;
      if (message.version === 1 && !v1Writable(message, propIdx)) continue;
      return "executed";
    }
    if (name === "proposal_reject" || name === "proposal_cancel" || name === "proposal_cancel_v2") {
      if (ix.accountIndexes.length < 3) continue;
      const memberIdx = ix.accountIndexes[1]!;
      if (memberIdx >= signerCount || memberIdx >= staticKeys.length) continue;
      if (options.voteSigners && !options.voteSigners.has(staticKeys[memberIdx]!)) continue;
      const msIdx = ix.accountIndexes[0]!;
      const propIdx = ix.accountIndexes[2]!;
      if (msIdx < staticKeys.length && staticKeys[msIdx] !== multisig) continue;
      if (propIdx < staticKeys.length && staticKeys[propIdx] !== expectedProposal) continue;
      if (message.version === 1 && !validV1Vote(message, ix, name)) continue;
      if (name === "proposal_cancel" || name === "proposal_cancel_v2") {
        voteMatch = "cancelled";
      } else if (voteMatch === null) {
        voteMatch = "rejected";
      }
    }
  }
  return voteMatch;
}

async function resolveVerifiedLookupTables(
  rpc: Pick<RpcClient, "readVerified">,
  tableAddresses: readonly Address[],
  signal?: AbortSignal,
): Promise<Record<Address, readonly Address[]> | null> {
  if (tableAddresses.length === 0) return {};
  if (signal?.aborted) return null;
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
  signal?: AbortSignal,
): Promise<RpcFetchOutcome<unknown>> {
  if (signal?.aborted) {
    return { ok: false, aborted: true, reason: "run deadline aborted" };
  }
  const combinedSignal = signal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
    : AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: combinedSignal,
      redirect: "error",
    });
    if (!response.ok) {
      return { ok: false, aborted: Boolean(signal?.aborted), reason: `RPC HTTP ${response.status}` };
    }
    return { ok: true, value: await response.json() };
  } catch (error) {
    const msg = error instanceof Error && error.message ? error.message : "RPC fetch failed";
    return { ok: false, aborted: Boolean(signal?.aborted), reason: msg };
  }
}

async function fetchSignaturePage(
  fetcher: typeof fetch,
  url: string,
  address: Address,
  limit: number,
  timeoutMs: number,
  before?: Sig,
  until?: Sig,
  signal?: AbortSignal,
): Promise<RpcFetchOutcome<SignatureListItem[]>> {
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
    signal,
  );
  if (!raw.ok) return raw;
  const parsed = SignaturesForAddressResponseSchema.safeParse(raw.value);
  if (!parsed.success) {
    return { ok: false, aborted: false, reason: "malformed getSignaturesForAddress response" };
  }
  return { ok: true, value: parsed.data.result };
}

type FetchedTransaction =
  | { kind: "tx"; slot: number; bytes: Uint8Array; version: "legacy" | 0 | 1 | undefined }
  | { kind: "failed" }
  | { kind: "missing"; reason: string };

async function fetchConfirmedTransaction(
  fetcher: typeof fetch,
  url: string,
  signature: Sig,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RpcFetchOutcome<FetchedTransaction>> {
  const raw = await rpcJsonCall(
    fetcher,
    url,
    "getTransaction",
    [signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }],
    timeoutMs,
    signal,
  );
  if (!raw.ok) return raw;
  const parsed = GetTransactionResponseSchema.safeParse(raw.value);
  if (!parsed.success) {
    return { ok: false, aborted: false, reason: "malformed getTransaction response" };
  }
  if (parsed.data.result === null) return { ok: true, value: { kind: "missing", reason: "null result" } };
  const tx = parsed.data.result;
  if (tx.meta === null) return { ok: true, value: { kind: "missing", reason: "null transaction meta" } };
  if (tx.meta.err !== null) return { ok: true, value: { kind: "failed" } };
  // https://solana.com/developers/docs/rpc/http/gettransaction
  if (tx.meta.status !== undefined && !z.strictObject({ Ok: z.null() }).safeParse(tx.meta.status).success) {
    return { ok: false, aborted: false, reason: "inconsistent transaction status" };
  }
  let bytes: Uint8Array;
  try { bytes = outcomeBytes(tx.transaction[0]); }
  catch { return { ok: false, aborted: false, reason: "invalid base64 transaction envelope" }; }
  const loaded = tx.meta.loadedAddresses;
  if (bytes[0] === 0x81 && loaded && (loaded.writable.length || loaded.readonly.length)) {
    return { ok: false, aborted: false, reason: "unexpected v1 address lookup" };
  }
  return { ok: true, value: { kind: "tx", slot: tx.slot, bytes, version: tx.version } };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cloneAddrCursor(cursor?: ExecuteLookupAddressCursor): ExecuteLookupAddressCursor {
  if (!cursor) return { primaryDone: false, secondaryDone: false };
  return {
    ...(cursor.primaryBefore !== undefined ? { primaryBefore: cursor.primaryBefore } : {}),
    ...(cursor.secondaryBefore !== undefined ? { secondaryBefore: cursor.secondaryBefore } : {}),
    primaryDone: cursor.primaryDone,
    secondaryDone: cursor.secondaryDone,
  };
}

/**
 * Builds the production closed-proposal history lookup for `AgentHost` (AG-11, AG-23, AG-24).
 *
 * - Callable directly as `(multisig, index, hint?) => Promise<Sig | null>` (returns verified execute
 *   signature or `null`).
 * - Exposes `.inspect(multisig, index, hint?) => Promise<ExecuteSignatureLookupOutcome>` returning
 *   `executed` (with sig), `rejected`, `cancelled`, `not-found`, or `unfinished` (with persisted
 *   per-PDA cursors to continue on the next run without rescanning).
 */
export function createVerifiedExecuteSignatureLookup(
  options: VerifiedExecuteSignatureLookupOptions,
): VerifiedExecuteSignatureLookup {
  const primaryUrl = normalizeEndpoint(options.primaryRpcUrl);
  const secondaryUrl = normalizeEndpoint(options.secondaryRpcUrl);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const configuredLimit = options.limit ?? DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT;
  if (!Number.isInteger(configuredLimit) || configuredLimit < 1 || configuredLimit > MAX_EXECUTE_SIGNATURE_SCAN_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_SCAN_LIMIT}`);
  }
  const configuredMaxPages = options.maxPages ?? DEFAULT_EXECUTE_SIGNATURE_MAX_PAGES;
  if (!Number.isInteger(configuredMaxPages) || configuredMaxPages < 1 || configuredMaxPages > MAX_EXECUTE_SIGNATURE_MAX_PAGES) {
    throw new RangeError(`maxPages must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_MAX_PAGES}`);
  }
  const configuredMaxTxChecks = options.maxTxChecks ?? DEFAULT_EXECUTE_SIGNATURE_MAX_TX_CHECKS;
  if (!Number.isInteger(configuredMaxTxChecks) || configuredMaxTxChecks < 1 || configuredMaxTxChecks > MAX_EXECUTE_SIGNATURE_MAX_TX_CHECKS) {
    throw new RangeError(`maxTxChecks must be an integer between 1 and ${MAX_EXECUTE_SIGNATURE_MAX_TX_CHECKS}`);
  }

  const inspect = async (
    multisig: Address,
    index: U64,
    hint?: ExecuteSignatureLookupHint,
  ): Promise<ExecuteSignatureLookupOutcome> => {
    const emptyCursor = (): ExecuteLookupCursor => ({
      index,
      proposal: cloneAddrCursor(hint?.cursor?.proposal),
      transaction: cloneAddrCursor(hint?.cursor?.transaction),
      ...(hint?.cursor?.sawReject ? { sawReject: true } : {}),
      ...(hint?.cursor?.sawCancel ? { sawCancel: true } : {}),
      ...(hint?.cursor?.scannedSignatures !== undefined ? { scannedSignatures: hint.cursor.scannedSignatures } : {}),
    });

    if (!primaryUrl || !secondaryUrl || primaryUrl === secondaryUrl) {
      return {
        status: "unfinished",
        cursor: emptyCursor(),
        reason: "two distinct RPC endpoints are required",
        transientError: true,
      };
    }
    if (!U64Schema.safeParse(index).success) {
      return { status: "not-found", callsUsed: 0, signaturesScanned: 0 };
    }
    const txIndex = BigInt(index);
    if (txIndex < 1n) {
      return { status: "not-found", callsUsed: 0, signaturesScanned: 0 };
    }

    const minSlot = hint?.minSlot !== undefined && Number.isSafeInteger(hint.minSlot) && hint.minSlot >= 0
      ? hint.minSlot
      : undefined;
    const untilSig = hint?.untilSig && SigSchema.safeParse(hint.untilSig).success
      ? hint.untilSig
      : undefined;
    const signal = hint?.signal;
    // An omitted roster can be appropriate for stale history. An explicit empty roster
    // proves no member in that snapshot has the corresponding permission.
    const executeSignerSet = hint?.executeSigners !== undefined
      ? new Set(hint.executeSigners)
      : undefined;
    const voteSignerSet = hint?.voteSigners !== undefined
      ? new Set(hint.voteSigners)
      : undefined;

    const isBudgetedRun = hint?.budget !== undefined || hint?.maxSignatures !== undefined;
    const standaloneMaxCalls = configuredMaxPages * 4 + configuredMaxTxChecks * 4 + 32;
    const budget: ExecuteLookupRunBudget = hint?.budget ?? createLookupRunBudget(standaloneMaxCalls);
    const maxSigsForRun = hint?.maxSignatures !== undefined
      ? Math.max(2, hint.maxSignatures)
      : isBudgetedRun
        ? DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL
        : configuredMaxPages * configuredLimit * 2;
    const startBudgetUsed = budget.usedCalls;

    const proposalCursor = cloneAddrCursor(hint?.cursor?.proposal);
    const transactionCursor = cloneAddrCursor(hint?.cursor?.transaction);
    let sawReject = hint?.cursor?.sawReject === true;
    let sawCancel = hint?.cursor?.sawCancel === true;
    let cumulativeScanned = hint?.cursor?.scannedSignatures ?? 0;
    let runSigsScanned = 0;

    const buildCursor = (): ExecuteLookupCursor => ({
      index,
      proposal: proposalCursor,
      transaction: transactionCursor,
      ...(sawReject ? { sawReject: true } : {}),
      ...(sawCancel ? { sawCancel: true } : {}),
      scannedSignatures: cumulativeScanned,
    });

    const checkedSigs = new Set<Sig>();

    type CandidateVerdict =
      | { state: "executed" }
      | { state: "cancelled" }
      | { state: "rejected" }
      | { state: "other" }
      | { state: "budget-exhausted" }
      | { state: "error"; aborted: boolean; reason: string };

    const verifyCandidate = async (
      sig: Sig,
      listedSlot: number | undefined,
      pdaCallLimit: { used: number; max: number },
    ): Promise<CandidateVerdict> => {
      if (signal?.aborted) {
        return { state: "error", aborted: true, reason: "run deadline aborted" };
      }
      if (pdaCallLimit.used + 1 > pdaCallLimit.max || !budget.tryConsume(1)) {
        return { state: "budget-exhausted" };
      }
      pdaCallLimit.used += 1;

      // Phase 1 (AG-24 point 5): fetch primary only and statically pre-filter program, discriminator,
      // signer set, and static accounts before touching secondary or ALTs.
      const primaryRes = await fetchConfirmedTransaction(fetcher, primaryUrl, sig, timeoutMs, signal);
      if (!primaryRes.ok) {
        return { state: "error", aborted: primaryRes.aborted, reason: primaryRes.reason };
      }
      if (primaryRes.value.kind === "failed") return { state: "other" };
      if (primaryRes.value.kind === "missing") {
        // AG-27: primary returned null/incomplete — cross-check secondary before skipping.
        // If secondary has a transaction (or errors), this is a one-endpoint transient miss (stay undecided);
        // only when BOTH endpoints agree the transaction body is unavailable do we advance past it
        // (and if the overall scan finds no verified outcome, runner.ts still keeps it undecided).
        if (pdaCallLimit.used + 1 > pdaCallLimit.max || !budget.tryConsume(1)) {
          return { state: "budget-exhausted" };
        }
        pdaCallLimit.used += 1;
        const secondaryCheck = await fetchConfirmedTransaction(fetcher, secondaryUrl, sig, timeoutMs, signal);
        if (!secondaryCheck.ok) {
          return { state: "error", aborted: secondaryCheck.aborted, reason: secondaryCheck.reason };
        }
        if (secondaryCheck.value.kind === "tx") {
          return {
            state: "error",
            aborted: false,
            reason: `primary getTransaction returned ${primaryRes.value.reason} while secondary returned a transaction`,
          };
        }
        return { state: "other" };
      }
      const primaryTx = primaryRes.value;
      if (listedSlot !== undefined && primaryTx.slot !== listedSlot) {
        return { state: "error", aborted: false, reason: "transaction slot differs from signature history" };
      }
      if (minSlot !== undefined && primaryTx.slot < minSlot) return { state: "other" };

      let parsed: OutcomeTransaction;
      try {
        parsed = readOutcomeTransaction(primaryTx.bytes);
      } catch {
        return { state: "error", aborted: false, reason: "primary transaction bytes could not be parsed" };
      }
      if (primaryTx.version !== undefined && parsed.message.version !== primaryTx.version) {
        return { state: "error", aborted: false, reason: "primary transaction version mismatch" };
      }
      if (parsed.signatures.length === 0 || encodeBase58(parsed.signatures[0]!) !== sig) {
        return { state: "error", aborted: false, reason: "primary transaction signature mismatch" };
      }

      const staticMatch = preFilterSquadsCandidate(parsed, multisig, index, {
        ...(executeSignerSet ? { executeSigners: executeSignerSet } : {}),
        ...(voteSignerSet ? { voteSigners: voteSignerSet } : {}),
      });
      if (staticMatch === null) {
        // Unrelated transaction rejected in 1 primary call, 0 secondary calls, 0 ALT reads.
        return { state: "other" };
      }

      // Phase 2: fetch secondary endpoint and verify exact slot + byte-for-byte match + canonical decode.
      if (pdaCallLimit.used + 1 > pdaCallLimit.max || !budget.tryConsume(1)) {
        return { state: "budget-exhausted" };
      }
      pdaCallLimit.used += 1;
      const secondaryRes = await fetchConfirmedTransaction(fetcher, secondaryUrl, sig, timeoutMs, signal);
      if (!secondaryRes.ok) {
        return { state: "error", aborted: secondaryRes.aborted, reason: secondaryRes.reason };
      }
      if (secondaryRes.value.kind === "missing") {
        // AG-27: transient null/incomplete response from secondary on a matching candidate must stay undecided.
        return {
          state: "error",
          aborted: false,
          reason: `secondary getTransaction returned ${secondaryRes.value.reason} for candidate transaction`,
        };
      }
      if (secondaryRes.value.kind === "failed") {
        return {
          state: "error",
          aborted: false,
          reason: "secondary endpoint reported transaction error while primary reported success",
        };
      }
      const secondaryTx = secondaryRes.value;
      if (primaryTx.slot !== secondaryTx.slot) {
        return { state: "error", aborted: false, reason: "RPC endpoints disagreed on candidate transaction slot" };
      }
      if (!bytesEqual(primaryTx.bytes, secondaryTx.bytes)) {
        return { state: "error", aborted: false, reason: "RPC endpoints disagreed on candidate transaction bytes" };
      }

      if (secondaryTx.version !== undefined && parsed.message.version !== secondaryTx.version) {
        return { state: "error", aborted: false, reason: "secondary transaction version mismatch" };
      }
      if (!hasValidOutcomeSignatures(parsed)) {
        return { state: "error", aborted: false, reason: "candidate transaction signatures did not verify" };
      }
      if (parsed.message.version === 1 && (!parsed.message.computeUnitLimit || !parsed.message.loadedAccountsDataSizeLimit)) {
        return { state: "error", aborted: false, reason: "successful v1 outcome is missing resource limits" };
      }
      const lookupTableKeys = parsed.message.lookups.map((l) => l.accountKey);
      let lookupTables: Record<Address, readonly Address[]> = {};
      if (lookupTableKeys.length > 0) {
        if (pdaCallLimit.used + 2 > pdaCallLimit.max || !budget.tryConsume(2)) {
          return { state: "budget-exhausted" };
        }
        pdaCallLimit.used += 2;
        const resolved = await resolveVerifiedLookupTables(options.rpc, lookupTableKeys, signal);
        if (resolved === null) {
          // AG-27: failed ALT verification is transient/indeterminate — never skip past this candidate.
          return {
            state: "error",
            aborted: Boolean(signal?.aborted),
            reason: "verified address lookup table read failed",
          };
        }
        lookupTables = resolved;
      }

      if (verifyVaultExecuteTransaction(parsed, multisig, index, lookupTables, executeSignerSet)) {
        return { state: "executed" };
      }
      const voteKind = verifyProposalVoteTransaction(parsed, multisig, index, lookupTables, voteSignerSet);
      if (voteKind === "cancelled") return { state: "cancelled" };
      if (voteKind === "rejected") return { state: "rejected" };
      return { state: "other" };
    };

    const scanAddress = async (
      targetAddress: Address,
      addrCursor: ExecuteLookupAddressCursor,
      pdaSigCap: number,
      pdaCallCap: number,
      pdaTxCheckCap: number,
      maxPagesForPda: number,
    ): Promise<{ foundExecute?: Sig; stopReason?: string; transientError?: boolean }> => {
      if (addrCursor.primaryDone && addrCursor.secondaryDone) return {};
      const pdaCallLimit = { used: 0, max: pdaCallCap };
      let pdaSigsScanned = 0;
      let pdaTxChecks = 0;

      for (let page = 0; page < maxPagesForPda && (!addrCursor.primaryDone || !addrCursor.secondaryDone); page++) {
        if (signal?.aborted) {
          return { stopReason: "run deadline aborted", transientError: true };
        }
        const sigsLeft = pdaSigCap - pdaSigsScanned;
        if (sigsLeft <= 0) {
          return { stopReason: `per-proposal signature scan bound (${maxSigsForRun}) reached` };
        }
        if (pdaTxChecks >= pdaTxCheckCap) {
          return { stopReason: `per-PDA transaction check cap (${pdaTxCheckCap}) reached` };
        }
        const neededPageCalls = (addrCursor.primaryDone ? 0 : 1) + (addrCursor.secondaryDone ? 0 : 1);
        if (pdaCallLimit.used + neededPageCalls > pdaCallLimit.max || !budget.tryConsume(neededPageCalls)) {
          return { stopReason: `run lookup RPC budget (${budget.maxCalls} calls) spent` };
        }
        pdaCallLimit.used += neededPageCalls;

        const pageLimit = Math.min(configuredLimit, sigsLeft);
        const [primaryRes, secondaryRes] = await Promise.all([
          addrCursor.primaryDone
            ? Promise.resolve<RpcFetchOutcome<SignatureListItem[]> | null>(null)
            : fetchSignaturePage(
                fetcher,
                primaryUrl,
                targetAddress,
                pageLimit,
                timeoutMs,
                addrCursor.primaryBefore,
                untilSig,
                signal,
              ),
          addrCursor.secondaryDone
            ? Promise.resolve<RpcFetchOutcome<SignatureListItem[]> | null>(null)
            : fetchSignaturePage(
                fetcher,
                secondaryUrl,
                targetAddress,
                pageLimit,
                timeoutMs,
                addrCursor.secondaryBefore,
                untilSig,
                signal,
              ),
        ]);

        if ((primaryRes && !primaryRes.ok) || (secondaryRes && !secondaryRes.ok)) {
          const reason = (primaryRes && !primaryRes.ok ? primaryRes.reason : undefined)
            ?? (secondaryRes && !secondaryRes.ok ? secondaryRes.reason : "RPC signature page error");
          return { stopReason: reason, transientError: true };
        }

        const primaryItems = primaryRes && primaryRes.ok ? primaryRes.value : null;
        const secondaryItems = secondaryRes && secondaryRes.ok ? secondaryRes.value : null;

        // Pre-filter from signature list alone (AG-24 point 5): index status and slot per endpoint.
        const primaryMeta = new Map<Sig, SignatureListItem>();
        const secondaryMeta = new Map<Sig, SignatureListItem>();
        if (primaryItems) {
          for (const item of primaryItems) {
            if (SigSchema.safeParse(item.signature).success) primaryMeta.set(item.signature, item);
          }
        }
        if (secondaryItems) {
          for (const item of secondaryItems) {
            if (SigSchema.safeParse(item.signature).success) secondaryMeta.set(item.signature, item);
          }
        }

        const isPreFilteredSkip = (item: SignatureListItem): boolean => {
          if (!isConfirmedSuccessItem(item)) return true;
          const p = primaryMeta.get(item.signature);
          const s = secondaryMeta.get(item.signature);
          if (p && p.err !== null) return true;
          if (s && s.err !== null) return true;
          if (p && s && p.slot !== undefined && s.slot !== undefined && p.slot !== s.slot) return true;
          return false;
        };

        // Collect candidates in newest-to-oldest order so stopping early always leaves a contiguous checked prefix.
        const orderedCandidates: Sig[] = [];
        const queuedInPage = new Set<Sig>();
        const maxLen = Math.max(primaryItems?.length ?? 0, secondaryItems?.length ?? 0);
        let pBoundary = false;
        let sBoundary = false;
        const considerItem = (item: SignatureListItem | undefined, isPrimary: boolean): void => {
          if (!item) return;
          if (isPrimary && pBoundary) return;
          if (!isPrimary && sBoundary) return;
          if (
            (untilSig !== undefined && item.signature === untilSig)
            || (minSlot !== undefined && item.slot !== undefined && item.slot < minSlot)
          ) {
            if (isPrimary) pBoundary = true;
            else sBoundary = true;
            return;
          }
          if (isPreFilteredSkip(item)) return;
          if (!queuedInPage.has(item.signature)) {
            queuedInPage.add(item.signature);
            orderedCandidates.push(item.signature);
          }
        };
        for (let i = 0; i < maxLen; i++) {
          considerItem(primaryItems?.[i], true);
          considerItem(secondaryItems?.[i], false);
        }

        let stopReason: string | undefined;
        let transientError = false;
        for (const sig of orderedCandidates) {
          if (checkedSigs.has(sig)) continue;
          if (pdaSigsScanned >= pdaSigCap) {
            stopReason = `per-proposal signature scan bound (${maxSigsForRun}) reached`;
            break;
          }
          if (pdaTxChecks >= pdaTxCheckCap) {
            stopReason = `per-PDA transaction check cap (${pdaTxCheckCap}) reached`;
            break;
          }
          const listedSlot = primaryMeta.get(sig)?.slot ?? secondaryMeta.get(sig)?.slot;
          const verdict = await verifyCandidate(sig, listedSlot, pdaCallLimit);
          if (verdict.state === "budget-exhausted") {
            stopReason = `run lookup RPC budget (${budget.maxCalls} calls) spent`;
            break;
          }
          if (verdict.state === "error") {
            stopReason = verdict.reason;
            transientError = true;
            break;
          }
          checkedSigs.add(sig);
          pdaTxChecks++;
          pdaSigsScanned++;
          runSigsScanned++;
          cumulativeScanned++;
          if (verdict.state === "executed") {
            return { foundExecute: sig };
          }
          if (verdict.state === "cancelled") sawCancel = true;
          else if (verdict.state === "rejected") sawReject = true;
        }

        // Advance each endpoint's `before` cursor strictly to the end of its contiguous checked/skipped prefix.
        const countedSkipped = new Set<Sig>();
        const advanceEndpoint = (
          items: readonly SignatureListItem[] | null,
          prevBefore: Sig | undefined,
          alreadyDone: boolean,
        ): { before: Sig | undefined; done: boolean } => {
          if (alreadyDone || items === null) return { before: prevBefore, done: alreadyDone };
          let lastSafeSig: Sig | undefined;
          for (const item of items) {
            if (untilSig !== undefined && item.signature === untilSig) {
              return { before: lastSafeSig ?? prevBefore, done: true };
            }
            if (minSlot !== undefined && item.slot !== undefined && item.slot < minSlot) {
              return { before: lastSafeSig ?? prevBefore, done: true };
            }
            const skipped = isPreFilteredSkip(item);
            if (!skipped && !checkedSigs.has(item.signature)) {
              // Stopped before verifying this eligible candidate: resume from the previous signature next run.
              return { before: lastSafeSig ?? prevBefore, done: false };
            }
            if (skipped && !countedSkipped.has(item.signature)) {
              countedSkipped.add(item.signature);
              pdaSigsScanned++;
              runSigsScanned++;
              cumulativeScanned++;
            }
            if (SigSchema.safeParse(item.signature).success) {
              lastSafeSig = item.signature;
            }
          }
          const reachedEnd = items.length < pageLimit || lastSafeSig === undefined || lastSafeSig === prevBefore;
          return { before: lastSafeSig ?? prevBefore, done: reachedEnd };
        };

        const nextPrimary = advanceEndpoint(primaryItems, addrCursor.primaryBefore, addrCursor.primaryDone);
        if (nextPrimary.before !== undefined) addrCursor.primaryBefore = nextPrimary.before;
        addrCursor.primaryDone = nextPrimary.done;

        const nextSecondary = advanceEndpoint(secondaryItems, addrCursor.secondaryBefore, addrCursor.secondaryDone);
        if (nextSecondary.before !== undefined) addrCursor.secondaryBefore = nextSecondary.before;
        addrCursor.secondaryDone = nextSecondary.done;

        if (stopReason !== undefined) {
          return { stopReason, ...(transientError ? { transientError: true } : {}) };
        }
      }

      if (!addrCursor.primaryDone || !addrCursor.secondaryDone) {
        return { stopReason: `per-PDA page limit (${maxPagesForPda}) reached` };
      }
      return {};
    };

    // 1. Always scan `proposalPda` FIRST (AG-24 point 5), keeping a reserved slice for `transactionPda`
    //    so spamming `proposalPda` alone never starves `transactionPda`.
    const txNeedsScan = !(transactionCursor.primaryDone && transactionCursor.secondaryDone);
    const proposalSigCap = isBudgetedRun
      ? (txNeedsScan ? Math.ceil(maxSigsForRun / 2) : maxSigsForRun)
      : configuredMaxPages * configuredLimit;
    const proposalCallCap = isBudgetedRun
      ? (txNeedsScan ? Math.ceil(budget.remaining() / 2) : budget.remaining())
      : Math.ceil(standaloneMaxCalls / 2);
    const proposalMaxPages = isBudgetedRun
      ? Math.max(1, Math.ceil(proposalSigCap / configuredLimit))
      : configuredMaxPages;
    const proposalTxCheckCap = isBudgetedRun ? proposalSigCap : configuredMaxTxChecks;

    const propRes = await scanAddress(
      proposalPda(multisig, txIndex),
      proposalCursor,
      proposalSigCap,
      proposalCallCap,
      proposalTxCheckCap,
      proposalMaxPages,
    );
    if (propRes.foundExecute !== undefined) {
      return {
        status: "executed",
        executeSig: propRes.foundExecute,
        callsUsed: budget.usedCalls - startBudgetUsed,
        signaturesScanned: runSigsScanned,
      };
    }

    // 2. Scan `transactionPda` with its own dedicated slice (including any unused per-proposal sig budget).
    const txSigCap = isBudgetedRun
      ? Math.max(0, maxSigsForRun - runSigsScanned)
      : configuredMaxPages * configuredLimit;
    const txCallCap = isBudgetedRun ? budget.remaining() : Math.ceil(standaloneMaxCalls / 2);
    const txMaxPages = isBudgetedRun
      ? Math.max(1, Math.ceil(Math.max(1, txSigCap) / configuredLimit))
      : configuredMaxPages;
    const txCheckCap = isBudgetedRun ? txSigCap : configuredMaxTxChecks;

    const txRes = txSigCap > 0 || !txNeedsScan
      ? await scanAddress(
          transactionPda(multisig, txIndex),
          transactionCursor,
          txSigCap,
          txCallCap,
          txCheckCap,
          txMaxPages,
        )
      : { stopReason: `per-proposal signature scan bound (${maxSigsForRun}) reached` };

    if (txRes.foundExecute !== undefined) {
      return {
        status: "executed",
        executeSig: txRes.foundExecute,
        callsUsed: budget.usedCalls - startBudgetUsed,
        signaturesScanned: runSigsScanned,
      };
    }

    const callsUsed = budget.usedCalls - startBudgetUsed;
    const allDone = proposalCursor.primaryDone
      && proposalCursor.secondaryDone
      && transactionCursor.primaryDone
      && transactionCursor.secondaryDone;

    if (!allDone) {
      const transientError = propRes.transientError === true || txRes.transientError === true;
      return {
        status: "unfinished",
        cursor: buildCursor(),
        reason: propRes.stopReason ?? txRes.stopReason ?? "lookup budget spent",
        ...(transientError ? { transientError: true } : {}),
        callsUsed,
        signaturesScanned: runSigsScanned,
      };
    }

    if (sawCancel) {
      return { status: "cancelled", callsUsed, signaturesScanned: runSigsScanned };
    }
    if (sawReject) {
      return { status: "rejected", callsUsed, signaturesScanned: runSigsScanned };
    }
    return { status: "not-found", callsUsed, signaturesScanned: runSigsScanned };
  };

  const callable = (async (
    multisig: Address,
    index: U64,
    hint?: ExecuteSignatureLookupHint,
  ): Promise<Sig | null> => {
    const outcome = await inspect(multisig, index, hint);
    return outcome.status === "executed" ? outcome.executeSig : null;
  }) as VerifiedExecuteSignatureLookup;
  callable.inspect = inspect;
  return callable;
}
