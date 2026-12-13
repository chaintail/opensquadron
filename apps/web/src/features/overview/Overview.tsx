/** The balance read is independent of membership, proposal review and the receive address. */
import { useEffect, useMemo, useState } from "react";
import type { ProposalView } from "@opensquadron/contracts";
import { clock } from "@opensquadron/ui-web";
import { routes } from "../../app/discover.ts";
import { rateLimit, readWait, useIdentity, useOpenIdentity, useParams, useSettings } from "../../app/index.ts";
import { useHealth, useOverview, usePositions, useProposals, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { usePriceChecks } from "../../data/market/PriceSource.tsx";
import { PriceNotice } from "../market/PriceComparison.tsx";
import { ReceiveSheet } from "../assets/Receive.tsx";
import { vaultOptions } from "../assets/model.ts";
import { useSpend } from "../risk/spend.ts";
import { confirmPendingSquadron, pendingSquadronOf } from "../squadrons/book.ts";
import { useBook } from "../squadrons/useBook.ts";
import { classifyOverviewReads, comparisonInputs, exposurePrice, hero, links, metrics, needs, positionRows, sources, vaultRows } from "./model.ts";
import { ErrorRow, Hero, HeroSkeleton, Metrics, NeedsYou, Positions, useNow, VaultSheet } from "./parts.tsx";
import { Resume } from "./Resume.tsx";

/** Update relative ages every minute and the queue exactly when an approved proposal unlocks. */
function useQueueTime(proposals: readonly ProposalView[] | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let next = now + 60_000;
    for (const p of proposals ?? []) {
      if (p.status === "approved" && p.executableAt && p.executableAt > now) next = Math.min(next, p.executableAt);
    }
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [proposals, now]);
  return now;
}

export function Overview() {
  const { multisig = "" } = useParams();
  const { settings } = useSettings();
  // Never transfer a chosen vault or an open address sheet to another account or network.
  return <Home key={`${settings.network}:${multisig}`} multisig={multisig} />;
}

function Home({ multisig }: { multisig: string }) {
  const { identity, canSign } = useIdentity();
  const viewerKey = identity.mode === "none" ? null : identity.key;
  const openIdentity = useOpenIdentity();
  const [selected, setSelected] = useState<number | null>(null);
  const [sheet, setSheet] = useState<"vaults" | "receive" | null>(null);
  const overview = useOverview({ multisig });
  const squadron = useSquadron({ multisig });
  const proposals = useProposals({ multisig });
  const health = useHealth({ multisig });
  const positions = usePositions({ multisig });
  const { book, change } = useBook();
  const pendingCreated = pendingSquadronOf(book, multisig) !== null;
  const ov = overview.data;
  const snapshot = ov && (!squadron.data || ov.snapshot.slot > squadron.data.slot) ? ov.snapshot : squadron.data;
  const { spend } = useSpend(multisig, ov?.monthlySpendUsd);
  const now = useQueueTime(proposals.data);
  useEffect(() => {
    if (ov && pendingCreated) change((b) => confirmPendingSquadron(b, multisig));
  }, [ov, pendingCreated, change, multisig]);

  const choices = useMemo(() => snapshot ? vaultOptions(snapshot) : [], [snapshot]);
  const current = choices.find((v) => v.index === selected) ?? (choices.length === 1 ? choices[0] : undefined);
  const vault = current?.index ?? null;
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
    if (!positions.data) return null;
    return positionRows(current ? positions.data.filter((p) => p.owner === current.address) : positions.data);
  }, [positions.data, current]);

  const queries = { overview, proposals, health, positions, squadron };
  const labels = { overview: "balances", proposals: "proposals", health: "health checks", positions: "positions", squadron: "members" };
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
  const loading = !ov && !unavailable(reads.overview);
  const problem = failed.find(({ error }) => error && typeof error === "object" && "code" in error && error.code === "ENDPOINT_MISMATCH")
    ?? failed.find((r) => rateLimit(r.error)) ?? failed[0];
  const stale = failed.some((r) => r.hasData);
  const at = ov && reads.overview.failed ? clock(ov.observedAt, Date.now()) : null;
  const canRetry = failed.some(({ key, paused }) => !queries[key].isFetching && !paused);
  const cachedQueue = [reads.proposals, reads.squadron].some((r) => r.hasData && (r.failed || r.paused));
  const receiving = current ?? choices[0];
  const receiveOpen = sheet === "receive" && (selected === null || selected === receiving?.index);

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
          {loading ? <HeroSkeleton /> : null}
          {snapshot && !loading ? (
            <Hero
              model={summary}
              multisig={multisig}
              vault={current}
              vaultCount={choices.length}
              canPropose={Boolean(myMembership?.initiate)}
              swapRegistered={routes.some((r) => r.path === "/s/:multisig/swap")}
              onVault={() => setSheet("vaults")}
              onReceive={() => setSheet("receive")}
              priceNotice={<PriceNotice assets={inputs.assets} checks={checks} now={priceTime} multisig={multisig} gapsOnly />}
              refresh={reads.overview.failed || reads.overview.paused ? undefined : () => { void overview.refetch(); void checks.refresh(); }}
              fetching={overview.isFetching}
            />
          ) : null}
          <Resume multisig={multisig} />
          {metricModel && ov && summary ? (
            <Metrics
              model={metricModel}
              priced={summary.priced}
              readings={allSources}
              riskHref={links.risk(multisig)}
              selected={vault !== null && choices.length > 1}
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
            onConnect={openIdentity}
            uncertain={reads.proposals.failed || reads.health.failed || !health.data || reads.proposals.paused || reads.health.paused}
          />
        ) : null}
      </div>
      {ov && choices.length > 1 ? (
        <VaultSheet
          open={sheet === "vaults"}
          onClose={() => setSheet(null)}
          vaults={vaultRows(ov)}
          readings={allSources}
          total={ov.navUsd}
          selected={vault}
          onSelect={setSelected}
        />
      ) : null}
      {receiving ? (
        <ReceiveSheet key={receiving.address} open={receiveOpen} vaults={choices} initial={receiving.index} onClose={() => setSheet(null)} />
      ) : null}
    </div>
  );
}
