/**
 * S21 Risk: how exposed the treasury is, how long it lasts, and what a market move would do.
 *
 * Reads only through the data hooks. The metric row, the exposure rows and the tables render from the
 * same components while loading (words hidden), and keep their values with a notice when a later read
 * fails. The stress table is the report's own rows.
 */
import { useMemo } from "react";
import type { RiskReport } from "@opensquadron/contracts";
import { KitStyles, clock, shortKey } from "@opensquadron/ui-web";
import { useBalances, usePrices, useRisk, useVenueMarkets } from "../../data/api/index.ts";
import { useParams } from "../../app/index.ts";
import { Concentration, ErrorRow, Exposure, Margin, Metrics, OldTag, Stress, useDesktop, useNow } from "./parts.tsx";
import { concentrationRows, exposureRows, highConcentration, isOld, links, metrics, stressRows } from "./model.ts";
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
  const prices = usePrices({ mints: ["SOL"] });
  const markets = useVenueMarkets();
  const desktop = useDesktop();
  const now = useNow(15_000);

  const data = risk.data;
  const report = data ?? SKELETON;
  const loading = !data;
  const { spend, save } = useSpend(multisig, data?.monthlySpendUsd);

  const symbols = useMemo(() => new Map((balances.data ?? []).map((b) => [b.asset.mint, b.asset.symbol ?? shortKey(b.asset.mint)] as const)), [balances.data]);
  // An asset can be hedged when some venue lists a perpetual market for it.
  const hedgeable = useMemo(() => new Set((markets.data ?? []).filter((m) => m.active).map((m) => m.symbol)), [markets.data]);
  const solPrice = prices.data?.SOL?.value ?? null;

  const metricModel = useMemo(() => metrics(report, loading ? undefined : spend), [report, loading, spend]);
  const exposure = useMemo(() => exposureRows(report.exposure, hedgeable, solPrice, report.navUsd), [report.exposure, hedgeable, solPrice, report.navUsd]);
  const concentration = useMemo(() => concentrationRows(report, symbols), [report, symbols]);
  const review = useMemo(() => (loading ? [] : highConcentration(report, hedgeable, symbols)), [loading, report, hedgeable, symbols]);
  const stress = useMemo(() => stressRows(report), [report]);

  const retry = () => {
    void risk.refetch();
  };
  const failed = risk.isError;
  const old = data ? isOld(data.observedAt, now) : false;
  const notice = failed ? <ErrorRow at={data ? clock(data.observedAt, now) : null} onRetry={retry} error={risk.error} /> : null;

  return (
    <div className="s21" data-testid="s21">
      <KitStyles />
      <header className="s21-head">
        <h1 className="os-t-title s21-title">{W.title}</h1>
        {data && old && !failed ? <OldTag observedAt={data.observedAt} now={now} /> : null}
      </header>
      {notice}

      <Metrics model={metricModel} skeleton={loading} spend={{ save }} />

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
    </div>
  );
}
