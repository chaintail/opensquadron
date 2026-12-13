/** The balance read is independent of membership, proposal review and the receive address. */
import { useEffect, useMemo, useState } from "react";
import { Button, clock } from "@opensquadron/ui-web";
import { routes } from "../../app/discover.ts";
import { navigate, rateLimit, readWait, useLocation, useOpenIdentity, useParams, useSettings } from "../../app/index.ts";
import { useBalances, useHealth, useOverview, usePositions, useProposalHead, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { usePriceChecks } from "../../data/market/PriceSource.tsx";
import { PriceNotice } from "../market/PriceComparison.tsx";
import { ReceiveSheet } from "../assets/Receive.tsx";
import { useVaultReturn } from "../assets/vaultReturn.ts";
import { attributedHoldings, coverageLabel, covers, fundedSource, holdingAmounts, selectedVault, trackedVaults } from "./scope.ts";
import { useSpend } from "../risk/spend.ts";
import { confirmPendingSquadron, pendingSquadronOf } from "../squadrons/book.ts";
import { useBook } from "../squadrons/useBook.ts";
import { classifyOverviewReads, comparisonInputs, exposurePrice, hero, links, metrics, needs, positionRows, sources, vaultRows } from "./model.ts";
import { ErrorRow, Hero, HeroSkeleton, Metrics, NeedsYou, Positions, useNow, VaultSheet } from "./parts.tsx";
import { ResumeLinks, useCurrentViewer } from "./Resume.tsx";
import type { Viewer } from "./model.ts";

/** Update relative ages every minute and the queue exactly when an approved proposal unlocks. */
function useQueueTime({ data: proposals, firstPageAt, refetch, fetchStatus, isError }: ReturnType<typeof useProposalHead>) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let next = now + 60_000;
    for (const p of proposals ?? []) {
      if (p.status === "approved" && p.executableAt && p.executableAt > now) next = Math.min(next, p.executableAt);
    }
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [proposals, now]);
  // The badge checks every decision separately. A clock tick cannot clear a
  // locked simulation on this page. Re-read only the first window once the
  // lock expires, including after a suspended tab or an in-flight older read.
  useEffect(() => {
    if (fetchStatus !== "idle" || isError || !firstPageAt || !proposals) return;
    const through = Math.min(now, Date.now());
    if (proposals.some(p => p.status === "approved" && p.executableAt !== undefined &&
        p.executableAt > firstPageAt && p.executableAt <= through)) {
      void refetch({ cancelRefetch: false });
    }
  }, [proposals, firstPageAt, now, fetchStatus, isError, refetch]);
  return now;
}

function useReadings(multisig: string) {
  const overview = useOverview({ multisig });
  const squadron = useSquadron({ multisig });
  // A first window can already include older open decisions. Browsing and
  // revalidating earlier history belong to the proposal inbox.
  const proposals = useProposalHead({ multisig });
  const health = useHealth({ multisig });
  const positions = usePositions({ multisig });
  return { overview, proposals, health, positions, squadron };
}

export function Overview() {
  const { multisig = "" } = useParams();
  const { settings } = useSettings();
  const viewer = useCurrentViewer();
  // Keep shared reads in flight when a wallet connects. Reset the local selection and
  // close the address sheet on a wallet, squadron or network change.
  const queries = useReadings(multisig);
  const context = `${settings.network}:${multisig}:${viewer.key}:${viewer.canSign}`;
  return <Home key={context} context={context} multisig={multisig} queries={queries} viewer={viewer} />;
}

function Home({ multisig, context, queries, viewer }: { multisig: string; context: string; queries: ReturnType<typeof useReadings>; viewer: Viewer }) {
  const { key: viewerKey, canSign } = viewer;
  const openIdentity = useOpenIdentity();
  const { search, pathname, hash } = useLocation();
  const link = new URLSearchParams(search);
  const [sheet, setSheet] = useState<"vaults" | { address: string } | null>(null);
  const { overview, squadron, proposals, health, positions } = queries;
  const { book, change } = useBook();
  const pendingCreated = pendingSquadronOf(book, multisig) !== null;
  const projection = overview.data?.snapshot.multisig === multisig ? overview.data : undefined;
  const roster = squadron.data?.multisig === multisig ? squadron.data : undefined;
  const snapshot = projection && (!roster || projection.snapshot.slot > roster.slot) ? projection.snapshot : roster;
  const vaultSnapshot = roster ?? projection?.snapshot;
  const choices = useMemo(() => vaultSnapshot ? trackedVaults(vaultSnapshot) : [], [vaultSnapshot]);
  const pin = useVaultReturn("osOverviewVault", context, choices);
  const request = link.getAll("vault");
  const choice = selectedVault(request, choices);
  const invalid = choice.invalid || pin.selected === null ||
    (pin.selected !== undefined && String(pin.selected) !== request[0]);
  const current = invalid ? undefined : choice.current;
  const vault = current?.index ?? null;
  const matches = useMemo(() => projection && covers(projection, choices), [projection, choices]);
  const mismatch = Boolean(snapshot && !choices.length || overview.data && !matches || squadron.data && !roster);
  const ov = matches && !mismatch && !invalid ? projection : undefined;
  const choose = (index: number | null) => {
    const value = index ?? "all";
    if (!pin.choose(value)) return;
    link.set("vault", String(value));
    navigate(`${pathname}?${link}${hash}`, { replace: true });
  };
  const { spend } = useSpend(multisig, ov?.monthlySpendUsd);
  const now = useQueueTime(proposals);
  useEffect(() => {
    if (ov && pendingCreated) change((b) => confirmPendingSquadron(b, multisig));
  }, [ov, pendingCreated, change, multisig]);

  const priceTime = useNow(1_000);
  const summary = useMemo(() => ov ? hero(ov, choices.length === 1 ? null : vault, priceTime) : null, [ov, choices.length, vault, priceTime]);
  const allSources = useMemo(() => ov ? sources(ov.balances, priceTime) : [], [ov, priceTime]);
  const inputs = useMemo(() => comparisonInputs(ov?.balances ?? [], vault), [ov, vault]);
  const checks = usePriceChecks({ mints: inputs.mints, observed: inputs.observed, prices: inputs.prices, now: priceTime });
  const rate = exposurePrice(inputs.sol, inputs.sol && checks.byMint[inputs.sol.asset.mint], priceTime);
  const metricModel = ov && snapshot ? metrics(ov, snapshot, rate, multisig, spend) : null;
  const needsModel = useMemo(
    () => snapshot ? needs(proposals.data ?? [], health.data ?? [], snapshot, { key: viewerKey, canSign }, now) : null,
    [snapshot, proposals.data, health.data, viewerKey, canSign, now],
  );
  const myMembership = canSign ? snapshot?.members.find((m) => m.key === viewerKey) : undefined;
  const posRows = useMemo(() => {
    if (!positions.data || invalid || !choices.length) return null;
    const owners = new Set((current ? [current] : choices).map(v => v.address));
    return positionRows(positions.data.filter(p => owners.has(p.owner)));
  }, [positions.data, current, invalid, choices]);

  const labels = { overview: "treasury value", proposals: "proposals", health: "health checks", positions: "positions", squadron: "members" };
  const status = (key: keyof typeof queries) => {
    const q = queries[key];
    const failure = readWait(q);
    return { ...failure, key, hasData: q.data !== undefined, isError: failure.failed, isPending: q.isPending, paused: q.fetchStatus === "paused" };
  };
  const reads = {
    overview: status("overview"), proposals: status("proposals"), health: status("health"),
    positions: status("positions"), squadron: status("squadron"),
  };
  const state = classifyOverviewReads({ ...reads, pendingCreated });
  const behind = {
    overview: state.overviewBehind, proposals: state.proposalsBehind, health: state.healthBehind,
    positions: state.positionsBehind, squadron: state.squadronBehind,
  };
  const all = Object.values(reads);
  const waiting = all.filter((r) => behind[r.key]);
  const failed = all.filter((r) => !behind[r.key] && (r.failed || r.paused));
  const retry = () => {
    for (const { key } of failed) if (!queries[key].isFetching) void queries[key].refetch();
  };
  useBehindRecheck(state.autoRecheck, () => Promise.all(
    waiting.filter(({ key }) => !queries[key].isFetching).map(({ key }) => queries[key].refetch()),
  ));
  const unavailable = (r: typeof reads.overview) => !r.hasData && !behind[r.key] && (r.failed || r.paused);
  const queueFailed = unavailable(reads.proposals) || (!snapshot && unavailable(reads.squadron) && unavailable(reads.overview));
  const queueBusy = !queueFailed && (!snapshot || !proposals.data);
  const loading = !overview.data && !unavailable(reads.overview);
  // The healthy projection already reads every vault. Use the independent holdings
  // path only after the treasury read fails, without retrying a successful venue.
  const fallback = overview.isError && !overview.data && !state.overviewBehind && !invalid && choices.length > 0;
  const balances = useBalances({ multisig }, { enabled: fallback });
  const spot = useMemo(() => fallback && balances.data && attributedHoldings(balances.data, choices)
    ? balances.data : undefined, [fallback, balances.data, choices]);
  const amounts = useMemo(() => spot ? holdingAmounts(spot, vault) : undefined, [spot, vault]);
  const source = useMemo(() => fundedSource(ov?.balances ?? spot ?? [], vault), [ov, spot, vault]);
  const problem = failed.find(({ error }) => error && typeof error === "object" && "code" in error && error.code === "ENDPOINT_MISMATCH")
    ?? failed.find((r) => rateLimit(r.error)) ?? failed[0];
  const stale = failed.some((r) => r.hasData);
  const at = ov && reads.overview.failed ? clock(ov.observedAt, Date.now()) : null;
  const canRetry = failed.some(({ key, paused }) => !queries[key].isFetching && !paused);
  const cachedQueue = [reads.proposals, reads.squadron].some((r) => r.hasData && (r.failed || r.paused));
  const receiving = invalid ? undefined : current ?? choices[0];
  const receiveOpen = sheet !== null && sheet !== "vaults" && sheet.address === receiving?.address;
  const scope = coverageLabel(choices);
  const picker = choices.length > 1 || (invalid && choices.length > 0);
  const staleHoldings = balances.isError || balances.fetchStatus === "paused" || (balances.isStale && balances.isFetching);
  const statusView = mismatch ? (
    <div role="alert" data-testid="s05-scope-error">
      <p>We couldn’t match balances to the tracked vaults.</p>
      <Button small tone="line" disabled={overview.isFetching || squadron.isFetching}
        onClick={() => { void overview.refetch(); void squadron.refetch(); }}>Refresh vaults</Button>
    </div>
  ) : invalid ? (
    <p role="alert" data-testid="s05-selection-error">This vault isn’t available. Choose a tracked vault or find another one.</p>
  ) : loading ? (
    <p role="status" className="s05-nav os-t-heading" data-testid="s05-checking">Checking treasury value…</p>
  ) : (
    <div role="status" data-testid="s05-unavailable">
      <p className="os-t-heading">Treasury value unavailable</p>
      {spot ? (
        <p className="s05-note" data-testid="s05-holdings">
          {staleHoldings ? "Saved vault holdings" : "Vault holdings"} · {amounts || "No funds held here"}. Excludes venues.
        </p>
      ) : fallback ? (
        <p className="s05-note">{balances.isFetching ? "Checking vault holdings…" : "Vault holdings unavailable."}</p>
      ) : null}
      {fallback && !balances.isFetching && (!spot || staleHoldings) ? (
        <Button small tone="line" onClick={() => void balances.refetch()}>Refresh holdings</Button>
      ) : null}
    </div>
  );

  return (
    <div className="s05" data-testid="s05">
      <h1 className="os-sr">Overview</h1>
      {problem ? (
        <ErrorRow
          names={failed.map((r) => labels[r.key])}
          stale={stale}
          at={at}
          onRetry={canRetry ? retry : undefined}
          error={problem.error}
          retrying={problem.retrying}
          paused={problem.paused}
        />
      ) : null}
      {waiting.length > 0 ? (
        <p className="s05-wait os-t-body-small" role="status">
          {pendingCreated ? "Checking your new squadron." : "An endpoint is catching up."}
          {waiting.some((r) => r.hasData) ? " Showing saved data." : ""} Retrying automatically.
        </p>
      ) : null}
      <div className="s05-grid">
        <div className="s05-cover">
          {!snapshot && loading ? <HeroSkeleton /> : null}
          {snapshot ? (
            <Hero
              model={summary}
              multisig={multisig}
              vault={current}
              scope={scope}
              invalid={invalid}
              statusView={statusView}
              source={!invalid && myMembership?.initiate ? source : undefined}
              onVault={picker ? () => setSheet("vaults") : undefined}
              swapRegistered={routes.some((r) => r.path === "/s/:multisig/swap")}
              onReceive={receiving ? () => setSheet({ address: receiving.address }) : undefined}
              priceNotice={<PriceNotice assets={inputs.assets} checks={checks} now={priceTime} multisig={multisig} gapsOnly />}
              refresh={reads.overview.failed || reads.overview.paused ? undefined : () => { void overview.refetch(); void checks.refresh(); }}
              fetching={overview.isFetching}
            />
          ) : null}
          <ResumeLinks multisig={multisig} creator={canSign ? viewerKey : null} recent={proposals.data} />
          {metricModel && ov && summary ? (
            <Metrics
              model={metricModel}
              priced={summary.priced}
              readings={allSources}
              riskHref={links.risk(multisig)}
              scope={vault !== null && choices.length > 1 ? scope : undefined}
              hasExposure={ov.exposure.some((e) => e.asset === "SOL")}
            />
          ) : null}
          {posRows && posRows.length > 0 ? <Positions rows={posRows} href={links.positions(multisig)} /> : null}
        </div>
        {!queueFailed || needsModel?.strips.length ? (
          <NeedsYou
            model={needsModel}
            multisig={multisig}
            skeleton={queueBusy}
            connected={canSign}
            cached={cachedQueue}
            incomplete={proposals.data !== undefined && !proposals.checkedOpen}
            onConnect={openIdentity}
            uncertain={reads.proposals.failed || reads.health.failed || !health.data || reads.proposals.paused || reads.health.paused}
          />
        ) : null}
      </div>
      {picker && vaultSnapshot ? (
        <VaultSheet
          open={sheet === "vaults"}
          onClose={() => setSheet(null)}
          vaults={vaultRows(ov, vaultSnapshot)}
          readings={allSources}
          total={ov?.navUsd}
          selected={invalid ? undefined : vault}
          onSelect={choose}
        />
      ) : null}
      {receiving ? (
        <ReceiveSheet key={receiving.address} open={receiveOpen} vaults={choices} initial={receiving.index} onClose={() => setSheet(null)} />
      ) : null}
    </div>
  );
}
