import { AddressSchema, ProposalViewSchema, SquadronSnapshotSchema, U64Schema, verifiedDataHash, type ProposalView, type SquadronSnapshot } from "@opensquadron/contracts";
import type { ProposalRangeEvidence } from "@opensquadron/squads";
import type { DataProvider } from "./provider.ts";

export interface ActivityRange {
  multisig: string;
  from: string;
  to: string;
  highest: string;
}

const mismatch = "This proposal range could not be verified. Refresh Activity and check the range again.";

function independent(endpoints: [string, string]) {
  if (!Array.isArray(endpoints) || endpoints.length !== 2) return false;
  try {
    const hosts = endpoints.map(value => {
      const url = new URL(value);
      if (typeof value !== "string" || !["http:", "https:"].includes(url.protocol)) return "";
      return url.hostname.replace(/\.$/, "");
    });
    return !!hosts[0] && !!hosts[1] && hosts[0] !== hosts[1];
  } catch { return false; }
}

/** A stalled or cancellation-insensitive adapter cannot publish a late answer. */
async function observe<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const read = Promise.resolve().then(() => { signal.throwIfAborted(); return run(); });
    return await Promise.race([read, cancelled]);
  } finally { signal.removeEventListener("abort", abort!); }
}

/** Do not refetch useSquadron here. Its subscribers can start unrelated whole-history reads. */
export async function readActivityGroup(provider: DataProvider, multisig: string, signal: AbortSignal): Promise<SquadronSnapshot> {
  signal.throwIfAborted();
  if (!AddressSchema.safeParse(multisig).success) throw new Error("Invalid squadron");
  const value = await observe(signal, () => provider.read("useSquadron", { multisig }, { signal, activityGroup: true }));
  signal.throwIfAborted();
  const group = SquadronSnapshotSchema.safeParse(value);
  if (!group.success || group.data.multisig !== multisig) throw new Error("Activity returned a different or incomplete squadron.");
  return group.data;
}

/** Absence has to be verified too. A plain list or an unsupported provider cannot establish it. */
export async function readActivityRange(provider: DataProvider, input: ActivityRange, signal: AbortSignal): Promise<ProposalView[]> {
  signal.throwIfAborted();
  const { multisig, from, to, highest } = input;
  if (!AddressSchema.safeParse(multisig).success ||
      ![from, to, highest].every(n => U64Schema.safeParse(n).success && n !== "0") ||
      BigInt(from) > BigInt(to) || BigInt(to) > BigInt(highest) || BigInt(to) - BigInt(from) >= 500n) {
    throw new Error("Choose between 1 and 500 consecutive proposal numbers in this squadron.");
  }
  const span = Number(BigInt(to) - BigInt(from) + 1n);
  let reports = 0;
  let open = true;
  const evidence: ProposalRangeEvidence[] = [];
  const report = (value: ProposalRangeEvidence) => {
    if (open && !signal.aborted && ++reports === 1) evidence.push(structuredClone(value));
  };
  try {
    const rows = await observe(signal, () => provider.read("useProposals", { multisig }, {
      signal, archiveRange: { from, to, highest, report },
    }));
    signal.throwIfAborted();
    const proof = evidence[0];
    if (reports !== 1 || !proof || proof.multisig !== multisig || proof.from !== from || proof.to !== to ||
        proof.highest !== highest || proof.checked !== span || !independent(proof.endpoints) ||
        !Array.isArray(rows) || !Array.isArray(proof.retained) || rows.length > span || rows.length !== proof.retained.length) {
      throw new Error(mismatch);
    }
    const absent = rows.length ? await verifiedDataHash(null) : undefined;
    signal.throwIfAborted();
    const result: ProposalView[] = [];
    let previous = BigInt(to) + 1n;
    let group: string | undefined;
    for (const value of rows) {
      const parsed = ProposalViewSchema.safeParse(value);
      if (!parsed.success) throw new Error(mismatch);
      const row = parsed.data;
      const { accounts, endpoints, match } = row.read;
      if (row.multisig !== multisig || row.index !== proof.retained[result.length] ||
          BigInt(row.index) < BigInt(from) || BigInt(row.index) >= previous || !match ||
          endpoints.some((key, i) => key !== proof.endpoints[i])) throw new Error(mismatch);
      const keys = [multisig, row.pdas.proposal, row.pdas.transaction];
      const receipts = new Map(accounts.map(a => [a.address, a.dataHash]));
      if (new Set(keys).size !== 3 || receipts.size !== accounts.length ||
          keys.some(key => !receipts.has(key) || receipts.get(key) === absent)) throw new Error(mismatch);
      group ??= receipts.get(multisig);
      if (group !== receipts.get(multisig)) throw new Error(mismatch);
      result.push(row);
      previous = BigInt(row.index);
    }
    if (reports !== 1) throw new Error(mismatch);
    return result;
  } finally {
    open = false;
    evidence.length = 0;
  }
}
