import type { ProposalView, VerifiedRead } from "@opensquadron/contracts";
import type { DataProvider } from "./provider.ts";

export const BATCH_WINDOW = 5;

/** These are instructions for display. They are deliberately not signable ProposalViews. */
export interface BatchItem {
  ordinal: number;
  address: string;
  innerMessageB64: string;
  actions: ProposalView["actions"];
  flags: ProposalView["flags"];
}

export interface BatchReview {
  size: number;
  executed: number;
  first: number;
  vaultIndex: number;
  items: BatchItem[];
  read: VerifiedRead;
}

function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0 && n <= 0xffff_ffff;
}

function proof(read: VerifiedRead, address: string) {
  const found = read.accounts.filter(row => row.address === address);
  return found.length === 1 && Number.isSafeInteger(found[0]!.slot) && found[0]!.slot > 0 &&
    /^[0-9a-f]{64}$/.test(found[0]!.dataHash) ? found[0]!.dataHash : null;
}

function header(p: ProposalView, read: VerifiedRead) {
  if (p.kind !== "batch" || !read.match || read.endpoints.length !== 2) return null;
  try {
    if (new Set(read.endpoints.map(e => new URL(e).hostname.replace(/\.$/, ""))).size !== 2) return null;
  } catch { return null; }
  const keys = [p.multisig, p.pdas.proposal, p.pdas.transaction];
  const hashes = keys.map(key => proof(read, key));
  return keys.every(Boolean) && new Set(keys).size === 3 && hashes.every(Boolean) ? hashes.join(".") : null;
}

/** Include both account evidence and the identity of the proposal the person is viewing. */
export function batchVersion(p: ProposalView) {
  const digest = header(p, p.read);
  if (!digest) return null;
  return [p.multisig, p.index, p.pdas.proposal, p.pdas.transaction, p.vaultIndex, p.status,
    p.statusAt, p.stale, p.threshold, digest].join("/");
}

/** An unknown provider must not silently substitute the parent transaction or a prior page. */
export async function batchPage(provider: DataProvider, p: ProposalView, first: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const version = batchVersion(p);
  if (!version || !count(first) || first === 0 || (first - 1) % BATCH_WINDOW !== 0) {
    throw new Error("Check the proposal before reviewing this batch.");
  }
  const reports: BatchReview[] = [];
  const fresh = await provider.read("useProposal", { multisig: p.multisig, index: p.index }, {
    signal, batchReview: { first, report: page => { reports.push(structuredClone(page)); } },
  });
  signal.throwIfAborted();
  if (version !== batchVersion(fresh)) throw new Error("The batch changed. Refresh the proposal.");
  const page = reports[0];
  if (!page || reports.length !== 1 || header(fresh, page.read) !== header(p, p.read) ||
      !count(page.size) || !count(page.executed) || page.executed > page.size || page.first !== first ||
      !count(page.vaultIndex) || page.vaultIndex > 255 || page.vaultIndex !== p.vaultIndex ||
      first > Math.max(page.size, 1) || page.items.length !== Math.min(BATCH_WINDOW, page.size - first + 1)) {
    throw new Error("The complete batch page could not be verified.");
  }
  const addresses = new Set([p.multisig, p.pdas.proposal, p.pdas.transaction]);
  for (const [i, row] of page.items.entries()) {
    if (row.ordinal !== first + i || !row.innerMessageB64 || !row.address || addresses.has(row.address) ||
        !proof(page.read, row.address) || !Array.isArray(row.actions) || !Array.isArray(row.flags)) {
      throw new Error("The batch items could not be verified.");
    }
    addresses.add(row.address);
  }
  return page;
}
