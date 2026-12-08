/**
 * S09 proposals: tabs, the strip board and, on a wide window, S10 of the selected strip beside it.
 * Below the wide breakpoint a strip opens S10 as a pushed screen with a back bar.
 */
import { useMemo, useState } from "react";
import type { MouseEvent } from "react";
import "@opensquadron/ui-tokens/tokens.css";
import type { ProposalView } from "@opensquadron/contracts";
import { Button, EmptyState, Glyph, KitStyles, Tabs } from "@opensquadron/ui-web";
import { ReadErrorText, navigate, readFailure, useLocation, useParams } from "../../app/index.ts";
import { useProposals, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { ProposalDetail } from "./Detail.tsx";
import { useMedia, useNow, useViewer } from "./hooks.ts";
import { byIndexDesc, classifyProposalListReads, dayHeader, detailHref, inTab, isWatchOnly, kindWord, needsYou, proposalsHref, TABS, voters } from "./model.ts";
import type { Tab } from "./model.ts";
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
  const index = params.index;
  const { search } = useLocation();
  const viewer = useViewer();
  const watch = isWatchOnly(viewer);
  const now = useNow();
  const wide = useMedia(WIDE);
  const desk = useMedia(DESK);
  const squad = useSquadron({ multisig });
  const list = useProposals({ multisig });
  const [vault, setVault] = useState("all");
  const [kind, setKind] = useState("all");

  const tabs = watch ? TABS.filter((t) => t !== "needs") : TABS;
  const asked = new URLSearchParams(search).get("tab") as Tab | null;
  const tab: Tab = asked && tabs.includes(asked) ? asked : (tabs[0] ?? "active");
  const snapshot = squad.data;
  const proposals = list.data;

  const byTab = useMemo(() => {
    const out: Record<Tab, ProposalView[]> = { needs: [], active: [], history: [] };
    if (!snapshot || !proposals) return out;
    for (const t of TABS) out[t] = proposals.filter((p) => inTab(t, p, snapshot, viewer, now)).sort(byIndexDesc);
    out.history.sort((a, b) => b.statusAt - a.statusAt);
    return out;
  }, [snapshot, proposals, viewer, now]);

  const filtering = tab !== "needs";
  const shown = byTab[tab].filter((p) => !filtering || ((vault === "all" || String(p.vaultIndex) === vault) && (kind === "all" || kindWord(p) === kind)));
  const kinds = [...new Set(byTab[tab].map(kindWord))];
  const selected = index ?? (wide ? shown[0]?.index : undefined);
  const pushed = index !== undefined && !wide;
  const setTab = (t: Tab) => navigate(index !== undefined && wide ? detailHref(multisig, index, t) : proposalsHref(multisig, t), { replace: true });
  const retry = () => void Promise.all([squad.refetch(), list.refetch()]);
  const squadFailure = readFailure(squad);
  const listFailure = readFailure(list);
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
    if (readState.listBehind) jobs.push(list.refetch());
    return Promise.all(jobs);
  });
  const failed = readState.failed;
  const loading = readState.loading || !snapshot || !proposals;

  const detail = selected !== undefined ? (
    <div className="pp-detail">
      <ProposalDetail key={selected} multisig={multisig} index={selected} viewer={viewer} walletName={viewer.walletName} tab={tab} showBack={!wide} />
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
        <h1 className="os-t-title">{W.proposals}</h1>
        {desk && snapshot ? <p className="pp-sub os-t-body">{W.threshold(snapshot.threshold, voters(snapshot).length)}</p> : null}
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
            label: loading ? TAB_WORD[t] : (
              <>{TAB_WORD[t]}<span className="os-n" data-testid={`s09-tab-${t}-count`}>{byTab[t].length}</span></>
            ),
            testId: `s09-tab-${t}`,
          }))}
        />
        {filtering && !loading ? (
          <div className="pp-filters">
            <select className="os-chip" aria-label={W.allVaults} value={vault} onChange={(e) => setVault(e.target.value)} data-testid="s09-filter-vault">
              <option value="all">{W.allVaults}</option>
              {snapshot.vaults.map((v) => (
                <option key={v.index} value={String(v.index)}>{W.vault(v.index)}</option>
              ))}
            </select>
            <select className="os-chip" aria-label={W.allKinds} value={kind} onChange={(e) => setKind(e.target.value)} data-testid="s09-filter-kind">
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
          {loading ? (
            failed ? null : <StripSkeleton n={3} />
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
                        href={detailHref(multisig, p.index, tab)}
                        selected={p.index === selected && wide}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        {wide ? detail : null}
      </div>
    </div>
  );
}
