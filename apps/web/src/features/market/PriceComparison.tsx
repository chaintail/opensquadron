import type { ReactElement } from "react";
import type { AssetRef } from "@opensquadron/contracts";
import { age, Glyph } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { assetName, basisPoints, millis, NAMES } from "../../data/market/prices.ts";
import type { PriceCheck, Quote } from "../../data/market/prices.ts";
import type { PriceChecks } from "../../data/market/PriceSource.tsx";
import { Attribution } from "./parts.tsx";
import { priceText } from "./model.ts";
import "./comparison.css";

type Asset = Pick<AssetRef, "mint" | "decimals">;
interface Line { asset: Asset; check: PriceCheck }
interface Props {
  checks: PriceChecks;
  assets: readonly Asset[];
  now: number;
}

const rowOrder = { gap: 0, stale: 1, missing: 2, single: 3, compared: 4 } as const;
function lines({ assets, checks }: Props): Line[] {
  const unique = new Map(assets.map((asset) => [asset.mint, asset]));
  return [...unique.values()].flatMap((asset) => {
    const check = checks.byMint[asset.mint];
    return check ? [{ asset, check }] : [];
  }).sort((a, b) => rowOrder[a.check.status] - rowOrder[b.check.status]);
}

function source(q: Quote, check: PriceCheck): string {
  return check.oracle === q ? "Pyth on-chain" : NAMES[q.source];
}

function when(q: Quote, now: number): string {
  if (q.observedAt > now || (q.sourceAt ?? 0) > now) return "Invalid time";
  return age(now - millis(q)) + (q.stale ? " old" : " ago");
}

function summary(check: PriceCheck, compact = false): string {
  switch (check.status) {
    case "compared": return `${basisPoints(check.bps!)} apart`;
    case "gap": return compact ? `prices differ by ${basisPoints(check.bps!)}` : `${basisPoints(check.bps!)} gap`;
    case "single": return "One source";
    case "stale": return compact ? "prices are out of date" : "Out of date";
    case "missing": return compact ? "has no price" : "No price";
  }
}

function Explanation({ check }: { check: PriceCheck }) {
  const { status, reference, limitBps } = check;
  if (status === "missing" || status === "stale") return <>Refresh or check the current price independently before signing.</>;
  if (status === "single") return <>Confirm the price independently before signing. A second current source is needed to compare.</>;
  return <>
    {status === "gap" && <>Above the {basisPoints(limitBps)} alert level. Check the price and minimum received before signing. </>}
    The gap is the difference between the highest and lowest current prices as a share of the {source(reference!, check)} price, rounded up to 0.01%.
  </>;
}

function Disclosure({ check, now, href }: { check: PriceCheck; now: number; href?: string | undefined }) {
  const absent = [
    !check.fresh.some(q => q.source === "coingecko") && "CoinGecko",
    !check.fresh.some(q => q.source === "cmc") && "CoinMarketCap",
    !check.fresh.some(q => q.source === "chain" || q === check.oracle) && "on-chain",
  ].filter(Boolean);
  return (
    <div className="price-info os-t-body-small" data-testid={"price-info-" + check.mint}>
      {check.readings.length > 0 && <dl className="price-quotes">
        {check.readings.map((q) => (
          <div key={q.source} className="price-quote" data-old={q.stale || undefined}>
            <dt>{source(q, check)}</dt>
            <dd><span className="price-number">${q.value}</span>
              <span className="os-t-caption">{when(q, now)}{q.stale ? " · excluded" : ""}</span></dd>
          </div>
        ))}
      </dl>}
      <p><Explanation check={check} /></p>
      {check.referenceIsFallback && <p>The comparison uses a fallback. It does not change the vault value or transaction.</p>}
      {check.invalid && <p className="price-attention">Some source data could not be verified.</p>}
      {absent.length > 0 && <p className="os-t-caption">No current price · {absent.join(", ")}</p>}
      {check.mint !== "SOL" && <p className="price-address os-t-caption">Mint <bdi>{check.mint}</bdi></p>}
      {href && <Link className="price-link os-t-label" to={href}>{href.endsWith("/market") ? "View market" : "Market details"}</Link>}
    </div>
  );
}

const usesGecko = (rows: Line[]) => rows.some(({ check }) => check.readings.some(q => q.source === "coingecko"));

/** A single, expandable warning for a compact position in a portfolio summary. */
export function PriceNotice(props: Props & { multisig: string; gapsOnly?: boolean }): ReactElement | null {
  const { checks, now, multisig, gapsOnly } = props;
  const [first] = lines(props);
  if (!first || (first.check.status !== "gap" && (gapsOnly || checks.running || rowOrder[first.check.status] > 2))) return null;
  const { asset, check } = first;
  return (
    <details key={asset.mint} className="price-warning" data-testid="price-warning">
      <summary className="price-summary os-t-label">
        <Glyph name="bang" /><span>{assetName(asset)} {summary(check, true)}</span><span aria-hidden="true" className="price-caret" />
      </summary>
      <Disclosure check={check} now={now} href={`/s/${encodeURIComponent(multisig)}/market`} />
      {usesGecko([first]) && <Attribution testId="price-warning-credit" />}
    </details>
  );
}

function Coverage({ rows, checks, now }: { rows: Line[]; checks: PriceChecks; now: number }) {
  const { hosted, oracle, omitted, retryAt } = checks;
  const waiting = Math.ceil((retryAt - now) / 1000);
  const hasHosted = rows.some(({ check }) => check.fresh.some(q => q.source === "cmc" || q.source === "coingecko"));
  const hints = [
    hosted === "off" && !hasHosted && "To compare CoinGecko and CoinMarketCap, connect a market server in Settings.",
    hosted === "unavailable" && "The market server didn’t return comparison prices. Check the server in Settings or try again.",
    hosted === "limited" && (waiting > 0 ? `Server rate limit. Try again in ${waiting} s.` : "Server rate limit. Try again."),
    oracle === "mismatch" && "The Solana endpoints disagree. Check both endpoints in Settings before signing.",
    (oracle === "unavailable" || oracle === "limited") && "Couldn’t verify on-chain prices. Check the Solana endpoints or try again.",
    omitted > 0 && `The additional sources cover up to 50 assets. ${omitted} omitted.`,
  ].filter(Boolean);
  return hints.length > 0 ? <p className="price-footnote os-t-caption" role="status">{hints.join(" ")}</p> : null;
}

/** Sorted by urgency. An expanded gap shows the actual prices, provider identities and observation ages. */
export function PriceComparison(props: Props & {
  onRefresh?: () => void;
  hrefFor?: (mint: string) => string;
  expand?: boolean;
  credited?: boolean;
}) {
  const { checks, now, onRefresh, expand, hrefFor, credited } = props;
  const rows = lines(props);
  const compared = rows.filter(({ check }) => check.fresh.length >= 2).length;
  if (!rows.length) return null;
  return (
    <section className="price-comparison" aria-label="Price comparison" data-testid="price-checks">
      <div className="price-bar">
        <div>
          <h2 className="os-t-heading">Compare prices</h2>
          <p className="os-t-body-small" role="status">{checks.running ? "Checking sources…" :
            rows.length === 1 ? `${rows[0]!.check.fresh.length} current ${rows[0]!.check.fresh.length === 1 ? "source" : "sources"}`
              : `${compared} of ${rows.length} assets have multiple current prices`}</p>
        </div>
        {onRefresh && <button className="price-link os-t-label" type="button" onClick={onRefresh}
          disabled={checks.running || now < checks.retryAt}>Refresh</button>}
      </div>
      {rows.map(({ asset, check }, index) => {
        const q = check.reference;
        const warning = ["gap", "missing", "stale"].includes(check.status) || check.invalid;
        return (
          <details key={asset.mint} className="price-detail" open={expand || (index === 0 && check.status === "gap")}
            data-testid={"price-check-" + asset.mint} data-status={check.status}>
            <summary className="price-summary">
              <span className="os-t-label">{assetName(asset)}</span>
              <span className="price-selected os-t-body-small">
                {q && <><span className="price-number">{priceText(q.value)}</span>
                  <span className="os-t-caption">{source(q, check)} · {when(q, now)}</span></>}
              </span>
              <span className={"price-status os-t-label" + (warning ? " price-attention" : "")}>
                {warning && <Glyph name="bang" />}{summary(check)}
              </span>
              <span aria-hidden="true" className="price-caret" />
            </summary>
            <Disclosure check={check} now={now} href={hrefFor?.(asset.mint)} />
          </details>
        );
      })}
      <Coverage rows={rows} checks={checks} now={now} />
      {!credited && usesGecko(rows) && <Attribution testId="s16-comparison-credit" />}
    </section>
  );
}
