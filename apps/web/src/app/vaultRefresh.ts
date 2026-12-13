const byVault = new Set(["useSquadron", "useBalances", "useOverview", "useRisk", "usePositions", "useHealth"]);

/** Query keys belong to data/api/query.ts. Do not disturb unrelated forms or pending receipts. */
export function vaultQuery(key: readonly unknown[], multisig: string | null): boolean {
  if (key[0] !== "opensquadron" || key[1] !== "data") return false;
  if (key[3] === "useSquadrons") return true;
  if (typeof key[3] !== "string" || !byVault.has(key[3])) return false;
  const params = key[4];
  return multisig === null || (!!params && typeof params === "object" && "multisig" in params && params.multisig === multisig);
}
