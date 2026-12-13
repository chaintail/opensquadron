import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type { AssetRef } from "@opensquadron/contracts";
import { rawToExact } from "@opensquadron/ui-web";
import { isAddress } from "../../app/address.ts";
import type { AccountBalance } from "../../data/api/index.ts";

export interface AccountGroup {
  asset: AssetRef;
  index: number;
  /** All funded accounts, for the holding total only. */
  accounts: number;
  totalRaw: string;
  /** Exact paired read of the associated account, including a frozen or empty one. */
  associated?: AccountBalance;
  /** The sole candidate for Send. Approval always rederives and reads it on device. */
  available?: AccountBalance;
  problem?: "unverified" | "separate" | "empty" | "frozen" | "unsupported";
}

/** Group once per read. The provider verifies each key, including the associated address
 * for the owning token program. Never infer that address from amount, price or row order. */
export function accountGroups(balances: readonly AccountBalance[], vaultIndex?: number): AccountGroup[] {
  const groups = new Map<string, AccountBalance[]>();
  const keys = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of balances) {
    if (row.holder !== "vault") continue;
    const address = row.tokenAccount?.address;
    if (address) {
      if (keys.has(address)) duplicates.add(address);
      keys.add(address);
    }
    if (vaultIndex !== undefined && row.vaultIndex !== vaultIndex) continue;
    const key = `${row.vaultIndex}/${row.asset.mint}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].map(rows => {
    const first = rows[0]!;
    const funded = rows.filter(row => row.amount !== "0");
    const group: AccountGroup = {
      asset: first.asset, index: first.vaultIndex, accounts: funded.length,
      totalRaw: funded.reduce((sum, row) => sum + BigInt(row.amount), 0n).toString(),
    };
    const program = rows.find(row => row.tokenAccount)?.tokenAccount?.program;
    // Native SOL and older fixture providers have no token evidence. A split balance
    // without account keys is ambiguous even when the amounts happen to match.
    if (!rows.some(row => row.tokenAccount)) {
      if (funded.length === 1) group.available = funded[0]!;
      else group.problem = funded.length ? "unverified" : "empty";
      return group;
    }
    const associated = rows.filter(row => row.tokenAccount?.associated);
    if (group.asset.mint === "SOL" || associated.length > 1 || rows.some(row => {
      const token = row.tokenAccount;
      return !token || row.owner !== first.owner || row.asset.decimals !== first.asset.decimals ||
        token.program !== program || !TOKEN_PROGRAM_IDS.includes(token.program) || !isAddress(token.address) ||
        duplicates.has(token.address) || !Number.isSafeInteger(token.slot) || token.slot < 0;
    })) return { ...group, problem: "unverified" };
    const source = associated[0];
    if (!source) return { ...group, problem: "separate" };
    group.associated = source;
    const state = source.tokenAccount!.state;
    if (state !== "initialized") group.problem = state === "frozen" ? "frozen" : "unsupported";
    else if (source.amount === "0") group.problem = "empty";
    else group.available = source;
    return group;
  });
}

/** Only exceptional sources need extra explanation. Use exact quantities even for dust. */
export function sourceNote(group: AccountGroup, symbol: string): string {
  const { totalRaw, associated, asset, problem, accounts } = group;
  if (problem === "unverified") return accounts > 1
    ? "This balance is split across multiple token accounts. Refresh to verify the associated account."
    : "Couldn’t verify the associated account. Refresh balances.";
  const amount = (raw: string) => `${rawToExact(raw, asset.decimals)} ${symbol}`;
  const separate = BigInt(totalRaw) - BigInt(associated?.amount ?? "0");
  if (problem === "separate" || problem === "empty") {
    const held = separate > 0n ? `${amount(totalRaw)} held separately. ` : "";
    return held + (problem === "empty" ? "The associated account is empty." : "No funded associated account was found.") +
      " Use Receive to fund it.";
  }
  const split = separate > 0n && associated
    ? `${amount(totalRaw)} total in these accounts. ${amount(associated.amount)} in the associated account. ${amount(separate.toString())} held separately.` : "";
  if (problem === "frozen") return `${split} The associated account is frozen. Check with the token issuer.`.trim();
  if (problem === "unsupported") return `${split} Send doesn’t support this token account.`.trim();
  return split;
}
