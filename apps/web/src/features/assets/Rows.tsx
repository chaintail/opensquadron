import { NBSP, Gauge, Glyph, LiveValue, Money, SourceChip, shortKey } from "@opensquadron/ui-web";
import type { UnixMs } from "@opensquadron/contracts";
import { Link } from "../../app/index.ts";
import { FRESH_MS, splitUnit } from "./model.ts";
import type { AssetRow, VenueRow } from "./model.ts";

/** A stand-in row keeps the height of a real one, so nothing moves when data arrives. */
export const STAND_IN_ASSET: AssetRow = {
  key: "stand-in",
  decimals: 9,
  symbol: "SOL",
  name: "Solana",
  amount: "0",
  sources: [],
  amountText: `0.0000${NBSP}SOL`,
  valueText: "$0.00",
  shareText: "0.0%",
  share: "0",
  priceText: "$0.00",
  reading: { value: "0", source: "pyth", observedAt: 0, stale: false },
};

function Logo({ symbol, unknown }: { symbol: string; unknown?: boolean }) {
  return (
    <span className="s06-logo os-t-label" aria-hidden="true">
      {unknown ? "?" : symbol.slice(0, 1)}
    </span>
  );
}

export function AssetRowView({ row, now, skeleton, onOpen }: { row: AssetRow; now: UnixMs; skeleton?: boolean; onOpen?: () => void }) {
  const amount = splitUnit(row.amountText);
  const id = `s06-row-${row.key}`;
  return (
    <li className={skeleton ? "s06-row is-skeleton" : "s06-row"} data-testid={skeleton ? undefined : id} data-unknown={skeleton || !row.unknown ? undefined : "true"}
      data-wide={row.amountText.length > 17 || row.valueText.length > 14 || undefined} aria-hidden={skeleton ? true : undefined}>
      {onOpen ? (
        <button type="button" className="s06-open" aria-haspopup="dialog" data-testid={`s06-open-${row.key}`}
          aria-label={`View ${row.symbol} details, ${row.amount} ${row.symbol}`} onClick={onOpen} />
      ) : null}
      <Logo symbol={row.symbol} unknown={row.unknown} />
      <div className="s06-id">
        <span className="s06-sym os-t-label">{row.symbol}<Glyph name="right" /></span>
        {row.name ? <span className="s06-name os-t-caption os-faint">{row.name}</span> : null}
      </div>
      <span className="s06-value os-t-value" data-testid={skeleton ? undefined : `${id}-value`}>
        {row.valueUsd === undefined ? row.valueText : <LiveValue value={row.valueUsd}>{row.valueText}</LiveValue>}
      </span>
      <div className="s06-detail">
        <span className="s06-amount os-t-body" data-testid={skeleton ? undefined : `${id}-amount`}>
          <span className="s06-amount__num">{amount.number}</span>
          {amount.unit ? <span className="s06-amount__unit">{`${NBSP}${amount.unit}`}</span> : null}
        </span>
        <span className="s06-price" data-testid={skeleton ? undefined : `${id}-price`}>
          {row.reading && row.priceText ? (
            <>
              <span className="s06-price__fig os-t-caption">{row.priceText}</span>
              <SourceChip reading={skeleton ? { ...row.reading, observedAt: now, sourceAt: now, stale: false } : row.reading} now={now} freshMs={FRESH_MS[row.reading.source]} />
            </>
          ) : (
            <span className="os-t-caption os-faint">No price</span>
          )}
        </span>
        <span className="s06-share">
          {row.share === undefined ? (
            <span className="os-t-mono-small os-faint">{row.shareText}</span>
          ) : (
            <Gauge value={row.share} label={`Share ${row.shareText}`} text={row.shareText} />
          )}
        </span>
      </div>
    </li>
  );
}

export function TotalRow({ text, testId, label = "Total" }: { text: string; testId?: string; label?: string }) {
  return (
    <li className="s06-total" data-testid={testId}>
      <span className="s06-total__label os-t-label">{label}</span>
      <span className="s06-total__value os-t-label">{text}</span>
    </li>
  );
}

export const STAND_IN_VENUE: VenueRow = {
  key: "stand-in",
  venue: "jupiter",
  name: "Jupiter Perps",
  account: "",
  equity: "0",
  equityText: "$0.00",
  pnl: "0",
  pnlText: "$0.00",
  pnlSign: 0,
};

export function VenueRowView({ row, href, testId, skeleton }: { row: VenueRow; href: string; testId: string; skeleton?: boolean }) {
  const body = (
    <>
      <div className="s06-vid">
        <span className="s06-vname os-t-label">{row.name}</span>
        <span className="s06-vkey os-t-mono-small os-faint">{shortKey(row.account)}</span>
      </div>
      <span className="s06-equity os-t-body">
        <span className="s06-lbl os-t-caption os-faint">{row.idle ? "Margin" : "Equity"}</span>
        <span className="s06-fig">{row.equityText}</span>
      </span>
      <span className="s06-pnl os-t-body">
        {row.idle ? (
          <span className="s06-lbl os-t-caption os-faint">No open positions</span>
        ) : (
          <>
            <span className="s06-lbl os-t-caption os-faint">Unrealised PnL</span>
            {row.pnl === undefined ? "—" : <Money value={row.pnl} rounding="halfEven" signed />}
          </>
        )}
      </span>
      <span className="s06-go" aria-hidden="true">
        <Glyph name="right" />
      </span>
    </>
  );
  if (skeleton) {
    return (
      <li className="s06-vrow is-skeleton" aria-hidden="true">
        {body}
      </li>
    );
  }
  return (
    <li className="s06-vli">
      <Link to={href} className="s06-vrow" data-testid={testId}>
        {body}
      </Link>
    </li>
  );
}
