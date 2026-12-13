/**
 * S16, market stats of one asset (docs/design/screens/cut23/S16-market.md, "Market stats").
 *
 * Design intent: a signer checks what the market says about one held asset: its price from which
 * provider and how old, how it moved today, where it trades. Targets: the first value at most 0.40
 * of the window height on desktop and 0.45 on a phone, values right-aligned on one line, no filled
 * button. Market cap and 24 hour volume are not here: no hook serves them yet (README.md).
 */
import type { ReactElement, ReactNode } from "react";
import type { Exact, PoolLiquidity, Reading, UnixMs } from "@opensquadron/contracts";
import { compare, divide, multiply, subtract } from "@opensquadron/risk";
import { LiveValue, SectionHead, percent, shortKey } from "@opensquadron/ui-web";
import { positive, quote } from "../../data/market/prices.ts";
import { usePools, usePriceHistory, usePrices } from "../../data/api/index.ts";
import { ROUND, WRAPPED_SOL, dayChange, fullMoney, summaryReading, priceText, shortMoney } from "./model.ts";
import type { HeldAsset } from "./model.ts";
import { Attribution, ReadingChip } from "./parts.tsx";
import { ErrorLine } from "./Strip.tsx";

/** Names for the pair of a pool: the held assets, wrapped SOL as SOL, any other mint by its short key. */
function symbolOf(mint: string, known: readonly HeldAsset[]): string {
  if (mint === WRAPPED_SOL) return "SOL";
  return known.find((a) => a.mint === mint)?.symbol ?? shortKey(mint);
}

function Row({ label, testId, children }: { label: string; testId?: string; children: ReactNode }): ReactElement {
  return (
    <div className="s16-row" data-testid={testId}>
      <dt className="s16-row__label os-t-body os-muted">{label}</dt>
      <dd className="s16-row__value os-t-body">{children}</dd>
    </div>
  );
}

function PoolRow({ pool, known, now }: { pool: PoolLiquidity; known: readonly HeldAsset[]; now: UnixMs }): ReactElement {
  return (
    <li className="s16-pool" data-testid={`s16-pool-${pool.pool}`}>
      <span className="s16-pool__dex os-t-label">{pool.dex}</span>
      <span className="s16-pool__pair os-t-caption os-faint">
        {symbolOf(pool.baseMint, known)}/{symbolOf(pool.quoteMint, known)}
      </span>
      <span className="s16-pool__fig os-t-mono-small">
        <span className="os-faint">Reserve</span> {shortMoney(pool.reserveUsd)}
      </span>
      <span className="s16-pool__fig os-t-mono-small">
        <span className="os-faint">Volume 24 h</span> {shortMoney(pool.volume24hUsd)}
      </span>
      <ReadingChip reading={{ source: pool.source, observedAt: pool.observedAt, stale: false }} now={now} />
    </li>
  );
}

/** The gap between what the holding is marked at and what a sale through the pools would fetch. */
function liquidityGap(mark: Exact, liquidity: Exact): string | null {
  if (compare(mark, "0") <= 0) return null;
  const gap = divide(multiply(subtract(liquidity, mark), "100"), mark, { places: 1, rounding: ROUND });
  return percent(gap, 1, ROUND, "always");
}

export function AssetMarketStats({ asset, known, now, title = "Market", batch }: { batch?: Record<string, Reading<Exact>>; asset: HeldAsset; known: readonly HeldAsset[]; now: UnixMs; title?: string }): ReactElement {
  const prices = usePrices({ mints: [asset.mint] }, { enabled: !batch });
  const history = usePriceHistory({ mint: asset.mint, range: "1D" });
  const mint = asset.mint === "SOL" ? WRAPPED_SOL : asset.mint;
  const pools = usePools({ mint });

  const reading: Reading<Exact> | undefined = quote((batch ?? prices.data)?.[asset.mint]) ?? undefined;
  const change = history.data ? dayChange(history.data, now) : null;
  const top = (pools.data ?? [])
    .filter((p) => p.baseMint !== p.quoteMint && [p.baseMint, p.quoteMint].includes(mint)
      && positive(p.reserveUsd) && (p.volume24hUsd === "0" || positive(p.volume24hUsd)))
    .sort((a, b) => compare(b.reserveUsd, a.reserveUsd)).slice(0, 3);
  const gap = asset.valueUsd !== undefined && asset.liquidityUsd !== undefined ? liquidityGap(asset.valueUsd, asset.liquidityUsd) : null;
  const shown: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">[] = [...(reading ? [reading] : []), ...top.map((p) => ({ source: p.source, observedAt: p.observedAt, stale: false }))];
  const old = summaryReading(shown, now);
  const coingecko = shown.some((r) => r.source === "coingecko");
  const waiting = !batch && prices.isPending && !prices.isError;
  const failed = !batch && prices.isError && !prices.data;

  return (
    <section className="s16-stats" data-testid="s16-stats" aria-labelledby={`s16-stats-${asset.symbol}`} aria-busy={waiting || undefined}>
      <SectionHead title={title} id={`s16-stats-${asset.symbol}`} action={old && !waiting ? <ReadingChip reading={old} now={now} /> : null} />
      {failed ? (
        <ErrorLine onRetry={() => void prices.refetch()} testId="s16-stats-error" error={prices.error} />
      ) : (
        <dl className={waiting ? "s16-rows s16-sk" : "s16-rows"}>
          <Row label="Price" testId={reading ? `s16-stats-price-${reading.source}` : "s16-stats-price"}>
            {reading ? (
              <>
                <LiveValue value={reading.value}>{priceText(reading.value)}</LiveValue>
                <ReadingChip reading={reading} now={now} />
              </>
            ) : waiting ? (
              <>
                <span aria-hidden="true">···</span>
                <span className="os-src" aria-hidden="true">···</span>
              </>
            ) : (
              <span className="os-faint">No price</span>
            )}
          </Row>
          <Row label="Day change" testId="s16-stats-change">
            {change ? <span className={change.dir > 0 ? "s16-up" : change.dir < 0 ? "s16-down" : undefined}>{change.text}</span> : history.isPending ? <span>Loading…</span> : <span className="os-muted">Unavailable</span>}
          </Row>
          {asset.valueUsd !== undefined && asset.liquidityUsd !== undefined ? (
            <Row label="Mark value" testId="s16-stats-mark-value">
              {fullMoney(asset.valueUsd)}
            </Row>
          ) : null}
          {asset.liquidityUsd !== undefined ? (
            <Row label="Liquidity value" testId="s16-stats-liquidity-value">
              {fullMoney(asset.liquidityUsd)}
              {gap ? <span className="s16-down">{gap}</span> : null}
            </Row>
          ) : null}
        </dl>
      )}
      {(pools.isError || history.isError) && (
        <div className="price-retry os-t-caption">
          <span>{pools.isError && history.isError ? "History and pools unavailable." : pools.isError ? "Pools unavailable." : "History unavailable."}</span>
          <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={() => {
            if (pools.isError) void pools.refetch();
            if (history.isError) void history.refetch();
          }}>Try again</button>
        </div>
      )}
      {top.length > 0 ? (
        <div className="s16-pools" data-testid="s16-stats-pools">
          <h3 className="s16-pools__head os-t-placard">Pools</h3>
          <ul className="s16-pools__list">
            {top.map((p) => (
              <PoolRow key={p.pool} pool={p} known={known} now={now} />
            ))}
          </ul>
        </div>
      ) : null}
      {coingecko ? <Attribution testId="s16-stats-attribution" /> : null}
    </section>
  );
}

/** The stats block drawn with stand-in words: same rows, same heights. */
export function StatsSkeleton(): ReactElement {
  return (
    <section className="s16-stats" aria-hidden="true" data-testid="s16-stats-loading">
      <SectionHead title="SOL" />
      <dl className="s16-rows s16-sk">
        <Row label="Price">
          <span aria-hidden="true">···</span>
          <span className="os-src" aria-hidden="true">···</span>
        </Row>
        <Row label="Day change">
          <span>Loading…</span>
        </Row>
      </dl>
    </section>
  );
}
