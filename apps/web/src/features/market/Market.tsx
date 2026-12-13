/**
 * The market screen: the strip of S16, the market stats of each held asset, and the drawer of S17.
 *
 * Design intent: a signer sees how the held assets moved today and where every market number
 * comes from. First seen: the strip. The one action is "Data sources", a bordered button that opens
 * the drawer; there is no filled button. Never a price without its provider and age.
 * Targets: strip one row (at most 72 px at 390 px), the first stat row on its own asset page at most
 * 0.45 of the window height on a phone, no layout shift from skeleton to data.
 *
 * Reads use the data API and the opt-in comparison service. States built here: loading (the real cells as
 * stand-ins), empty, error with a retry, old readings, and the same view watching an address.
 */
import { KitStyles, SectionHead } from "@opensquadron/ui-web";
import type { ReactElement } from "react";
import { Link, navigate, ReadErrorText, useParams } from "../../app/index.ts";
import { DataSources } from "./Sources.tsx";
import { AssetMarketStats, StatsSkeleton } from "./Stats.tsx";
import { assetRoute } from "./model.ts";
import { PriceComparison } from "./PriceComparison.tsx";
import { assetHref, ErrorLine, StripView } from "./Strip.tsx";
import { useNow } from "./parts.tsx";
import { useMarket } from "./useMarket.ts";
import "./market.css";

export const marketHref = (multisig: string): string => `/s/${encodeURIComponent(multisig)}/market`;
export const sourcesHref = (multisig: string): string => `/s/${encodeURIComponent(multisig)}/data-sources`;

/** One line on what appears here, one on how it fills, one action. */
function Empty({ multisig }: { multisig: string }): ReactElement {
  return (
    <div className="s16-state" data-testid="s16-empty">
      <h2 className="os-t-heading">No market data yet</h2>
      <p className="os-t-body os-muted">Prices and market figures appear here once a vault holds assets.</p>
      <Link to={`/s/${encodeURIComponent(multisig)}/assets`} className="os-btn os-btn--secondary os-btn--small" data-testid="s16-empty-action">
        Open assets
      </Link>
    </div>
  );
}

export function Market({ sources }: { sources: boolean }): ReactElement {
  const { multisig = "" } = useParams();
  const now = useNow();
  const market = useMarket(multisig, now);
  const loading = market.status === "loading";

  return (
    <>
      <KitStyles />
      <div className="s16-page" data-testid="s16-page">
        <header className="s16-head">
          <h1 className="os-t-title s16-title">Price checks</h1>
          <Link to={sourcesHref(multisig)} className="os-btn os-btn--secondary os-btn--small s16-sources" data-testid="s16-sources">
            Data sources
          </Link>
        </header>
        {market.status === "empty" ? <Empty multisig={multisig} /> : <StripView market={market} multisig={multisig} now={now} />}
        {loading ? <StatsSkeleton /> : null}
        {market.status === "ready" && (
          <PriceComparison assets={market.held} checks={market.checks} now={now} onRefresh={market.retry}
            credited={market.held.slice(0, 4).some(a => market.prices[a.mint]?.source === "coingecko")}
            hrefFor={mint => assetHref(multisig, assetRoute(market.held.find(a => a.mint === mint)!))} />
        )}
      </div>
      <DataSources open={sources} onClose={() => navigate(marketHref(multisig), { replace: true })} multisig={multisig} />
    </>
  );
}

/** One asset: where the strip's cell leads. */
export function AssetPage(): ReactElement {
  const { multisig = "", symbol = "" } = useParams();
  const now = useNow();
  const market = useMarket(multisig, now);
  const asset = market.held.find((a) => a.mint === symbol || assetRoute(a) === symbol);
  const loading = market.status === "loading";

  return (
    <>
      <KitStyles />
      <div className="s16-page" data-testid="s16-asset-page">
        <header className="s16-head">
          <h1 className="os-t-title s16-title">{asset?.symbol ?? "Market details"}</h1>
          <Link to={marketHref(multisig)} className="os-btn os-btn--secondary os-btn--small s16-sources" data-testid="s16-back">
            Market
          </Link>
        </header>
        {loading ? (
          <>
            {market.waiting ? <ErrorLine onRetry={market.retry} testId="s16-wait" error={market.waiting.error} retrying /> : null}
            <StatsSkeleton />
          </>
        ) : market.status === "error" ? (
          <section className="s16-strip-section">
            <SectionHead title="Market" />
            <div className="s16-state s16-state--error" role="alert" data-testid="s16-error">
              <p className="os-t-body"><ReadErrorText error={market.error} fallback="Could not read the market." /></p>
              <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={market.retry} data-testid="s16-error-retry">
                Try again
              </button>
            </div>
          </section>
        ) : asset ? (
          <>
            <AssetMarketStats asset={asset} known={market.held} now={now} batch={market.prices} />
            <PriceComparison assets={[asset]} checks={market.checks} now={now} onRefresh={market.retry} expand
              credited={market.prices[asset.mint]?.source === "coingecko"} />
          </>
        ) : (
          <div className="s16-state" data-testid="s16-unknown">
            <h2 className="os-t-heading">No market data for {symbol}</h2>
            <p className="os-t-body os-muted">Only assets a vault holds are listed.</p>
          </div>
        )}
      </div>
    </>
  );
}
