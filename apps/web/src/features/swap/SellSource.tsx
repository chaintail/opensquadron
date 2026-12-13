import type { AssetRef } from "@opensquadron/contracts";
import { rawToExact } from "@opensquadron/ui-web";
import type { SwapInput } from "./model.ts";
import { unit } from "./model.ts";

export function SellSource({ account, balance, asset, review = false }: {
  account: NonNullable<SwapInput["sellAccount"]>; balance: string; asset: AssetRef; review?: boolean;
}) {
  const other = BigInt(account.totalRaw) - BigInt(balance);
  const show = (raw: string) => rawToExact(raw, asset.decimals) + " " + unit(asset);
  return <div className="swap-source os-t-caption" id={review ? undefined : "swap-source"}
    data-testid={review ? "swap-review-source" : "swap-source-breakdown"}>
    <p>{other > 0n && <>{show(account.totalRaw)} total. </>}
      <strong>{show(balance)} in the associated account.</strong>
      {other > 0n && <> {show(other.toString())} held separately.</>}</p>
    <bdi>{account.address}</bdi>
  </div>;
}
