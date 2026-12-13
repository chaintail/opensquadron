/**
 * History router over the folder-registered routes.
 *
 * Screens use `Link`, `useNavigate`, `useParams` and `useLocation` from `src/app/index.ts`.
 * Parameters stay known after leaving a page (`useStickyParams`), so navigation can keep pointing
 * at the squadron that was open last.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { AnchorHTMLAttributes, MouseEvent, ReactNode, RefObject } from "react";
import type { Route } from "./registry.ts";
import { previousPage, scrubPrevious } from "./navigationHistory.ts";
import { isNestedReview, matchRoute } from "./match.ts";
import type { Match, Params } from "./match.ts";

export interface Location {
  pathname: string;
  search: string;
  hash: string;
}

const listeners = new Set<() => void>();
let snapshot: Location | null = null;

function readLocation(): Location {
  const { pathname, search, hash } = window.location;
  if (!snapshot || snapshot.pathname !== pathname || snapshot.search !== search || snapshot.hash !== hash) {
    snapshot = { pathname, search, hash };
  }
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onPop = () => listener();
  window.addEventListener("popstate", onPop);
  window.addEventListener("hashchange", onPop);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", onPop);
    window.removeEventListener("hashchange", onPop);
  };
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  const url = new URL(to, window.location.href);
  const current = window.location.pathname + window.location.search + window.location.hash;
  const prev = previousPage(current);
  const state = scrubPrevious(window.history.state);
  if (url.origin !== window.location.origin) {
    if (prev !== current) window.history.replaceState(state, "", prev);
    window.location.assign(url.toString());
    return;
  }
  const next = url.pathname + url.search + url.hash;
  if (next === current) return;
  if (options.replace || prev === next) {
    window.history.replaceState(state, "", next);
  } else {
    // Remove a preview from the original history entry before leaving it, too.
    if (current !== prev || state !== window.history.state) window.history.replaceState(state, "", prev);
    window.history.pushState({ osPrev: prev }, "", next);
  }
  for (const l of listeners) l();
}

interface RouterState {
  location: Location;
  match: Match | null;
  sticky: Params;
}

const RouterContext = createContext<RouterState | null>(null);

function useRouterState(): RouterState {
  const state = useContext(RouterContext);
  if (!state) throw new Error("Router hooks need the app shell");
  return state;
}

export function RouterProvider({ routes, children }: { routes: readonly Route[]; children: ReactNode }) {
  const location = useSyncExternalStore(subscribe, readLocation, readLocation);
  const match = useMemo(() => matchRoute(routes, location.pathname), [routes, location.pathname]);
  const stickyRef = useRef<Params>({});
  const readOnly = isNestedReview(match?.route.path, location.search);
  const sticky = useMemo<Params>(() => {
    // The detail still receives its exact parameters. The shell neither opens the target
    // nor starts its member queue. Return to the previous navigation context on exit.
    if (readOnly) return {};
    if (match && Object.keys(match.params).length > 0) stickyRef.current = { ...stickyRef.current, ...match.params };
    return stickyRef.current;
  }, [match, readOnly]);
  const value = useMemo(() => ({ location, match, sticky }), [location, match, sticky]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useLocation(): Location {
  return useRouterState().location;
}

export function useMatch(): Match | null {
  return useRouterState().match;
}

/** Parameters of the current route, for example `{ multisig, index }`. */
export function useParams(): Params {
  return useRouterState().match?.params ?? {};
}

/** The last value seen for every parameter, merged with the current route's. */
export function useStickyParams(): Params {
  return useRouterState().sticky;
}

export function useNavigate(): typeof navigate {
  return navigate;
}

function isPlainLeftClick(e: MouseEvent<HTMLAnchorElement>): boolean {
  return e.button === 0 && !e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && !e.defaultPrevented;
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  to: string;
  replace?: boolean;
}

/** An anchor that changes pages without a reload. Modified clicks and other origins behave as plain links. */
export function Link({ to, replace, onClick, target, ...rest }: LinkProps) {
  const handle = useCallback(
    (e: MouseEvent<HTMLAnchorElement>) => {
      onClick?.(e);
      if (!isPlainLeftClick(e) || (target !== undefined && target !== "_self")) return;
      const url = new URL(to, window.location.href);
      if (url.origin !== window.location.origin) return;
      e.preventDefault();
      navigate(to, replace ? { replace } : {});
    },
    [onClick, target, to, replace],
  );
  return <a href={to} target={target} onClick={handle} {...rest} />;
}

/** Scrolls to the top and moves focus to the page on a forward navigation, not on the first render. */
export function usePageArrival(target: RefObject<HTMLElement | null>): void {
  const { pathname } = useLocation();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    window.scrollTo({ top: 0 });
    target.current?.focus({ preventScroll: true });
  }, [pathname, target]);
}
