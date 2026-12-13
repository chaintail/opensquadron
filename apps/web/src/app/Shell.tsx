/**
 * The frame around every screen, in Onyx's anatomy (docs/design/reference.html, `.app`, `.side`,
 * `.top`, `.tabbar`) with Topaz's mark and word mark and Garnet's member count.
 *
 * Below 1100 px (layout.desktopMin): a top bar of layout.appBar (60 px) plus the safe area with the
 * squadron button (the mark, the squadron's name and its member line) or, on a pushed screen, a back
 * link; the key chip on the right. The tab bar (64 px) is anchored to the bottom edge: Overview,
 * Assets, Proposals, Apps and More once a squadron is open; from 720 px it floats at 560 px.
 * From 1100 px: the sidebar (272 px) with the brand, the squadron card, the grouped navigation and
 * a foot with Settings, Proof and the network line; a 72 px top bar with the breadcrumb, the SOL
 * price, the theme button and the key chip.
 *
 * Navigation lists the feature folders whose route.tsx exports `nav`; nothing else. An entry whose
 * path needs a parameter (such as `:multisig`) appears once that parameter is known from a visited
 * page. More (`/more`) lists what the tab bar leaves out, and the appearance control.
 */
import { Component, Suspense, createElement, isValidElement, useEffect, useMemo, useReducer, useRef } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { Chevrons, Glyph, IconButton, KitStyles, Mark, SectionHead, Segmented, SetRow, SourceChip, usd, WordMark } from "@opensquadron/ui-web";
import { usePrices, useDecisionProposals, useSquadron } from "../data/api/index.ts";
import { useBook } from "../features/squadrons/useBook.ts";
import { navigation } from "./discover.ts";
import { fillPath } from "./match.ts";
import { Link, navigate, useLocation, useMatch, usePageArrival, useStickyParams } from "./router.tsx";
import type { Route } from "./registry.ts";
import { IdentityControl, IdentitySheets } from "./IdentityControl.tsx";
import { WatchSquadron } from "./WatchSquadron.tsx";
import { PushedProvider, goBack, useDesktop, usePushArrival, usePushedState } from "./pushed.tsx";
import type { PushedScreen } from "./pushed.tsx";
import { useIdentity } from "./identity.tsx";
import { useSettings } from "./SettingsProvider.tsx";
import { personalQueue, type PersonalQueue } from "./attention.ts";
import { QueueStatus, queueHint } from "./QueueStatus.tsx";
import { shortAddress } from "./address.ts";
import { iconOf, moreGroups, sideGroups, tabItems } from "./nav.ts";
import { FindButton, QuickFind } from "./QuickFind.tsx";
import { applyTheme, resolvePalette, systemPalette, syncThemeColor, watchSystem } from "./theme.ts";
import type { Theme } from "./settings.ts";

const PRODUCT = "OpenSquadron";
/** The shell's own page: what the tab bar leaves out, and Appearance. */
export const MORE_PATH = "/more";

interface NavItem {
  route: Route;
  feature: string;
  href: string;
  label: string;
}

function useNavItems(): NavItem[] {
  const sticky = useStickyParams();
  return useMemo(() => {
    const items: NavItem[] = [];
    for (const route of navigation) {
      const href = fillPath(route.segments, sticky);
      if (href !== null) items.push({ route, feature: route.feature, href, label: route.nav?.label ?? route.title });
    }
    return items;
  }, [sticky]);
}

function useCurrentFeature(): string | null {
  return useMatch()?.route.feature ?? null;
}

// ---- the open squadron: name, member count, proposals that need you ----

function waitText(sec: number): string {
  if (sec <= 0) return "No wait";
  if (sec < 60) return `${sec} s wait`;
  if (sec < 3600) return `${Math.round(sec / 60)} min wait`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h wait`;
  return `${Math.round(sec / 86400)} d wait`;
}

interface Squad {
  multisig: string;
  name: string;
  voters: number;
  threshold: number;
  wait: string;
  slot: number | null;
  queue: PersonalQueue | null;
  retryQueue: () => void;
  mayPropose: boolean;
  mayVote: boolean;
  vaultIndexes: number[];
  /** The last read of the multisig account from both endpoints: done, failed, or not yet. */
  read: "ok" | "failed" | "waiting";
}

function useSquad(): Squad | null {
  const { book } = useBook();
  const multisig = useStickyParams().multisig ?? null;
  const enabled = multisig !== null;
  const snap = useSquadron({ multisig: multisig ?? "" }, { enabled });
  const { identity } = useIdentity();
  const s = snap.data;
  const current = !snap.isError && s?.multisig === multisig ? s : undefined;
  const member = identity.mode === "wallet" ? current?.members.find(m => m.key === identity.key) : undefined;
  // A visitor has no personal queue. Do not force a full archive read on every route.
  const props = useDecisionProposals({ multisig: multisig ?? "" },
    { enabled: !!member && (member.vote || member.execute) });
  const [tick, wake] = useReducer((i: number) => i + 1, 0);
  const queue = personalQueue(current, member?.key ?? null, props, Date.now());
  const nextUnlock = queue?.state === "known" ? queue.nextUnlock : null;
  const refreshProposals = props.refetch;
  useEffect(() => {
    if (nextUnlock === null) return;
    // Keep one wake-up per wallet, even if several proposals are waiting on a time lock.
    const id = window.setTimeout(() => {
      if (Date.now() >= nextUnlock) void refreshProposals({ cancelRefetch: false });
      wake();
    }, Math.min(2_147_483_647, Math.max(0, nextUnlock - Date.now())));
    return () => window.clearTimeout(id);
  }, [multisig, nextUnlock, tick, refreshProposals]);
  if (!multisig) return null;
  return {
    multisig,
    name: book.names[multisig] ?? shortAddress(multisig),
    voters: current ? current.members.filter((m) => m.vote).length : 0,
    threshold: current?.threshold ?? 0,
    wait: current ? waitText(current.timeLockSec) : "",
    slot: current?.slot ?? null,
    queue,
    retryQueue: () => { void refreshProposals({ cancelRefetch: false }); },
    mayPropose: member?.initiate === true,
    mayVote: member?.vote === true,
    vaultIndexes: current?.vaults.map(vault => vault.index) ?? [],
    read: current ? "ok" : snap.isError || s ? "failed" : "waiting",
  };
}

/** Garnet's member line: one chevron per voter, the threshold filled, then "2 of 3" and the wait. */
function MemberLine({ squad }: { squad: Squad }) {
  if (squad.voters === 0) return <span className="os-memberline" />;
  return (
    <span className="os-memberline" data-testid="shell-member-line">
      <Chevrons members={squad.voters} approve={squad.threshold} />
      <span className="os-memberline__gp">
        <span>
          {squad.threshold} of {squad.voters}
        </span>
        <span>{squad.wait}</span>
      </span>
    </span>
  );
}

function squadLabel(s: Squad): string {
  return s.voters ? `${s.name}, ${s.threshold} of ${s.voters} to approve, ${s.wait}` : s.name;
}

// ---- theme ----

/** Keeps the document on the chosen palette and the theme-color meta on its surface. */
function useThemeSync(theme: Theme | undefined): void {
  useEffect(() => {
    applyTheme(theme);
    return watchSystem(() => syncThemeColor());
  }, [theme]);
}

function ThemeButton() {
  const { settings, update } = useSettings();
  const palette = resolvePalette(settings.theme, systemPalette());
  const next = palette === "night" ? "day" : "night";
  return <IconButton glyph={palette === "night" ? "sun" : "moon"} label={`Switch to ${next}`} onClick={() => update({ theme: next })} data-testid="shell-theme" />;
}

function Appearance() {
  const { settings, update } = useSettings();
  return (
    <Segmented<Theme>
      label="Theme"
      value={settings.theme ?? "system"}
      onChange={(theme) => update({ theme })}
      testId="more-theme"
      options={[
        { value: "night", label: "Night" },
        { value: "day", label: "Day" },
        { value: "system", label: "System" },
      ]}
    />
  );
}

// ---- sidebar ----

function NavLink({ item, current, queue }: { item: NavItem; current: boolean; queue?: PersonalQueue | null }) {
  const hint = queueHint(queue);
  return (
    <Link to={item.href} className="os-nav" aria-current={current ? "page" : undefined}
      aria-label={hint ? item.label + ", " + hint.label : undefined} title={hint?.label}>
      <Glyph name={iconOf(item.feature)} />
      <span>{item.label}</span>
      {hint?.desktop && <span className="os-nav__badge" aria-hidden="true" data-state={queue?.state}>{hint.desktop}</span>}
    </Link>
  );
}

/**
 * The network line: the health mark says only what a read observed. Green once the multisig
 * account was read from both endpoints, a caution triangle when that read failed, an open ring
 * before any read. Endpoint latencies are not measured by the read path, so none is shown.
 */
const NET_STATE = {
  ok: { cls: "os-hs", label: "Last read from both endpoints succeeded" },
  failed: { cls: "os-hs os-hs--warn", label: "Last read failed" },
  waiting: { cls: "os-hs os-hs--open", label: "Not read yet" },
} as const;

function NetLine({ squad }: { squad: Squad | null }) {
  const { settings } = useSettings();
  const state = NET_STATE[squad?.read ?? "waiting"];
  return (
    <div className="os-netline" data-testid="shell-network">
      <span className={state.cls} role="img" aria-label={state.label} data-state={squad?.read ?? "waiting"} />
      <b>{settings.network === "devnet" ? "Devnet" : "Mainnet"}</b>
      {squad?.slot ? <span>Slot {squad.slot.toLocaleString("en-US")}</span> : null}
    </div>
  );
}

function SideNav({ items, squad }: { items: NavItem[]; squad: Squad | null }) {
  const current = useCurrentFeature();
  const { groups, foot } = sideGroups(items);
  return (
    <aside className="os-side">
      <Link to="/" className="os-side__brand" aria-label={PRODUCT}>
        <Mark />
        <WordMark />
      </Link>
      {squad ? (
        <Link to="/squadrons" className="os-sqcard" aria-label={squadLabel(squad)} data-testid="shell-squadron">
          <span className="os-sqcard__r1">
            <b>{squad.name}</b>
            <Glyph name="updown" />
          </span>
          <MemberLine squad={squad} />
        </Link>
      ) : null}
      <nav aria-label="Main" className="os-side__nav">
        {groups.map((g) => {
          const links = g.items.map((item) => (
            <NavLink key={item.route.path} item={item} current={item.feature === current} queue={item.feature === "proposals" ? squad?.queue : undefined} />
          ));
          // Keep everyday vault actions visible. Opening a deep link reveals its group, too.
          if (!squad || g.title === "Treasury") {
            return <div key={g.title} aria-label={g.title} role="group">{links}</div>;
          }
          return (
            <details key={g.title} open={g.items.some((item) => item.feature === current)}>
              <summary className="os-side__grp">
                {g.title === "App" ? "Tools" : g.title}
                <Glyph name="right" />
              </summary>
              {links}
            </details>
          );
        })}
        <div className="os-side__foot">
          {foot.map((item) => (
            <NavLink key={item.route.path} item={item} current={item.feature === current} />
          ))}
          <NetLine squad={squad} />
        </div>
      </nav>
    </aside>
  );
}

// ---- tab bar ----

function TabBar({ items, hidden, squad }: { items: NavItem[]; hidden: boolean; squad: Squad | null }) {
  const current = useCurrentFeature();
  const { pathname } = useLocation();
  const { tabs, rest } = tabItems(items);
  if (items.length === 0) return null;
  const onMore = pathname === MORE_PATH || rest.some((i) => i.feature === current);
  return (
    <nav aria-label="Main" hidden={hidden} className="os-tabbar">
      {tabs.map((item) => {
        const queue = item.feature === "proposals" ? squad?.queue : undefined;
        const hint = queueHint(queue);
        return (
          <Link key={item.route.path} to={item.href} className="os-tab" aria-current={item.feature === current ? "page" : undefined}
            aria-label={hint ? item.label + ", " + hint.label : undefined} title={hint?.label}>
            <span className="os-tab__pill">
              <Glyph name={iconOf(item.feature)} />
            </span>
            <span>{item.label}</span>
            {hint?.phone && <span className="os-tab__badge" aria-hidden="true" data-state={queue?.state}>{hint.phone}</span>}
          </Link>
        );
      })}
      {rest.length > 0 ? (
        <Link to={MORE_PATH} className="os-tab" aria-current={onMore ? "page" : undefined} data-testid="tab-more">
          <span className="os-tab__pill">
            <Glyph name="more" />
          </span>
          <span>More</span>
        </Link>
      ) : null}
    </nav>
  );
}

// ---- pages the shell owns ----

class ScreenBoundary extends Component<{ children: ReactNode; resetKey: string }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(error, info.componentStack);
  }
  override componentDidUpdate(prev: { resetKey: string }): void {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false });
  }
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="os-empty" role="alert">
        <p className="os-empty__title">Couldn’t open this page</p>
        <p className="os-empty__text">Check your connection and reload to try again.</p>
        <div className="os-empty__act">
          <button type="button" onClick={() => window.location.reload()} className="os-btn os-btn--secondary">
            Reload
          </button>
        </div>
      </div>
    );
  }
}

function NotFound({ items }: { items: NavItem[] }) {
  const { pathname } = useLocation();
  const start = items[0];
  return (
    <div className="os-empty">
      <h1 className="os-empty__title">Page not found</h1>
      <p className="os-empty__text">
        Nothing opens at <code className="os-t-mono">{pathname}</code>.
      </p>
      {start ? (
        <div className="os-empty__act">
          <Link to={start.href} className="os-btn os-btn--secondary">
            Open {start.label}
          </Link>
        </div>
      ) : null}
    </div>
  );
}

/** Where the shell shows the watched address read from both endpoints (the release check opens it). */
const WATCH_PATH = "/watch";

function Start() {
  const { identity } = useIdentity();
  return (
    <div className="os-ph">
      <h1 className="os-t-page-title">{PRODUCT}</h1>
      <p className="os-ph__sub">Connect a wallet or watch an address.</p>
      {identity.mode === "watch" ? <WatchSquadron key={identity.key} address={identity.key} /> : null}
    </div>
  );
}

function More({ items, squad }: { items: NavItem[]; squad: Squad | null }) {
  const groups = moreGroups(items);
  return (
    <div className="os-more" data-testid="more">
      <div className="os-ph">
        <h1 className="os-t-page-title">More</h1>
        {squad ? <p className="os-ph__sub">{squad.name}</p> : null}
      </div>
      <FindButton phone />
      {groups.map((g) => (
        <section key={g.title} aria-label={g.title}>
          <SectionHead variant="list" title={g.title} />
          <div className="os-card os-more__list">
            {g.items.map((item) => (
              <Link key={item.route.path} to={item.href} className="os-setrow" data-testid={`more-${item.feature}`}>
                <span className="os-setrow__ico" aria-hidden="true">
                  <Glyph name={iconOf(item.feature)} />
                </span>
                <span className="os-setrow__l">{item.label}</span>
                <span className="os-setrow__r">
                  <Glyph name="right" />
                </span>
              </Link>
            ))}
          </div>
        </section>
      ))}
      <section aria-label="Appearance">
        <SectionHead variant="list" title="Appearance" />
        <Appearance />
      </section>
    </div>
  );
}

function Page({ items, squad }: { items: NavItem[]; squad: Squad | null }) {
  const match = useMatch();
  const { pathname } = useLocation();

  // "/" with no screen of its own opens the first navigation entry.
  const startHref = pathname === "/" && !match ? items[0]?.href : undefined;
  useEffect(() => {
    if (startHref) navigate(startHref, { replace: true });
  }, [startHref]);

  useEffect(() => {
    // Sentence case, no separator dot: "Proposals, OpenSquadron".
    const title = match ? match.route.title : pathname === MORE_PATH ? "More" : null;
    document.title = title ? `${title}, ${PRODUCT}` : PRODUCT;
  }, [match, pathname]);

  if (match) {
    const el = match.route.element;
    const node = isValidElement(el) || typeof el !== "function" ? el : createElement(el);
    // Reset the loading boundary as we leave a feature. A delayed import must
    // never keep the previous screen or its controls visible on the new URL.
    return (
      <ScreenBoundary resetKey={pathname}>
        {match.route.path === "/s/:multisig/proposals" && squad?.queue &&
          squad.queue.state !== "known" && squad.queue.state !== "checking" &&
          <QueueStatus queue={squad.queue} retry={squad.retryQueue} />}
        <Suspense key={match.route.feature} fallback={
          <div className="os-empty" role="status" data-testid="page-opening">
            <p className="os-empty__title">Opening {match.route.title}…</p>
          </div>
        }>
          {node}
        </Suspense>
      </ScreenBoundary>
    );
  }
  if (pathname === "/") return startHref ? null : <Start />;
  if (pathname === MORE_PATH) return <More items={items} squad={squad} />;
  // The verified watch-only read of the identity's address; "/" belongs to the landing screen.
  if (pathname === WATCH_PATH) return <Start />;
  return <NotFound items={items} />;
}

// ---- top bar ----

function BackLink({ screen }: { screen: PushedScreen }) {
  return (
    <>
      <button type="button" onClick={() => goBack(screen.back)} aria-label={`Back to ${screen.backLabel}`} className="os-back" data-testid="shell-back">
        <Glyph name="back" />
        <span className={`os-back__title${screen.mono ? " os-t-mono" : ""}`} data-testid="back-title">
          {screen.title}
        </span>
      </button>
    </>
  );
}

function SquadronButton({ squad }: { squad: Squad | null }) {
  if (!squad) {
    return (
      <Link to="/" className="os-sqbtn" aria-label={PRODUCT}>
        <Mark />
        <WordMark />
      </Link>
    );
  }
  return (
    <Link to="/squadrons" className="os-sqbtn" aria-label={squadLabel(squad)} data-testid="shell-squadron-phone">
      <Mark />
      <span className="os-sqbtn__nm">
        <b>{squad.name}</b>
        <MemberLine squad={squad} />
      </span>
      <Glyph name="caret" />
    </Link>
  );
}

function Crumb({ squad }: { squad: Squad | null }) {
  const match = useMatch();
  const { pathname } = useLocation();
  const page = match?.route.title ?? (pathname === MORE_PATH ? "More" : null);
  return (
    <div className="os-crumb" data-testid="shell-crumb">
      {squad ? <span>{squad.name}</span> : null}
      {squad && page ? <span className="os-crumb__sep">/</span> : null}
      {page ? <b>{page}</b> : null}
    </div>
  );
}

function Price() {
  const prices = usePrices({ mints: ["SOL"] });
  const sol = prices.data?.SOL;
  if (!sol) return null;
  return (
    <span className="os-price" data-testid="shell-price">
      <span>
        SOL <b>{usd(sol.value, "halfEven")}</b>
      </span>
      <SourceChip reading={sol} now={Date.now()} freshMs={60_000} />
    </span>
  );
}

function TopBar({ pushed, squad }: { pushed: PushedScreen | null; squad: Squad | null }) {
  const desktop = useDesktop();
  const feature = useCurrentFeature();
  return (
    <header className={!pushed && !squad ? "os-top os-top--brand" : "os-top"} data-testid="app-header">
      <div className="os-top__start os-only-p">{pushed ? <BackLink screen={pushed} /> : <SquadronButton squad={squad} />}</div>
      <div className="os-top__start os-only-d">
        <Crumb squad={squad} />
      </div>
      <div className="os-top__end">
        {desktop ? <FindButton /> : null}
        {desktop && squad && feature !== "overview" ? <Price /> : null}
        {desktop ? <ThemeButton /> : null}
        {pushed && !desktop ? (pushed.trailing ?? null) : <IdentityControl />}
      </div>
    </header>
  );
}

export function Shell() {
  const items = useNavItems();
  const mainRef = useRef<HTMLElement>(null);
  usePageArrival(mainRef);
  const { api, pushed } = usePushedState();
  const desktop = useDesktop();
  const { pathname } = useLocation();
  const shownPushed = desktop ? null : pushed;
  usePushArrival(shownPushed !== null, pathname);
  const { settings, temporary } = useSettings();
  useThemeSync(settings.theme);
  const squad = useSquad();

  return (
    <PushedProvider api={api}>
      <IdentitySheets>
        <QuickFind squad={squad} pushed={pushed !== null}>
          <div className="os-app" data-pushed={shownPushed ? "" : undefined}>
            <KitStyles />
            <SideNav items={items} squad={squad} />
            <div className="os-col">
              <TopBar pushed={shownPushed} squad={squad} />
              <main ref={mainRef} tabIndex={-1} className="os-main">
                {temporary ? (
                  <p className="os-settings-alert os-t-body-small" role="status" data-testid="settings-temporary">
                    Settings apply to this tab only. Your browser couldn’t save them. Check the network after reloading.
                  </p>
                ) : null}
                <Page items={items} squad={squad} />
              </main>
              <TabBar items={items} hidden={shownPushed !== null} squad={squad} />
            </div>
          </div>
        </QuickFind>
      </IdentitySheets>
    </PushedProvider>
  );
}
