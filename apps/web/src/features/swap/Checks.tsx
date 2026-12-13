import { Button, SourceChip, usd } from "@opensquadron/ui-web";
import { AttributionRow, VerdictChip } from "../intel/parts.tsx";
import { FRESH_MS } from "../intel/model.ts";
import { bpsText, impact, routeFees, unit } from "./model.ts";
import type { Quote } from "./quote.ts";
import type { Market } from "./hooks.ts";

export function Checks({ quote, checks, seconds, now, refresh, loading }: {
  quote: Quote; checks: Market; seconds: number; now: number; refresh: () => void; loading: boolean;
}) {
  const { input, action, built } = quote;
  const { market, depth, spread, prices } = checks;
  const references = [action.sell, action.buy];
  const pool = depth?.inputs.reserveUsd;

  return <>
    <div className="swap-row">
      <h2 className="os-t-label">Minimum received</h2>
      <button className="swap-refresh os-t-caption" type="button" onClick={refresh} disabled={loading} aria-label="Refresh quote">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 10a8 8 0 1 0-2 8m2-14v6h-6" /></svg>
        {loading ? "Updating…" : seconds > 0 ? `${seconds}s left` : "Expired"}
      </button>
    </div>
    <p className="swap-minimum os-t-title" data-testid="swap-minimum">{action.minBuyAmount} {unit(input.buy)}</p>
    <div className="swap-status os-t-caption" role="status">
      {!checks.loading && <VerdictChip verdict={checks.verdict} testId="swap-verdict" />}
      {checks.reason}
    </div>
    <dl className="swap-list">
      <div><dt>Jupiter route</dt><dd>{built.dexLabels.join(" → ")}</dd></div>
      <div><dt>Price impact</dt><dd>{impact(built.quote)}</dd></div>
      <div><dt>Pool fees</dt><dd>{routeFees(built.quote, input)}</dd></div>
      <div><dt>Platform fee</dt><dd>None</dd></div>
      <div><dt>Market estimate</dt><dd>{market?.inputs.referenceMinBuyAmount
        ? `${market.inputs.referenceMinBuyAmount} ${unit(action.buy)}` : "Unavailable"}</dd></div>
      <div><dt>{checks.toleranceSource}</dt><dd>{checks.policyWarning ? "Unverified" : bpsText(checks.tolerance)}</dd></div>
      <div><dt>Deepest pool</dt><dd>{pool ? usd(pool, "towardZero") : "Unavailable"}</dd></div>
    </dl>
    <details className="swap-details">
      <summary>Market sources</summary>
      <dl className="swap-list">
        {references.map(asset => {
          const price = prices?.[asset.mint];
          return <div key={asset.mint}><dt>{unit(asset)}</dt><dd>
            {price ? <>${price.value} <SourceChip reading={price} now={now} freshMs={FRESH_MS} /></> : "Unavailable"}
          </dd></div>;
        })}
        {pool && <div><dt>Trade share</dt><dd>{depth.inputs.tradeSharePct}% of {depth.inputs.dex}</dd></div>}
      </dl>
      {spread?.verdict === "review" && <p className="os-t-caption">{spread.title}.</p>}
      {references.some(asset => prices?.[asset.mint]?.source === "coingecko") && <AttributionRow />}
    </details>
    {checks.localOnly && <p className="swap-caption os-t-caption">{checks.localOnly}</p>}
    {checks.warning && <p role={checks.blocked ? "alert" : undefined} className="swap-caption os-t-caption">{checks.warning}</p>}
    {seconds <= 0 && <Button wide onClick={refresh}>Refresh quote</Button>}
  </>;
}
