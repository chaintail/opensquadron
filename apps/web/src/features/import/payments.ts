import type { DecodedAction, Exact, SimulationCheck } from "@opensquadron/contracts";
import { add, compare, fromRaw, subtract, sum } from "@opensquadron/risk";
import { TOKEN_2022_PROGRAM } from "@opensquadron/solana";
import { verifiedSymbol, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import type { Analysis } from "./plan.ts";
import type { Recipient } from "./review.ts";

type Transfer = Extract<DecodedAction, { kind: "transfer" }>;

export interface AssetTotal {
  id: string;
  mint: string;
  decimals: number;
  label: string;
  program: string;
  amount: Exact;
}

export interface Payment {
  number: number;
  action: Transfer;
  recipient?: Recipient;
  total: AssetTotal;
  repeated?: number;
  sameOwner?: number;
  sameAccount?: number;
  ownerSubtotal?: Exact;
}

/** The parser and verifier agree on this identity before the wallet. Neither a symbol nor a site label groups money. */
export function assetLabel(mint: string, decimals: number): string {
  const symbol = verifiedSymbol(mint, decimals);
  if (!symbol) return "unverified token";
  return mint === WRAPPED_SOL_MINT ? "Wrapped SOL" : symbol;
}

/** Keep the original instruction indexes. A memo or account creation is not a payment. */
export function paymentSummary(analysis: Analysis, recipients?: readonly Recipient[]) {
  const totals = new Map<string, AssetTotal>();
  const byAction = new Map<number, Payment>();
  const owners = new Map<string, number>();
  const accounts = new Map<string, number>();
  const repeats = new Map<string, number>();
  const subtotals = new Map<string, { payment: Payment; amount: Exact }>();
  let unknownOwners = 0;
  let duplicates = 0;
  for (const [index, action] of analysis.actions.entries()) {
    if (action.kind !== "transfer") continue;
    const { mint, decimals } = action.asset;
    const program = analysis.instructions[index]?.programId ?? "";
    const id = JSON.stringify([program, mint, decimals]);
    const total = totals.get(id) ?? {
      id, mint, decimals, label: assetLabel(mint, decimals),
      program: mint === "SOL" ? "Native" : program === TOKEN_2022_PROGRAM ? "Token-2022" : "SPL Token",
      amount: "0",
    };
    total.amount = add(total.amount, action.amount);
    totals.set(id, total);

    const dest = recipients?.[byAction.size];
    const payment: Payment = { number: byAction.size + 1, action, total };
    if (dest?.account === action.to) payment.recipient = dest;
    const owner = payment.recipient?.owner ?? (mint === "SOL" ? action.to : undefined);
    const previous = accounts.get(action.to);
    if (previous) payment.sameAccount = previous;
    else accounts.set(action.to, payment.number);
    if (owner) {
      const first = owners.get(owner);
      if (first) payment.sameOwner = first;
      else owners.set(owner, payment.number);
      const subtotalKey = JSON.stringify([id, owner]);
      const prior = subtotals.get(subtotalKey);
      const amount = add(prior?.amount ?? "0", action.amount);
      if (prior) {
        delete prior.payment.ownerSubtotal;
        payment.ownerSubtotal = amount;
      }
      subtotals.set(subtotalKey, { payment, amount });
    } else unknownOwners++;
    const fingerprint = JSON.stringify([id, action.from, action.to, action.amount]);
    const repeated = repeats.get(fingerprint);
    if (repeated) {
      duplicates++;
      payment.repeated = repeated;
    } else repeats.set(fingerprint, payment.number);
    byAction.set(index, payment);
  }
  return { byAction, totals: [...totals.values()], ownerCount: unknownOwners ? null : owners.size, duplicates };
}

/** A recurring transfer to the same new ATA funds that account once. */
export function creationAccounts(recipients: readonly Recipient[]) {
  return [...new Set(recipients.filter(r => r.createsAccount).map(r => r.account))];
}

export function accountDeposit(check: SimulationCheck, account: string): Exact | null {
  const sol = check.diffs.find(d => d.account === account && d.asset.mint === "SOL");
  if (check.scope !== "innerAsVault" || check.verdict !== "confirmed" ||
    !sol || sol.before !== "0" || compare(sol.after, "0") <= 0) return null;
  return fromRaw(sol.after, 9);
}

/**
 * A new ATA and a direct SOL transfer both debit the same vault balance. The common
 * decoder checks the token movements. Reconcile the native SOL side of that same
 * simulation by address, including repeats, before accepting its verdict.
 */
export function nativeEffectsMatch(
  check: SimulationCheck, vault: string, payments: readonly Transfer[], created: readonly string[],
): boolean {
  const sol = check.diffs.filter(d => d.asset.mint === "SOL");
  const source = sol.find(d => d.account === vault);
  if (!source || check.verdict !== "confirmed" || check.scope !== "innerAsVault") return false;
  const expected = new Map<string, Exact>();
  for (const action of payments) {
    if (action.asset.mint !== "SOL") continue;
    if (action.from !== vault || action.to === vault || created.includes(action.to)) return false;
    expected.set(action.to, add(expected.get(action.to) ?? "0", action.amount));
  }
  for (const [address, amount] of expected) {
    const dest = sol.find(d => d.account === address);
    if (!dest || subtract(fromRaw(dest.after, 9), fromRaw(dest.before, 9)) !== amount) return false;
  }
  for (const account of created) {
    const deposit = accountDeposit(check, account);
    if (!deposit || expected.has(account)) return false;
    expected.set(account, deposit);
  }
  return sol.length === expected.size + 1 &&
    subtract(fromRaw(source.before, 9), fromRaw(source.after, 9)) === sum([...expected.values()]);
}
