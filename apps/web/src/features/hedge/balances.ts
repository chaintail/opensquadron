/** The ratio uses spot SOL across tracked vaults. Only the verified Vault 0
 * source can pay a proposal. Portfolio rows can explain a split, never prove it. */
import type { Exact, SquadronOverview, VenueId } from "@opensquadron/contracts";
import { compare, fromRaw, subtract, sum } from "@opensquadron/risk";
import { vaultPda } from "@opensquadron/txcheck";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import type { FundingRead } from "./engine/funding.ts";
import { FRESH_MS } from "./freshness.ts";

interface Tracked {
  index: number;
  address: string;
  sol: Exact | null;
  usdc: Exact[];
}
export interface Holdings {
  rows: Tracked[];
  total: Exact | null;
  wrapped: boolean;
  issue?: string;
}

export function trackedHoldings(overview: SquadronOverview, multisig: string): Holdings {
  const bad: Holdings = { rows: [], total: null, wrapped: false, issue: "Vault details don’t match. Refresh balances." };
  const { vaults } = overview.snapshot;
  if (overview.snapshot.multisig !== multisig || vaults.length > 256) return bad;
  if (!vaults.length) return { ...bad, issue: "No vaults are tracked. Check Assets to review the vault list." };
  const byIndex = new Map<number, Tracked>();
  let wrapped = false;
  try {
    for (const { index, address } of vaults) {
      if (!Number.isInteger(index) || index < 0 || index > 255 || byIndex.has(index) || vaultPda(multisig, index) !== address) return bad;
      byIndex.set(index, { index, address, sol: null, usdc: [] });
    }
    for (const row of overview.balances) {
      if (row.holder !== "vault") continue;
      const { mint, decimals } = row.asset;
      if (mint !== "SOL" && mint !== VERIFIED_USDC_MINT && mint !== WRAPPED_SOL_MINT) continue;
      const tracked = byIndex.get(row.vaultIndex);
      if (!tracked || tracked.address !== row.owner || decimals !== (mint === VERIFIED_USDC_MINT ? 6 : 9)) return bad;
      const amount = fromRaw(row.amount, decimals);
      if (mint === VERIFIED_USDC_MINT) tracked.usdc.push(amount);
      else if (mint === WRAPPED_SOL_MINT) wrapped ||= amount !== "0";
      else if (tracked.sol === null) tracked.sol = amount;
      else return bad;
    }
  } catch {
    return bad;
  }
  const rows = [...byIndex.values()].sort((a, b) => a.index - b.index);
  if (rows.some(row => row.sol === null)) return { rows, total: null, wrapped,
    issue: "A tracked SOL balance is unavailable. Refresh before sizing from holdings." };
  return { rows, wrapped, total: sum(rows.map(row => row.sol!)) };
}

export const expired = (at: number, now: number) => !Number.isSafeInteger(at) || at > now || now - at >= FRESH_MS;
export const DIFFER = "The two providers disagree. Refresh before reviewing this proposal.";
export const STALE = "These balances expired. Refresh them before review.";

export interface Funding {
  /** USDC needed from the token account for this exact request. */
  debit: Exact | null;
  /** Only the amount missing from a known usable source. */
  shortage?: Exact;
  outside?: Exact;
  read?: FundingRead;
  problem?: string;
}

export function fundingFor(holdings: Holdings, read: FundingRead | undefined, venue: VenueId,
  collateral: Exact | undefined, handoff: boolean, unavailable?: string): Funding {
  const vault = holdings.rows.find(row => row.index === 0);
  const stop = (problem: string): Funding => ({ debit: null, problem });
  if (holdings.issue) return stop(holdings.issue);
  if (!vault) return stop("Vault 0 isn’t tracked. Check the vault list in Assets before proposing.");
  if (unavailable) return stop(unavailable);
  if (!read) return stop("Checking Vault 0 funding…");
  if (read.vault !== vault.address) return stop("The funding account changed. Refresh balances.");
  const { account, trader } = read;
  const result: Funding = { read, debit: collateral ?? null };
  if (venue === "phoenix") {
    if (trader.state !== "ready") return { ...result, debit: null, problem: trader.state === "missing" ?
      "Vault 0 needs a Phoenix account. Check setup below." : trader.state === "restricted" ?
      "Vault 0 needs updated Phoenix permissions." : "Phoenix margin couldn’t be verified. Refresh balances." };
    // Mirrors Phoenix buildOpen. Its comparison uses signed quote collateral,
    // including shared and locked amounts. It does not calculate free margin.
    if (collateral !== undefined) result.debit = compare(collateral, trader.collateral) > 0 ? subtract(collateral, trader.collateral) : "0";
  }
  const needsAccount = result.debit !== "0" && result.debit !== null;
  const mismatch = "Vault 0 balances changed or disagree. Refresh before review.";
  if ("amount" in account) {
    if (!vault.usdc.includes(account.amount) && !(account.amount === "0" && !vault.usdc.length)) {
      if (needsAccount) result.problem = mismatch;
    } else result.outside = subtract(sum(vault.usdc), account.amount);
  } else if (account.state === "missing") {
    // The paired read proves the associated account absent. Holdings are reported
    // separately, and never substitute for that account.
    result.outside = sum(vault.usdc);
  }
  if (!needsAccount) return result;
  if (venue === "phoenix" && handoff) return { ...result, problem: "This draft requires existing Phoenix margin. Review the separate deposit in the planner." };
  if (account.state === "missing") return { ...result,
    problem: "Vault 0 has no associated USDC account. Check its receiving address in Assets before proposing." };
  if (account.state === "invalid") return { ...result, problem: "Vault 0’s associated USDC account couldn’t be verified." };
  if (account.state === "frozen") return { ...result, problem: "Vault 0’s associated USDC account is frozen. Review it in Assets." };
  if (!result.problem && account.state === "ready" && compare(account.amount, result.debit!) < 0) {
    result.shortage = subtract(result.debit!, account.amount);
    result.problem = `Vault 0 needs ${result.shortage} more USDC in its associated account. Check Assets or change the size.`;
  }
  return result;
}
