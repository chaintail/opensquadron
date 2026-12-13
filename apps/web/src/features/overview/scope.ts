import type { SquadronOverview, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { holdings, matchingBalances, resolveSelection, validVaults, vaultOptions } from "../assets/model.ts";
import type { VaultOption } from "../assets/model.ts";

/** Both automatically discovered limits and explicitly added indexes are in this snapshot.
 * A limit alone does not tell us the address to receive into. */
export function trackedVaults(snapshot: SquadronSnapshot): VaultOption[] {
  const choices = vaultOptions(snapshot);
  const indexes = new Set(choices.map(v => v.index));
  return validVaults(choices) && snapshot.spendingLimits.every(limit => indexes.has(limit.vaultIndex)) ? choices : [];
}

/** The roster and the projection finish independently. Never relabel a cached total
 * using a newly added vault or attribute a venue's equity to another owner. */
export function covers(overview: SquadronOverview, choices: readonly VaultOption[]): boolean {
  const projected = trackedVaults(overview.snapshot);
  if (!choices.length || choices.length !== projected.length) return false;
  const owners = new Map(choices.map(v => [v.index, v.address]));
  return projected.every(v => owners.get(v.index) === v.address)
    && overview.balances.every(b => owners.get(b.vaultIndex) === b.owner)
    && attributedHoldings(overview.balances, choices);
}

/** The balance reader emits a row even for an unfunded vault. */
export function attributedHoldings(balances: readonly ValuedBalance[], choices: readonly VaultOption[]): boolean {
  const read = new Set(balances.filter(b => b.holder === "vault").map(b => b.vaultIndex));
  return choices.length > 0 && choices.every(v => read.has(v.index)) && matchingBalances(balances, choices);
}

export function coverageLabel(vaults: readonly { index: number }[]) {
  if (!vaults.length) return "Vaults unavailable";
  if (vaults.length > 3) return `${vaults.length} tracked vaults`;
  return `${vaults.length === 1 ? "Vault" : "Vaults"} ${vaults.map(v => v.index).join(", ")}`;
}

export function selectedVault(request: readonly string[], choices: readonly VaultOption[]) {
  const selection = request.length > 1 ? null : resolveSelection(request[0] ?? "all", choices);
  if (selection === null) return { invalid: true };
  const current = selection === "all"
    ? (choices.length === 1 ? choices[0] : undefined)
    : choices.find(v => v.index === selection);
  return { invalid: false, current };
}

/** An aggregate may contain only venue equity or only funds in a sparse vault.
 * Do not offer an unfunded default as the source of a transfer. */
export function fundedSource(balances: readonly ValuedBalance[], selected: number | null): number | undefined {
  let first: number | undefined;
  for (const b of balances) {
    if (b.holder !== "vault" || b.amount === "0" || (selected !== null && selected !== b.vaultIndex)) continue;
    if (first === undefined || b.vaultIndex < first) first = b.vaultIndex;
  }
  return first;
}

/** Share Assets' exact quantities and mint identities. This is never a treasury valuation. */
export function holdingAmounts(balances: readonly ValuedBalance[], selected: number | null) {
  const { rows } = holdings(balances, selected ?? "all");
  const parts = rows.slice(0, 2).map(row => row.amountText);
  if (rows.length > 2) parts.push(`+${rows.length - 2} more`);
  return parts.join(" · ");
}
