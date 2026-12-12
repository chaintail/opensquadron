/**
 * S21 Risk: how exposed the treasury is, how long it lasts, and what a market move would do.
 *
 * Reads only through the data hooks. The metric row, the exposure rows and the tables render from the
 * same components while loading (words hidden), and keep their values with a notice when a later read
 * fails. The stress table is the report's own rows.
 */
import { useMemo } from "react";
import type { RiskReport } from "@opensquadron/contracts";
import { KitStyles, clock, compareExact } from "@opensquadron/ui-web";
import { useBalances, usePrices, useRisk, useVenueMarkets } from "../../data/api/index.ts";
import { usePriceChecks } from "../../data/market/PriceSource.tsx";
import { Link, useParams } from "../../app/index.ts";
import { PriceComparison, PriceNotice } from "../market/PriceComparison.tsx";
import { Concentration, ErrorRow, Exposure, Margin, Metrics, OldTag, Stress, useDesktop, useNow } from "./parts.tsx";
import { concentrationRows, exposureRows, highConcentration, isOld, links, metrics, solRate, stressRows, valuationCoverage } from "./model.ts";
import { useSpend } from "./spend.ts";
import { W } from "./words.ts";

/** Stand-in figures for the skeleton: the same boxes the data fills. */
const SKELETON: RiskReport = {
  navUsd: "0",
  liquidReservesUsd: "0",
  exposure: [{ asset: "SOL", spotUsd: "2", perpUsd: "-1", netUsd: "1", grossUsd: "3", navSharePct: "0" }],
  concentration: [
    { asset: "SOL", sharePct: "50" },
    { asset: "USDC", sharePct: "50" },
  ],
  leverage: "0",
  marginUsePct: "0",
  heldAtVenuesUsd: "0",
  stress: ["a", "b", "c", "d"].map((scenario) => ({ scenario, moves: { SOL: "0" }, navUsd: "0", changeUsd: "0", changePct: "0" })),
  observedAt: 0,
};

export function Risk() {
  const { multisig = "" } = useParams();
  const risk = useRisk({ multisig });
  const balances = useBalances({ multisig });
  const needsSol = !!risk.data?.exposure.some(line => line.asset === "SOL");
  const markets = useVenueMarkets();
  const desktop = useDesktop();
  const now = Math.max(useNow(1_000), Date.now());

  const data = risk.data;
  const report = data ?? SKELETON;
  const loading = !data;
  const { spend, save } = useSpend(multisig, data?.monthlySpendUsd);

  const { assets: held, observed, prices: holdings, symbols, missing, old: expired, valued } = valuationCoverage(balances.data ?? [], now);
  // Use the underlying balance price whenever possible. A position or a staked token can
  // create exposure even when there is no native SOL balance.
  const lookup = needsSol && !!balances.data && !symbols.has("SOL");
  const prices = usePrices({ mints: ["SOL"] }, { enabled: lookup });
  const assets = lookup ? [...held, { mint: "SOL", decimals: 9 }] : held;
  const primary = lookup ? { ...holdings, SOL: prices.data?.SOL } : holdings;
  const checks = usePriceChecks({ mints: assets.map(a => a.mint), observed, now, prices: primary });
  const failed = risk.isError;
  const old = data ? isOld(data.observedAt, now) : false;
  const unavailable = !!data && !!missing.size && !valued && !balances.isError && compareExact(data.navUsd, "0") === 0;
  // An asset can be hedged when some venue lists a perpetual market for it.
  const hedgeable = useMemo(() => new Set((markets.data ?? []).filter((m) => m.active).map((m) => m.symbol)), [markets.data]);
  const solPrice = !old && !failed && !balances.isError && !(lookup && prices.isError) && !expired.has("SOL") && !missing.has("SOL")
    ? solRate(primary.SOL, checks.byMint.SOL, now) : null;

  const metricModel = useMemo(() => metrics(report, loading ? undefined : spend), [report, loading, spend]);
  const exposure = useMemo(() => exposureRows(report.exposure, hedgeable, solPrice, report.navUsd), [report.exposure, hedgeable, solPrice, report.navUsd]);
  const concentration = useMemo(() => concentrationRows(report, symbols), [report, symbols]);
  const review = useMemo(() => (loading ? [] : highConcentration(report, hedgeable, symbols)), [loading, report, hedgeable, symbols]);
  const stress = useMemo(() => stressRows(report), [report]);

  const retry = () => {
    void risk.refetch();
    void balances.refetch();
    if (lookup) void prices.refetch();
    void checks.refresh();
  };
  const coverage = !data && !failed ? null
    : balances.isError ? (failed ? null : "Couldn’t check which holdings have prices.")
    : !data && missing.size ? "Some holdings have no usable price. Check the missing prices below."
    : unavailable ? "No dollar values available. Check prices before estimating risk."
    : missing.size ? `Partial valuation. ${missing.size === 1 ? "One asset has" : missing.size + " assets have"} unpriced balances excluded from totals.`
    : expired.size ? "Some prices are out of date. Refresh before relying on these estimates."
    : null;
  const notice = failed ? <ErrorRow at={data ? clock(data.observedAt, now) : null} onRetry={retry} error={risk.error} /> : null;

  return (
    <div className="s21" data-testid="s21">
      <KitStyles />
      <header className="s21-head">
        <h1 className="os-t-title s21-title">{W.title}</h1>
        {data && old && !failed ? <OldTag observedAt={data.observedAt} now={now} /> : null}
      </header>
      {notice}
      {coverage && (
        <div className="s21-coverage os-t-body-small" role="status" data-testid="s21-coverage">
          <p>{coverage}</p>
          <Link className="price-link os-t-label" to={`/s/${multisig}/assets`}>View assets</Link>
        </div>
      )}
      {data && <PriceNotice checks={checks} assets={assets} now={now} multisig={multisig} gapsOnly />}

      {!unavailable && <Metrics model={metricModel} skeleton={loading} spend={{ save }} />}

      {!unavailable && (
        <div className="s21-cols">
          <div className="s21-col s21-col--exposure">
            <Exposure rows={exposure} hedgeHref={(asset) => links.hedge(multisig, asset)} skeleton={loading} />
            <Concentration rows={concentration} skeleton={loading} review={review} />
          </div>
          <div className="s21-col s21-col--stress">
            <Margin leverage={metricModel.leverage} marginUsePct={report.marginUsePct} skeleton={loading} />
            <Stress rows={stress} desktop={desktop} skeleton={loading} />
          </div>
        </div>
      )}
      {(data || failed) && <PriceComparison checks={checks} assets={assets} now={now} onRefresh={retry} />}
    </div>
  );
}
