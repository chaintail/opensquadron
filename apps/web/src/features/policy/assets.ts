import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type { ValuedBalance } from "@opensquadron/contracts";
import { shortKey } from "@opensquadron/ui-web";
import { assetName } from "../../data/market/prices.ts";

/** Live reads verify the account and mint owners before building AssetRef. Reject conflicting
 * program hints from other providers and never upgrade a balance based on its ticker. */
export function displayAsset(balance: Pick<ValuedBalance, "asset">): string {
  const { asset } = balance;
  let owner: string | undefined;
  for (const source of [asset, balance]) {
    for (const field of ["tokenProgram", "tokenProgramId", "mintProgram", "program", "programId"]) {
      if (!(field in source)) continue;
      const value: unknown = Reflect.get(source, field);
      if (typeof value !== "string" || !TOKEN_PROGRAM_IDS.some(id => id === value) || asset.mint === "SOL" ||
          (owner !== undefined && value !== owner)) {
        return asset.mint === "SOL" ? "Unknown native asset" : shortKey(asset.mint);
      }
      owner = value;
    }
  }
  if (asset.mint === "SOL" && asset.decimals !== 9) return "Unknown native asset";
  return assetName(asset);
}

export function displayAssets(balances: readonly ValuedBalance[]) {
  const labels = new Map<string, { symbol: string; decimals: number }>();
  for (const b of balances) {
    const { mint, decimals } = b.asset;
    const symbol = displayAsset(b);
    const prior = labels.get(mint);
    if (prior && (prior.symbol !== symbol || prior.decimals !== decimals)) {
      labels.set(mint, { symbol: mint === "SOL" ? "Unknown native asset" : shortKey(mint), decimals: -1 });
    } else labels.set(mint, { symbol, decimals });
  }
  return labels;
}
