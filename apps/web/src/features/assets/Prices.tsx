import { useState } from "react";
import type { ValuedBalance } from "@opensquadron/contracts";
import { Glyph, SectionHead, Sheet } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { usePriceChecks } from "../../data/market/PriceSource.tsx";
import { assetName, basisPoints } from "../../data/market/prices.ts";
import { PriceComparison } from "../market/PriceComparison.tsx";
import { useDialogCleanup } from "./Receive.tsx";
import { holdingPrices } from "./model.ts";
import type { AssetRow, Selection } from "./model.ts";

/** One batched read for the active vault selection. Opening the detail adds no subscriptions. */
export function HoldingsHead({ rows, balances, selection, multisig, context, now, refresh }: {
  rows: readonly AssetRow[]; balances: readonly ValuedBalance[]; selection: Selection;
  multisig: string; context: string; now: number; refresh: () => void;
}) {
  const [open, setOpen] = useState<boolean>();
  useDialogCleanup(!!open);
  const input = holdingPrices(rows, balances, selection);
  const checks = usePriceChecks({ ...input, now });
  const gaps = input.assets.filter(a => checks.byMint[a.mint]?.status === "gap");
  const first = gaps[0];
  const limited = checks.oracle === "mismatch" || checks.oracle === "unavailable" || checks.hosted === "unavailable"
    || checks.hosted === "limited" || checks.oracle === "limited";
  const issue = first ? gaps.length > 1 ? `${gaps.length} price gaps`
    : `${assetName(first)} · ${basisPoints(checks.byMint[first.mint]!.bps!)} gap`
    : input.excluded || input.assets.some(a => checks.byMint[a.mint]?.invalid) ? "Check prices"
    : limited ? "Sources limited" : null;
  const retry = () => {
    refresh();
    void checks.refresh();
  };
  return (
    <>
      <SectionHead variant="list" title="Holdings" count={rows.length} id="s06-in-vaults-head"
        action={
          <button type="button" className="s06-prices os-t-label" data-testid="s06-prices" data-warning={!!issue || undefined}
            aria-haspopup="dialog" onClick={() => setOpen(true)}>
            {issue && <Glyph name="bang" />}
            <span aria-live="polite">{issue ?? "Price sources"}</span>
            {issue && <span className="os-sr"> · Price sources</span>}
            <Glyph name="right" />
          </button>
        } />
      {open !== undefined && <Sheet open={open} onClose={() => setOpen(false)} label="Price sources"
        title="Price sources" testId="s06-price-sheet">
        <div className="s06-price-body">
          <p className="os-t-body-small">{context} · These quotes don’t change your balances or guarantee a trade price.</p>
          {input.excluded > 0 && <p className="s06-warning os-t-body-small">
            {input.excluded === 1 ? "One asset was excluded." : `${input.excluded} assets were excluded.`} Check the mint and decimals.
          </p>}
          {input.lessLiquid.size > 0 && <p className="s06-warning os-t-body-small">
            {input.assets.filter(a => input.lessLiquid.has(a.mint)).map(assetName).join(", ")} · Limited liquidity may lower the value you receive.
          </p>}
          <PriceComparison assets={input.assets} checks={checks} now={now} onRefresh={retry} />
          <Link to={`/s/${encodeURIComponent(multisig)}/market`} className="price-link os-t-label" data-testid="s06-market">
            View market <Glyph name="right" />
          </Link>
        </div>
      </Sheet>}
    </>
  );
}
