/**
 * S05 Overview: what the treasury is worth now, and what waits for you.
 *
 * Reads only through the data hooks. The hero, the strips and the metric grid render from the
 * same components while loading (words hidden), with cached values after a failed read, and
 * with a source chip on every market value.
 */
import { useEffect, useMemo, useState } from "react";
import type { Exact, Reading, SquadronOverview } from "@opensquadron/contracts";
import { KitStyles, clock } from "@opensquadron/ui-web";
import { useHealth, useOverview, usePositions, usePrices, useProposals } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { readFailure, useIdentity, useParams } from "../../app/index.ts";
import { confirmPendingSquadron, pendingSquadronOf } from "../squadrons/book.ts";
import { useBook } from "../squadrons/useBook.ts";
import { STRIPS_PHONE, classifyOverviewReads, hero, links, metrics, needs, positionRows, vaultRows } from "./model.ts";
import type { HeroModel, MetricsModel, Viewer } from "./model.ts";
import { ErrorRow, Hero, Metrics, NeedsYou, Positions, VaultSheet, useNow } from "./parts.tsx";

/** Stand-in figures for the skeleton: the same lines the data fills. */
const SKELETON_HERO: HeroModel = {
  navUsd: "0",
  day: { dir: 0, pct: "+0.00%", usd: "+$0.00 today" },
  solPrice: "SOL $0.00",
  priceReading: null,
  allocation: [
    { key: "a", label: "USDC", valueUsd: "3", share: "0.0%", pattern: "solid" },
    { key: "b", label: "SOL", valueUsd: "1", share: "0.0%", pattern: "hatch" },
  ],
  allocationLabel: "",
};
const SKELETON_METRICS: MetricsModel = {
  reserves: { value: "$0.00", caption: "USDC in vaults" },
  runway: { value: "0.0 months", caption: "at $0.00 a month" },
  netSol: { value: "0.0000 SOL", caption: "0% of NAV" },
  threshold: { value: "0 of 0", caption: "0 signers" },
};

/** Opens the shell's identity dialog, where a wallet connects. */
function openIdentity(): void {
  document.querySelector<HTMLElement>('[data-testid="identity-button"]')?.click();
}

export function Overview() {
  const { multisig = "" } = useParams();
  const { identity, canSign } = useIdentity();
  const viewer: Viewer = { key: identity.mode === "none" ? null : identity.key, canSign };
  const [vault, setVault] = useState<number | null>(null);
  const [sheet, setSheet] = useState(false);
  const now = useNow(15_000);

  const overview = useOverview({ multisig });
  const proposals = useProposals({ multisig });
  const health = useHealth({ multisig });
  const positions = usePositions({ multisig });
  const prices = usePrices({ mints: ["SOL"] });
  const { book, change } = useBook();
  const pendingCreated = pendingSquadronOf(book, multisig) !== null;

  const ov: SquadronOverview | undefined = overview.data;
  useEffect(() => {
    if (ov && pendingCreated) change((b) => confirmPendingSquadron(b, multisig));
  }, [ov, pendingCreated, change, multisig]);
  const sol: Reading<Exact> | null = prices.data?.SOL ?? ov?.balances.find((b) => b.asset.mint === "SOL")?.price ?? null;

  const heroModel = useMemo(() => (ov ? hero(ov, sol, vault) : null), [ov, sol, vault]);
  const metricModel = useMemo(() => (ov ? metrics(ov, ov.snapshot, sol, multisig) : null), [ov, sol, multisig]);
  const { key: viewerKey } = viewer;
  const needsModel = useMemo(
    () => (ov && proposals.data ? needs(proposals.data, health.data ?? [], ov.snapshot, { key: viewerKey, canSign }, now) : null),
    [ov, proposals.data, health.data, viewerKey, canSign, now],
  );
  const posRows = useMemo(() => (positions.data ? positionRows(positions.data) : null), [positions.data]);

  // A rate-limited read waiting for its automatic retry shows the error row with the wait.
  const overviewFailure = readFailure(overview);
  const proposalsFailure = readFailure(proposals);
  const readState = classifyOverviewReads({
    overview: { hasData: Boolean(ov), isError: overviewFailure.failed, error: overviewFailure.error },
    proposals: { hasData: Boolean(proposals.data), isError: proposalsFailure.failed, error: proposalsFailure.error },
    health: { hasData: Boolean(health.data), isError: health.isError, error: health.error },
    positions: { hasData: Boolean(positions.data), isPending: positions.isPending, isError: positions.isError, error: positions.error },
    pendingCreated,
  });
  useBehindRecheck(readState.autoRecheck, () => {
    const jobs: Promise<unknown>[] = [];
    if (readState.overviewBehind) jobs.push(overview.refetch());
    if (readState.proposalsBehind) jobs.push(proposals.refetch());
    if (readState.healthBehind) jobs.push(health.refetch());
    if (readState.positionsBehind) jobs.push(positions.refetch());
    return Promise.all(jobs);
  });
  const retry = () => {
    for (const q of [overview, proposals, health, positions, prices]) if (q.isError) void q.refetch();
  };
  const at = ov ? clock(ov.observedAt, Date.now()) : null;
  const shownFailure = readState.overviewError ? overviewFailure : proposalsFailure;
  const errorRow = readState.overviewError || readState.proposalsError
    ? <ErrorRow at={at} onRetry={retry} error={shownFailure.error} retrying={shownFailure.retrying} />
    : null;

  const vaultLabel = vault === null ? "All vaults" : `Vault ${vault}`;
  const voters = ov ? ov.snapshot.members.filter((m) => m.vote).length : 2;
  const loading = !ov;
  const needsLoading = !needsModel && readState.needsLoading;

  return (
    <div className="s05" data-testid="s05">
      <KitStyles />
      <h1 className="os-sr">Overview</h1>

      <div className="s05-grid" data-phone-strips={STRIPS_PHONE}>
        <div className="s05-cover">
          <Hero model={heroModel ?? SKELETON_HERO} vaultLabel={vaultLabel} onVault={() => setSheet(true)} skeleton={loading} />
          {readState.overviewError ? <div className="s05-cover__error">{errorRow}</div> : null}
          <Metrics model={metricModel ?? SKELETON_METRICS} skeleton={loading} />
        </div>

        <NeedsYou
          model={needsModel}
          proposalsHref={links.proposals(multisig)}
          skeleton={needsLoading}
          onConnect={openIdentity}
          error={!readState.overviewError && readState.proposalsError ? errorRow : undefined}
        />

        <Positions rows={posRows} voters={voters} href={links.positions(multisig)} skeleton={readState.positionsLoading} />
      </div>

      {ov ? (
        <VaultSheet
          open={sheet}
          onClose={() => setSheet(false)}
          vaults={vaultRows(ov)}
          total={ov.navUsd}
          selected={vault}
          onSelect={setVault}
        />
      ) : null}
    </div>
  );
}
