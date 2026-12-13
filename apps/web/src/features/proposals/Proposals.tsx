/**
 * S09 proposals: tabs, the strip board and, on a wide window, S10 of the selected strip beside it.
 * Below the wide breakpoint a strip opens S10 as a pushed screen with a back bar.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import "@opensquadron/ui-tokens/tokens.css";
import { U64Schema } from "@opensquadron/contracts";
import type { ProposalView } from "@opensquadron/contracts";
import { Button, EmptyState, Glyph, KitStyles, Tabs } from "@opensquadron/ui-web";
import { ReadErrorText, isAddress, navigate, readFailure, useLocation, useParams, useSettings } from "../../app/index.ts";
import { useProposalHistory, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { firstPageFailure, HistoryControls } from "./HistoryControls.tsx";
import { countLabel, partialTab } from "./history.ts";
import { ProposalDetail } from "./Detail.tsx";
import { useMedia, useNow, useViewer } from "./hooks.ts";
import { byIndexDesc, classifyProposalListReads, dayHeader, detailHref, inTab, isWatchOnly, kindWord, needsYou, proposalsHref, TABS, voters } from "./model.ts";
import type { Tab, Viewer } from "./model.ts";
import { CLEAR, filteredHref, matchesFilters, matchesSearch, readFilters, stageOptions } from "./inbox.ts";
import type { Filters } from "./inbox.ts";
import { ProposalStrip, StripSkeleton } from "./Strip.tsx";
import { DESK, ProposalsStyles, WIDE } from "./styles.ts";
import { W } from "./words.ts";

const TAB_WORD: Record<Tab, string> = { needs: W.needs, active: W.active, history: W.history };

/** Plain clicks on a strip link change pages without a reload; modified clicks open as links do. */
function followStripLinks(e: MouseEvent<HTMLElement>): void {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return;
  const a = (e.target as HTMLElement).closest("a");
  if (!a || !a.classList.contains("os-strip")) return;
  const url = new URL(a.href, window.location.href);
  if (url.origin !== window.location.origin) return;
  e.preventDefault();
  navigate(url.pathname + url.search);
}

function Empty({ tab, onActive, finished, onHistory }: { tab: Tab; onActive: () => void; finished: number; onHistory: () => void }) {
  if (tab === "needs") {
    return (
      <div className="os-card">
        <EmptyState
          title={W.emptyNeedsTitle}
          action={<Button tone="secondary" small onClick={onActive}>{W.emptyNeedsAction}</Button>}
          testId="s09-empty"
        >
          {W.emptyNeedsLine}
        </EmptyState>
      </div>
    );
  }
  if (tab === "active") {
    return (
      <div className="os-card">
        <EmptyState
          title={W.emptyActiveTitle}
          action={finished > 0 ? <Button tone="secondary" small onClick={onHistory} testId="s09-empty-history">{W.history}</Button> : undefined}
          testId="s09-empty"
        >
          {finished > 0 ? `${W.emptyActiveHistory(finished)} ${W.emptyActiveLine}` : W.emptyActiveLine}
        </EmptyState>
      </div>
    );
  }
  return (
    <div className="os-card">
      <EmptyState title={W.emptyHistoryTitle} testId="s09-empty" />
    </div>
  );
}

export function ProposalsScreen() {
  const params = useParams();
  const multisig = params.multisig ?? "";
  const viewer = useViewer();
  const { settings } = useSettings();
  const query = new URLSearchParams(useLocation().search);
  if (params.index !== undefined && query.getAll("review").includes("nested")) {
    const index = params.index;
    const sameNetwork = query.getAll("network").length === 1 && query.get("network") === settings.network;
    // A direct, independent, read-only inspection. Do not add the squadron, fetch its inbox,
    // expose another linked vote or inherit the connected wallet's actions on this route.
    return <div className="pp pd-vote-page" data-testid="s10-linked-page">
      <KitStyles />
      <ProposalsStyles />
      <header className="os-t-label">Linked proposal · Read-only</header>
      {!sameNetwork ? <p role="alert">Check the network in Settings before opening this linked proposal.</p> :
        !isAddress(multisig) || !index || index === "0" || index.length > 20 || !U64Schema.safeParse(index).success
          ? <p role="alert">This link is missing a valid squadron or proposal number.</p>
          : <ProposalDetail key={multisig + ":" + index} multisig={multisig} index={index}
              viewer={{ key: null, canSign: false }} walletName={null} listHref={proposalsHref(multisig)} showBack={false} readOnly />}
    </div>;
  }
  return <Inbox key={JSON.stringify([multisig, viewer.key, viewer.canSign])} multisig={multisig} index={params.index} viewer={viewer} />;
}

function Inbox({ multisig, index, viewer }: { multisig: string; index?: string; viewer: Viewer & { walletName: string | null } }) {
  const { search } = useLocation();
  const watch = isWatchOnly(viewer);
  const wide = useMedia(WIDE);
  const desk = useMedia(DESK);
  const squad = useSquadron({ multisig });
  const list = useProposalHistory({ multisig });
  const [query, setQuery] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const lastIndex = useRef(index);
  const returnControl = useRef<HTMLElement | null>(null);
  const tabs = watch ? TABS.filter((t) => t !== "needs") : TABS;
  const params = new URLSearchParams(search);
  const asked = params.get("tab") as Tab | null;
  const tab: Tab = asked && tabs.includes(asked) ? asked : (tabs[0] ?? "active");
  const filters = readFilters(params, tab, watch);
  const { vault, kind, stage } = filters;
  const snapshot = squad.data;
  const proposals = list.data;
  const nextUnlock = proposals?.reduce<number | undefined>((next, p) => {
    const at = p.status === "approved" ? p.executableAt : undefined;
    return at && at > Date.now() && (!next || at < next) ? at : next;
  }, undefined);
  const now = useNow(30_000, nextUnlock);
  const term = query?.trim() ?? "";
  const results = useMemo(() => !snapshot || !term ? proposals : proposals?.filter(p => matchesSearch(p, snapshot, term)), [proposals, snapshot, term]);

  const byTab = useMemo(() => {
    const out: Record<Tab, ProposalView[]> = { needs: [], active: [], history: [] };
    if (!snapshot || !results) return out;
    for (const t of TABS) out[t] = results.filter((p) => inTab(t, p, snapshot, viewer, now)).sort(byIndexDesc);
    out.history.sort((a, b) => b.statusAt - a.statusAt);
    return out;
  }, [snapshot, results, viewer, now]);

  const filtering = tab !== "needs";
  const activeFilters = vault !== "all" || kind !== "all" || stage !== "all";
  const shown = byTab[tab].filter(p => snapshot && matchesFilters(p, snapshot, viewer, now, filters));
  const kinds = [...new Set((proposals ?? []).map(kindWord))];
  if (kind !== "all" && !kinds.some(k => k === kind)) kinds.push(kind as ReturnType<typeof kindWord>);
  const selected = index ?? (wide && !term ? shown[0]?.index : undefined);
  const pushed = index !== undefined && !wide;
  const listHref = filteredHref(proposalsHref(multisig, tab), filters);
  const filterTo = (href: string) => {
    if (index !== undefined && document.activeElement instanceof HTMLElement) returnControl.current = document.activeElement;
    navigate(href, { replace: true });
  };
  const setTab = (t: Tab) => filterTo(proposalsHref(multisig, t));
  const changeFilters = (f: Partial<Filters>) => filterTo(filteredHref(proposalsHref(multisig, tab), { ...filters, ...f }));
  const searchOpen = query !== null;
  const clearSearch = () => {
    setQuery(null);
    requestAnimationFrame(() => toggle.current?.focus());
  };

  // The shell focuses the new page on navigation. Restore the actual strip after Back
  // (including browser Back), even when it had been below the phone's fold.
  useEffect(() => {
    const previous = lastIndex.current;
    lastIndex.current = index;
    if (index !== undefined || !previous || !/^\d+$/.test(previous)) return;
    const row = document.querySelector<HTMLElement>(`[data-testid="s09-row-${previous}"]`);
    const target = returnControl.current?.isConnected ? returnControl.current : (row ?? toggle.current);
    returnControl.current = null;
    const frame = requestAnimationFrame(() => target?.focus());
    return () => cancelAnimationFrame(frame);
  }, [index]);

  const refreshList = () => list.refetch({ cancelRefetch: false });
  const retry = () => void Promise.all([squad.refetch(), refreshList()]);
  const squadFailure = readFailure(squad);
  const listFailure = firstPageFailure(list);
  const shownFailure = squadFailure.failed ? squadFailure : listFailure;
  const readState = classifyProposalListReads({
    hasSnapshot: Boolean(snapshot),
    hasProposals: Boolean(proposals),
    squadError: squadFailure.error,
    listError: listFailure.error,
  });
  useBehindRecheck(readState.autoRecheck, () => {
    const jobs: Promise<unknown>[] = [];
    if (readState.squadBehind) jobs.push(squad.refetch());
    if (readState.listBehind) jobs.push(refreshList());
    return Promise.all(jobs);
  });
  const failed = readState.failed;
  const loading = readState.loading || !snapshot || !proposals;

  const earlier = failed || readState.autoRecheck;
  const partial = (t: Tab) => partialTab(t, list.hasNextPage, list.checkedOpen, earlier);
  const selectedRow = selected === undefined ? undefined : proposals?.find(row => row.index === selected);
  const detail = selected !== undefined ? (
    <div className="pp-detail">
      <ProposalDetail key={selected} multisig={multisig} index={selected} viewer={viewer} walletName={viewer.walletName} listHref={listHref}
        showBack={!wide} listRow={selectedRow} refreshList={refreshList} />
    </div>
  ) : null;

  if (pushed) {
    return (
      <div className="pp" data-testid="s09-pushed">
        <KitStyles />
        <ProposalsStyles />
        {detail}
      </div>
    );
  }

  let groups: { head?: string; items: ProposalView[] }[] = [{ items: shown }];
  if (tab === "history") {
    groups = [];
    for (const p of shown) {
      const head = dayHeader(p.statusAt, now);
      const last = groups[groups.length - 1];
      if (last && last.head === head) last.items.push(p);
      else groups.push({ head, items: [p] });
    }
  }

  return (
    <div className="pp" data-testid="s09">
      <KitStyles />
      <ProposalsStyles />
      <div className="pp-head">
        <div>
          <h1 className="os-t-title">{W.proposals}</h1>
          {desk && snapshot ? <p className="pp-sub os-t-body">{W.threshold(snapshot.threshold, voters(snapshot).length)}</p> : null}
        </div>
        <button type="button" className="pp-search-toggle os-t-label" ref={toggle} aria-expanded={searchOpen} aria-controls="proposal-search"
          onClick={() => {
            if (searchOpen) clearSearch();
            else { setQuery(""); requestAnimationFrame(() => input.current?.focus()); }
          }}>
          {searchOpen ? "Close search" : "Search"}
        </button>
      </div>
      <div id="proposal-search" className="pp-search" role="search" hidden={!searchOpen}>
        <input className="os-t-body" type="search" ref={input} value={query ?? ""} maxLength={160} aria-label="Search proposals"
          placeholder="Number, address, memo, token or amount" autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off"
          onKeyDown={e => {
            if (e.key === "Escape") { e.preventDefault(); clearSearch(); }
            if (e.key === "Enter") document.querySelector<HTMLElement>(".pp-groups .os-strip")?.focus();
          }}
          onChange={e => {
            setQuery(e.target.value);
            if (index !== undefined) filterTo(listHref);
          }} />
        <span className="os-t-caption" role="status">
          {term ? `${shown.length}${partial(tab) ? " loaded" : ""} in ${TAB_WORD[tab]} · ` : ""}Search stays on this device
        </span>
      </div>
      <div className="pp-tabrow">
        <Tabs
          label={W.proposals}
          value={tab}
          onChange={setTab}
          options={tabs.map((t) => ({
            value: t,
            // The count is the kit's own count chip (`os-n`, as Tabs draws it), carrying a test id the
            // read checks use instead of the class.
            label: loading || earlier ? TAB_WORD[t] : (
              <>{TAB_WORD[t]}<span className="os-n" data-testid={`s09-tab-${t}-count`}
                aria-label={partial(t) ? `${byTab[t].length} loaded, earlier proposals available` : undefined}>
                {countLabel(byTab[t].length, partial(t))}
              </span></>
            ),
            testId: `s09-tab-${t}`,
          }))}
        />
        {filtering && !loading ? (
          <div className="pp-filters">
            <select className="os-chip" aria-label="Proposal status" value={stage} onChange={e => changeFilters({ stage: e.target.value as Filters["stage"] })} data-testid="s09-filter-stage">
              <option value="all">All states</option>
              {stageOptions(tab, watch).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <select className="os-chip" aria-label={W.allVaults} value={vault} onChange={e => changeFilters({ vault: e.target.value })} data-testid="s09-filter-vault">
              <option value="all">{W.allVaults}</option>
              {vault !== "all" && !snapshot.vaults.some(v => String(v.index) === vault) && <option value={vault}>Vault {vault}</option>}
              {snapshot.vaults.map((v) => (
                <option key={v.index} value={String(v.index)}>{W.vault(v.index)}</option>
              ))}
            </select>
            <select className="os-chip" aria-label={W.allKinds} value={kind} onChange={e => changeFilters({ kind: e.target.value })} data-testid="s09-filter-kind">
              <option value="all">{W.allKinds}</option>
              {kinds.map((k) => (
                <option key={k} value={k}>{k}</option>
              ))}
            </select>
          </div>
        ) : null}
      </div>
      <div className={`pp-board ${index === undefined ? "pp-board--list" : "pp-board--detail"}`}>
        <div className="pp-list-col">
          {failed ? (
            <div className="pp-note" role="alert" data-testid="s09-error">
              <Glyph name="bang" />
              <p className="os-t-body"><ReadErrorText error={shownFailure.error} retrying={shownFailure.retrying} fallback={W.readError} /></p>
              <Button tone="secondary" small onClick={retry}>{W.tryAgain}</Button>
            </div>
          ) : null}
          {!loading && <HistoryControls query={list} screen="s09" onRefresh={retry} />}
          {loading ? (
            failed ? null : <StripSkeleton n={3} />
          ) : shown.length === 0 && (term || activeFilters) ? (
            <div className="os-card">
              <EmptyState title={partial(tab) ? "No matches in the loaded proposals" : `No matches in ${TAB_WORD[tab]}`} action={
                <Button tone="secondary" small onClick={() => { changeFilters(CLEAR); clearSearch(); }}>Clear filters</Button>
              } testId="s09-no-matches">
                {term ? "Try another tab or search by # and the proposal number." : "Choose a different status, vault or action."}
              </EmptyState>
            </div>
          ) : shown.length === 0 && partial(tab) ? (
            <div className="os-card">
              <EmptyState title={`No ${tab === "needs" ? "decisions for you" : tab === "active" ? "open proposals" : "finished proposals"} in this range`} testId="s09-partial-empty">
                {earlier ? "Refresh to check the latest proposals." : "Load earlier proposals to keep looking."}
              </EmptyState>
            </div>
          ) : shown.length === 0 ? (
            <Empty tab={tab} onActive={() => setTab("active")} finished={byTab.history.length} onHistory={() => setTab("history")} />
          ) : (
            <div className="pp-groups" onClick={followStripLinks}>
              {groups.map((g, gi) => (
                <div key={g.head ?? gi} className="pp-group" role={g.head ? "group" : undefined} aria-label={g.head}>
                  {g.head ? <h2 className="pp-day os-t-placard">{g.head}</h2> : null}
                  <div className="os-strips">
                    {g.items.map((p) => (
                      <ProposalStrip
                        key={p.index}
                        p={p}
                        snapshot={snapshot}
                        needs={needsYou(p, snapshot, viewer, now)}
                        now={now}
                        viewer={viewer}
                        previousRead={earlier || list.isStale || now - list.firstPageAt > 60_000}
                        href={filteredHref(detailHref(multisig, p.index, tab), filters)}
                        selected={p.index === selected && wide}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          {!loading && shown.length > 10 && <HistoryControls query={list} screen="s09" end />}
        </div>
        {wide ? detail : null}
      </div>
    </div>
  );
}
