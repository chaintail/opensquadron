import type { SignatureHistoryEntry } from "@opensquadron/contracts";
import { ProtocolError, rateLimitOf, SolanaRpc, type HistoryBalance } from "@opensquadron/solana";
import { endpointPair, type Settings } from "../../app/settings.ts";
import { SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { directTransfer, validTransferSignature, type TransferEvidence, type TransferTarget } from "./vaultTransfers.ts";

export const RECENT_LIMIT = 3;
export type TransferRequest = { kind: "recent" } | { kind: "signature"; signature: string };
type Issue = "network" | "offline" | "invalid" | "different" | "missing" | "limited" | "unchecked";
export type TransferRecord = { signature: string } & (
  | { issue: Issue }
  | { slot: number; blockTime: number | null; balance: HistoryBalance; evidence: TransferEvidence }
);
export type TransferRead = {
  request: TransferRequest; startedAt: number; finishedAt: number; records: TransferRecord[]; issue?: Issue;
};

export const transferIssues: Record<Issue, string> = {
  network: "A provider is on another network. Check both providers in Settings.",
  offline: "Both providers must answer. Check your connection and try again.",
  invalid: "The response was incomplete or invalid. The transfer could not be verified.",
  different: "The providers or records disagree. Wait for both providers to catch up, then retry.",
  missing: "Neither provider found a finalized transaction. It may be pending or outside their history.",
  limited: "A provider has limited requests. Wait before retrying.",
  unchecked: "The check stopped before this transaction could be read.",
};

function failure(error: unknown): Issue {
  if (error instanceof SigningNetworkError && error.reason === "wrongCluster") return "network";
  if (rateLimitOf(error)) return "limited";
  if (error instanceof ProtocolError) return "invalid";
  return "offline";
}

/** Only the configured independent pair, after comparing both full genesis hashes. */
export async function transferPair(settings: Settings, signal: AbortSignal) {
  const config = endpointPair(settings);
  if (!config.ok) throw new SigningNetworkError("providers", settings.network);
  const pair = config.pair.map(url => new URL(url).href);
  const request: typeof fetch = async (input, init) => {
    signal.throwIfAborted();
    const url = new URL(input instanceof Request ? input.url : input).href;
    if (!pair.includes(url)) throw new ProtocolError("Unexpected endpoint");
    const response = await fetch(input, {
      ...init, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
    if (response.redirected || (response.url && response.url !== url)) throw new ProtocolError("Unexpected reply source");
    return response;
  };
  await verifySigningNetwork(settings, request);
  signal.throwIfAborted();
  return {
    pair,
    rpc: new SolanaRpc(pair, {
      commitment: "finalized", signal, fetch: request, projectionReads: false,
      batchSize: 1, retries: 0, slotBehindDelaysMs: [], timeoutMs: 8_000,
    }),
  };
}

type Source = Awaited<ReturnType<typeof transferPair>>;

function agrees(source: Source, read: { match: boolean; endpoints: [string, string] }) {
  return read.match && source.pair[0] === read.endpoints[0] && source.pair[1] === read.endpoints[1];
}

async function readOne(source: Source, target: TransferTarget, signature: string, listed?: SignatureHistoryEntry): Promise<TransferRecord> {
  const { transaction: tx, staticHeader, read, balance } = await source.rpc.getTransactionVerified(signature, {
    commitment: "finalized", includeStaticHeader: true, balanceFor: target,
  });
  if (!agrees(source, read)) return { signature, issue: "different" };
  if (!tx) return { signature, issue: "missing" };
  if (tx.slot <= 0 || tx.transaction.signatures[0] !== signature) return { signature, issue: "invalid" };
  if (listed && (tx.slot !== listed.slot || (tx.meta && tx.meta.err !== listed.err))) return { signature, issue: "different" };
  const blockTime = tx.blockTime == null ? null : tx.blockTime * 1000;
  if (blockTime !== null && (!Number.isSafeInteger(blockTime) || blockTime <= 0 || blockTime > Date.now()))
    return { signature, issue: "invalid" };
  return { signature, slot: tx.slot, blockTime, balance, evidence: directTransfer(tx, staticHeader, target) };
}

/** No query cache, storage, background refresh or parallel transaction fan-out. */
export async function readTransfers(
  settings: Settings, target: TransferTarget, request: TransferRequest, signal: AbortSignal,
): Promise<TransferRead> {
  const startedAt = Date.now();
  const records: TransferRecord[] = [];
  const result = (issue?: Issue): TransferRead => ({ request, records, startedAt, finishedAt: Date.now(), ...(issue ? { issue } : {}) });
  signal.throwIfAborted();
  if (request.kind === "signature" && !validTransferSignature(request.signature)) return result("invalid");
  try {
    const source = await transferPair(settings, signal);
    const inspect = async (signature: string, entry?: SignatureHistoryEntry): Promise<TransferRecord> => {
      try {
        return await readOne(source, target, signature, entry);
      } catch (error) {
        signal.throwIfAborted();
        return { signature, issue: failure(error) };
      }
    };
    if (request.kind === "signature") {
      records.push(await inspect(request.signature));
    } else {
      // The finalized list references this address. Every row still needs its own
      // paired transaction read and exact account, slot and outcome checks.
      const { signatures, read } = await source.rpc.getSignaturesForAddressVerified(target.address, {
        commitment: "finalized", limit: RECENT_LIMIT, signal,
      });
      signal.throwIfAborted();
      if (!agrees(source, read)) return result("different");
      if (signatures.some(s => !validTransferSignature(s.signature) || s.slot <= 0)) return result("invalid");
      let stopped = false;
      for (const entry of signatures) {
        const { signature } = entry;
        signal.throwIfAborted();
        if (stopped) records.push({ signature, issue: "unchecked" });
        else {
          const record = await inspect(signature, entry);
          records.push(record);
          stopped = "issue" in record && (record.issue === "limited" || record.issue === "offline");
        }
      }
    }
    signal.throwIfAborted();
    return result();
  } catch (error) {
    signal.throwIfAborted();
    return result(failure(error));
  }
}
