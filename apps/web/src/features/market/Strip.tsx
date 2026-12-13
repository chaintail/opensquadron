/**
 * S16, the market strip (docs/design/screens/cut23/S16-market.md).
 *
 * Design intent: a signer glances at how the held assets moved today and at the mood of the whole
 * market. Targets: one row at most 72 px high at 390 px (64 px at 1280), asset cells of 148 px with
 * a half cell showing that there is more, 4 asset cells before sideways scroll on desktop, a cell
 * at least 44 px high, no filled button, no layout shift from skeleton to data.
 * Never a price without its provider and age; values change in place with a tint, never move.
 */
import type { ReactElement } from "react";
import { Link, ReadErrorText } from "../../app/index.ts";
import type { Exact, GlobalMetrics, Reading, UnixMs } from "@opensquadron/contracts";
import { Button, Explain, Glyph, LiveValue, SectionHead } from "@opensquadron/ui-web";
import { usePriceHistory } from "../../data/api/index.ts";
import { chipText, assetRoute, isOld, dayChange, fearStep, fearText, fullMoney, summaryReading, peg, priceText, shareText, shortMoney } from "./model.ts";
import type { HeldAsset } from "./model.ts";
import { Attribution, ReadingChip, useNow } from "./parts.tsx";
import { useMarket } from "./useMarket.ts";
import type { MarketState } from "./useMarket.ts";

export const assetHref = (multisig: string, symbol: string): string => `/s/${encodeURIComponent(multisig)}/market/${encodeURIComponent(symbol)}`;

function ChangeText({ dir, text }: { dir: -1 | 0 | 1; text: string }): ReactElement {
  return <span className={dir > 0 ? "s16-chg os-t-caption s16-up" : dir < 0 ? "s16-chg os-t-caption s16-down" : "s16-chg os-t-caption"}>{text}</span>;
}

function AssetCell({ asset, reading, href, now }: { now: number; asset: HeldAsset; reading: Reading<Exact> | undefined; href: string }): ReactElement {
  const old = reading && isOld(reading, now);
  const history = usePriceHistory({ mint: asset.mint, range: "1D" }, { enabled: reading !== undefined && !old });
  const change = history.data ? dayChange(history.data, now) : null;
  return (
    <Link to={href} className="s16-cell" data-testid={`s16-cell-${asset.symbol}`}>
      <span className="s16-sym os-t-label">{asset.symbol}</span>
      {reading ? (
        <span className="s16-val os-t-figure">
          <LiveValue value={reading.value}>{priceText(reading.value)}</LiveValue>
        </span>
      ) : (
        <span className="s16-val os-t-caption os-faint">No price</span>
      )}
      {old ? <span className="s16-chg os-t-caption s16-old">Old</span> : change ? <ChangeText dir={change.dir} text={change.text} /> : history.isPending && reading ? <span className="s16-chg os-t-caption s16-sk-text" aria-hidden="true">···</span> : <span className="s16-chg os-t-caption">{" "}</span>}
    </Link>
  );
}

function Scale({ value }: { value: number }): ReactElement {
  const step = fearStep(value);
  return (
    <span className="s16-scale" aria-hidden="true" data-testid="s16-global-feargreed-scale">
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} className={i === step ? "s16-scale__step is-on" : "s16-scale__step"} />
      ))}
      <span className="s16-scale__marker" style={{ insetInlineStart: `${value}%` }} />
    </span>
  );
}

function Global({ metrics }: { metrics: GlobalMetrics }): ReactElement {
  return (
    <>
      <div className="s16-cell s16-cell--global" data-testid="s16-global-cap">
        <span className="s16-sym os-t-caption os-muted">Market cap</span>
        <span className="s16-val os-t-figure">
          <Explain term={shortMoney(metrics.marketCapUsd)} title="Market cap">
            {fullMoney(metrics.marketCapUsd)}
          </Explain>
        </span>
      </div>
      <div className="s16-cell s16-cell--global" data-testid="s16-global-dominance">
        <span className="s16-sym os-t-caption os-muted">BTC dominance</span>
        <span className="s16-val os-t-figure">{shareText(metrics.btcDominancePct)}</span>
      </div>
      {metrics.fearGreed !== undefined ? (
        <div className="s16-cell s16-cell--global s16-cell--scale" data-testid="s16-global-feargreed">
          <span className="s16-sym os-t-caption os-muted">Fear and greed</span>
          <span className="s16-val os-t-figure">{fearText(metrics.fearGreed)}</span>
          <Scale value={metrics.fearGreed} />
        </div>
      ) : null}
    </>
  );
}

const STAND_IN_ASSETS: HeldAsset[] = [
  { mint: "stand-in-0", symbol: "SOL", decimals: 9, valueUsd: "0", stable: false },
  { mint: "stand-in-1", symbol: "USDC", decimals: 6, valueUsd: "0", stable: true },
  { mint: "stand-in-2", symbol: "BTC", decimals: 8, valueUsd: "0", stable: false },
];

/** The real cells with their words drawn as bars: same height, nothing moves when data arrives. */
function SkeletonCells({ count, global }: { count: number; global?: boolean }): ReactElement {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={global ? "s16-cell s16-cell--global s16-sk" : "s16-cell s16-sk"} aria-hidden="true">
          <span className={global ? "s16-sym os-t-caption" : "s16-sym os-t-label"}>{global ? "Market cap" : (STAND_IN_ASSETS[i]?.symbol ?? "SOL")}</span>
          <span className="s16-val os-t-figure">
            {global && i === 0 ? (
              <button type="button" className="os-term" tabIndex={-1} disabled>
                $0.00
              </button>
            ) : (
              "$0.00"
            )}
          </span>
          {global ? null : <span className="s16-chg os-t-caption">+0.0%</span>}
        </div>
      ))}
    </>
  );
}

export function ErrorLine({ onRetry, testId, error, retrying = false }: { onRetry: () => void; testId: string; error?: unknown; retrying?: boolean }): ReactElement {
  return (
    <div className="s16-state s16-state--error" role="alert" data-testid={testId}>
      <p className="os-t-body"><ReadErrorText error={error} retrying={retrying} fallback={retrying ? "Could not read the market. Reading again in a few seconds." : "Could not read the market."} /></p>
      <Button small onClick={onRetry} testId={`${testId}-retry`}>
        Try again
      </Button>
    </div>
  );
}

function Pegs({ held, prices, now }: { now: number; held: HeldAsset[]; prices: Record<string, Reading<Exact>> }): ReactElement | null {
  const rows = held.flatMap((a) => (a.stable && prices[a.mint] && !isOld(prices[a.mint]!, now) ? [{ asset: a, price: prices[a.mint]!.value }] : []));
  if (rows.length === 0) return null;
  return (
    <ul className="s16-pegs">
      {rows.map(({ asset, price }) => {
        const p = peg(price);
        return (
          <li key={asset.mint} className={p.inside ? "s16-peg" : "s16-peg s16-peg--off"} data-testid={`s16-peg-${asset.symbol}`}>
            <span className="os-t-body">
              {asset.symbol} <span className="s16-peg__price">{p.text}</span>
            </span>
            {p.inside ? (
              <span className="s16-peg__mark s16-peg__mark--ok os-t-label" role="img" aria-label="Within 0.5% of one dollar">
                <Glyph name="check" />
              </span>
            ) : (
              <span className="s16-peg__mark os-t-label">
                <Glyph name="bang" />
                Off peg
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The strip as drawn from a state; the page and the overview both use it. */
export function StripView({ market, multisig, now }: { market: MarketState; multisig: string; now: UnixMs }): ReactElement | null {
  if (market.status === "empty") return null;
  const loading = market.status === "loading";
  const readings = market.held.slice(0, 4).flatMap((a) => (market.prices[a.mint] ? [market.prices[a.mint]!] : []));
  const old = summaryReading(readings, now);
  const coingecko = readings.some((r) => r.source === "coingecko");
  return (
    <section className="s16-strip-section" data-testid="s16" aria-labelledby="s16-title" aria-busy={loading || undefined}>
      <SectionHead title="Top holdings" id="s16-title" action={old && !loading ? <ReadingChip reading={old} now={now} testId="s16-chip" /> : null} />
      {market.status === "error" ? (<>
        <ErrorLine onRetry={market.retry} testId="s16-error" error={market.error} />
        {/* A failed squadron read does not erase independently sourced figures. */}
        {market.global ? <div className="s16-strip"><div className="s16-globals"><Global metrics={market.global} /></div></div> : null}
      </>) : (
        <>
          {market.refetchFailed ? <ErrorLine onRetry={market.retry} testId="s16-error" error={market.error} /> : null}
          {market.waiting ? <ErrorLine onRetry={market.retry} testId="s16-wait" error={market.waiting.error} retrying /> : null}
          <div className="s16-strip" data-testid="s16-strip">
            <div className="s16-cells">
              {loading ? (
                <SkeletonCells count={STAND_IN_ASSETS.length} />
              ) : (
                market.held.slice(0, 4).map((a) => <AssetCell now={now} key={a.mint} asset={a} reading={market.prices[a.mint]} href={assetHref(multisig, assetRoute(a))} />)
              )}
            </div>
            <div className="s16-globals">
              {market.global ? <Global metrics={market.global} /> : market.globalLoading || loading ? <SkeletonCells count={3} global /> : null}
            </div>
          </div>
          <div className="s16-foot">
            {loading ? null : <Pegs now={now} held={market.held} prices={market.prices} />}
            {!loading && market.global && <span className="os-t-caption os-muted">Global figures · {chipText({ source: "cmc", observedAt: market.global.observedAt, stale: false }, now)}</span>}
          </div>
          {coingecko ? <Attribution testId="s16-attribution" /> : null}
        </>
      )}
    </section>
  );
}

/**
 * The strip for S05 Overview: it reads for itself and draws nothing when there is no market data.
 * The overview adds it between its metric grid and "Needs you" (change request to WEB-04).
 */
export function MarketStrip({ multisig }: { multisig: string }): ReactElement | null {
  const now = useNow();
  const market = useMarket(multisig, now);
  return <StripView market={market} multisig={multisig} now={now} />;
}
