/**
 * The frame around every screen.
 *
 * Desktop (layout.desktopMin, 900 px, and wider): navigation in a column on the leading edge, the
 * identity control at the top of the page.
 * Phones (below 900 px): an app bar of layout.appbarHeight (56 px) on one line at every width down
 * to 320 px (the mark, the word mark from 381 px, the identity control), the page, and a tab bar
 * anchored to the bottom edge. The tab bar holds up to five entries; with more, the fifth is "More"
 * and opens the rest. A pushed screen (see pushed.tsx) swaps the app bar for a back bar and hides
 * the tab bar.
 *
 * The identity control is the header's only control. Connection settings open from its sheet.
 *
 * Navigation lists the feature folders whose route.tsx exports `nav`; nothing else. A screen that is
 * not merged has no folder and so no entry. An entry whose path needs a parameter (such as
 * `:multisig`) appears once that parameter is known from a visited page.
 */
import { Component, createElement, isValidElement, useEffect, useMemo, useRef, useState } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { navigation } from "./discover.ts";
import { fillPath } from "./match.ts";
import { Link, navigate, useLocation, useMatch, usePageArrival, useStickyParams } from "./router.tsx";
import type { Route } from "./registry.ts";
import { IdentityControl, IdentitySheets } from "./IdentityControl.tsx";
import { Dialog } from "./Dialog.tsx";
import { WatchSquadron } from "./WatchSquadron.tsx";
import { Mark } from "./glyphs.tsx";
import { BackBar, PushedProvider, useDesktop, usePushArrival, usePushedState } from "./pushed.tsx";
import type { PushedScreen } from "./pushed.tsx";
import { useIdentity } from "./identity.tsx";
import { KitStyles } from "@opensquadron/ui-web";

const PRODUCT = "OpenSquadron";
const TAB_LIMIT = 5;

interface NavItem {
  route: Route;
  href: string;
  label: string;
}

function useNavItems(): NavItem[] {
  const sticky = useStickyParams();
  return useMemo(() => {
    const items: NavItem[] = [];
    for (const route of navigation) {
      const href = fillPath(route.segments, sticky);
      if (href !== null) items.push({ route, href, label: route.nav?.label ?? route.title });
    }
    return items;
  }, [sticky]);
}

function useCurrentFeature(): string | null {
  return useMatch()?.route.feature ?? null;
}

const navLink =
  "os-press os-target flex items-center rounded-md px-3 text-sm font-medium whitespace-nowrap text-text-secondary hover:text-text-primary aria-[current=page]:bg-surface-raised aria-[current=page]:text-text-primary";

function SideNav({ items }: { items: NavItem[] }) {
  const current = useCurrentFeature();
  return (
    <nav aria-label="Main" className="flex flex-col gap-1">
      {items.map((item) => (
        <Link key={item.route.path} to={item.href} className={navLink} aria-current={item.route.feature === current ? "page" : undefined}>
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

const tab =
  "os-press os-target flex min-w-0 flex-1 items-center justify-center px-1 text-xs font-medium text-text-secondary aria-[current=page]:text-text-primary";

function TabBar({ items, hidden }: { items: NavItem[]; hidden: boolean }) {
  const current = useCurrentFeature();
  const [moreOpen, setMoreOpen] = useState(false);
  const overflow = items.length > TAB_LIMIT;
  const shown = overflow ? items.slice(0, TAB_LIMIT - 1) : items;
  const rest = overflow ? items.slice(TAB_LIMIT - 1) : [];
  const restActive = rest.some((i) => i.route.feature === current);
  if (items.length === 0) return null;
  return (
    <nav
      aria-label="Main"
      hidden={hidden}
      className="sticky bottom-0 z-10 flex border-t border-line-subtle bg-surface-base px-2 pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {shown.map((item) => (
        <Link key={item.route.path} to={item.href} className={tab} aria-current={item.route.feature === current ? "page" : undefined}>
          <span className="truncate">{item.label}</span>
        </Link>
      ))}
      {overflow ? (
        <>
          <button type="button" className={tab} aria-current={restActive ? "page" : undefined} onClick={() => setMoreOpen(true)}>
            More
          </button>
          <Dialog open={moreOpen} onClose={() => setMoreOpen(false)} title="More">
            <div className="flex flex-col gap-1" onClick={() => setMoreOpen(false)}>
              {rest.map((item) => (
                <Link key={item.route.path} to={item.href} className={navLink} aria-current={item.route.feature === current ? "page" : undefined}>
                  {item.label}
                </Link>
              ))}
            </div>
          </Dialog>
        </>
      ) : null}
    </nav>
  );
}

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
      <div className="flex flex-col items-start gap-3 py-6" role="alert">
        <h1 className="m-0 text-xl font-semibold leading-tight">This screen stopped with an error</h1>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="os-press os-target rounded-md border border-line-strong px-4 text-sm font-medium"
        >
          Reload
        </button>
      </div>
    );
  }
}

function NotFound({ items }: { items: NavItem[] }) {
  const { pathname } = useLocation();
  const start = items[0];
  return (
    <div className="flex flex-col items-start gap-3 py-6">
      <h1 className="m-0 text-xl font-semibold leading-tight">Page not found</h1>
      <p className="m-0 text-text-secondary">
        Nothing opens at <code className="font-mono text-sm break-all">{pathname}</code>.
      </p>
      {start ? (
        <Link to={start.href} className="os-press os-target inline-flex items-center rounded-md border border-line-strong px-4 text-sm font-medium">
          Open {start.label}
        </Link>
      ) : null}
    </div>
  );
}

/** Where the shell shows the watched address read from both endpoints (the release check opens it). */
const WATCH_PATH = "/watch";

function Start() {
  const { identity } = useIdentity();
  return (
    <div className="flex flex-col items-start gap-3 py-6">
      <h1 className="m-0 text-display font-semibold leading-tight">{PRODUCT}</h1>
      <p className="m-0 text-text-secondary">Connect a wallet or watch an address.</p>
      {identity.mode === "watch" ? <WatchSquadron key={identity.key} address={identity.key} /> : null}
    </div>
  );
}

function Page({ items }: { items: NavItem[] }) {
  const match = useMatch();
  const { pathname } = useLocation();

  // "/" with no screen of its own opens the first navigation entry.
  const startHref = pathname === "/" && !match ? items[0]?.href : undefined;
  useEffect(() => {
    if (startHref) navigate(startHref, { replace: true });
  }, [startHref]);

  useEffect(() => {
    document.title = match ? `${match.route.title} · ${PRODUCT}` : PRODUCT;
  }, [match]);

  if (match) {
    const el = match.route.element;
    const node = isValidElement(el) || typeof el !== "function" ? el : createElement(el);
    return <ScreenBoundary resetKey={pathname}>{node}</ScreenBoundary>;
  }
  if (pathname === "/") return startHref ? null : <Start />;
  // The verified watch-only read of the identity's address; "/" belongs to the landing screen.
  if (pathname === WATCH_PATH) return <Start />;
  return <NotFound items={items} />;
}

/** The product's word mark: "OPEN" light, "SQUADRON" heavy, as in the reference entry. */
function WordMark({ className }: { className?: string }) {
  return (
    <span className={`whitespace-nowrap ${className ?? ""}`} aria-hidden="true">
      <span className="os-wordmark-light">Open</span>
      <span className="os-wordmark">Squadron</span>
    </span>
  );
}

/** True once the page has scrolled 4 px: the app bar's hairline shows only then. */
function useScrolled(): boolean {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const read = () => setScrolled(window.scrollY > 4);
    read();
    window.addEventListener("scroll", read, { passive: true });
    return () => window.removeEventListener("scroll", read);
  }, []);
  return scrolled;
}

function Header({ pushed }: { pushed: PushedScreen | null }) {
  const scrolled = useScrolled();
  return (
    <header
      data-scrolled={scrolled || pushed !== null ? "" : undefined}
      className="sticky top-0 z-10 box-border flex h-[calc(var(--layout-appbar-height)+env(safe-area-inset-top))] shrink-0 items-center gap-3 border-b border-transparent bg-surface-base ps-4 pe-3 pt-[env(safe-area-inset-top)] data-[scrolled]:border-line-subtle md:static md:h-auto md:justify-end md:border-b-0 md:px-6 md:pt-4"
    >
      {pushed ? (
        <BackBar screen={pushed} />
      ) : (
        <>
          <Link to="/" aria-label={PRODUCT} className="os-target flex min-w-0 items-center gap-2 text-text-primary md:hidden">
            <Mark className="h-[var(--layout-icon)] w-[var(--layout-icon)] shrink-0" />
            {/* layout.narrowMax (380 px) and below: the mark alone, so the identity control keeps its room. */}
            <WordMark className="max-[380px]:hidden" />
          </Link>
          <span className="flex-1 md:hidden" />
          <IdentityControl />
        </>
      )}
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

  return (
    <PushedProvider api={api}>
      <IdentitySheets>
        <div className="flex min-h-dvh flex-col md:flex-row">
          <KitStyles />
          <aside className="hidden md:sticky md:top-0 md:flex md:h-dvh md:flex-col md:gap-5 md:overflow-y-auto md:border-e md:border-line-subtle md:p-4">
            <Link to="/" className="os-target flex items-center px-3 text-md font-semibold whitespace-nowrap text-text-primary">
              {PRODUCT}
            </Link>
            <SideNav items={items} />
          </aside>

          <div className="flex min-w-0 flex-1 flex-col">
            <Header pushed={shownPushed} />

            <main ref={mainRef} tabIndex={-1} className="flex-1 px-4 pt-4 pb-6 md:px-6 md:pt-0">
              <Page items={items} />
            </main>

            <TabBar items={items} hidden={shownPushed !== null} />
          </div>
        </div>
      </IdentitySheets>
    </PushedProvider>
  );
}
