import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as Key, ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Glyph, Sheet } from "@opensquadron/ui-web";
import { isAddress, shortAddress } from "./address.ts";
import { routes } from "./discover.ts";
import { useIdentity } from "./identity.tsx";
import { findDestinations } from "./quickFind.ts";
import type { Destination, FindScope } from "./quickFind.ts";
import { Link, navigate, useLocation, useMatch } from "./router.tsx";
import { useSettings } from "./SettingsProvider.tsx";
import "./quickFind.css";

const Launcher = createContext<((trigger?: HTMLElement) => boolean) | null>(null);

function Lens() {
  return <svg className="os-glyph" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeLinecap="round" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6.75" /><path d="m15.5 15.5 5 5" />
  </svg>;
}

export function FindButton({ phone = false }: { phone?: boolean }) {
  const launch = useContext(Launcher);
  if (!launch) return null;
  return (
    <button type="button" onClick={event => launch(event.currentTarget)} aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k"
      className={phone ? "os-find-launch os-find-launch--phone os-only-p" : "os-find-launch"}
      data-testid={phone ? "more-find" : "shell-find"}>
      <Lens />
      <span>Quick find</span>
      {phone ? <Glyph name="right" /> : <kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>}
    </button>
  );
}

function isShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey === event.metaKey ||
    event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return false;
  return !event.composedPath().some(el => el instanceof HTMLElement &&
    (el.isContentEditable || el.matches("input, textarea, select, [role=textbox], [role=searchbox], [role=combobox]")));
}

interface CurrentSquad {
  multisig: string;
  name: string;
  mayPropose: boolean;
  mayVote: boolean;
  vaultIndexes: number[];
}

export function QuickFind({ children, squad, pushed }: { children: ReactNode; squad: CurrentSquad | null; pushed: boolean }) {
  const location = useLocation();
  const route = useMatch()?.route;
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const wallet = useWallet();
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  // Secondary routes include proposal review, signing and draft previews. Keep the
  // shortcut off those pages, editors, first-run screens and wallet handoffs.
  // A site can also bring an inline request into the Apps screen at any time.
  const available = !pushed && !wallet.connecting && !wallet.disconnecting && !location.hash &&
    (location.pathname === "/more" || (route?.nav && !["connect", "import", "apps"].includes(route.feature)));
  const launch = useCallback((trigger?: HTMLElement) => {
    if (!available || document.querySelector("dialog[open], [aria-modal=true], [role=alertdialog], [role=dialog]:not([hidden])")) return false;
    setOpener(trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : document.body));
    return true;
  }, [available]);

  useEffect(() => {
    if (!available || opener) return;
    const shortcut = (event: KeyboardEvent) => {
      if (isShortcut(event) && launch()) event.preventDefault();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [available, opener, launch]);

  // Drop the whole search, including the input element, before a different
  // identity, network or destination paints. Do not add history entries.
  useLayoutEffect(() => {
    setOpener(null);
  }, [available, location, identity, squad?.multisig, settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary]);
  const current = squad && isAddress(squad.multisig) ? squad : null;
  const scope: FindScope = {
    multisig: current?.multisig ?? null,
    canSign: identity.mode === "wallet" && wallet.connected && !!wallet.signTransaction,
    pairReady: pair.ok,
    mayPropose: current?.mayPropose ?? false,
    mayVote: current?.mayVote ?? false,
    vaultIndexes: current?.vaultIndexes ?? [],
    mainnet: settings.network === "mainnet-beta",
  };
  return (
    <Launcher.Provider value={available ? launch : null}>
      {children}
      {available && opener && <Finder scope={scope} name={current?.name} opener={opener} close={() => setOpener(null)} />}
    </Launcher.Provider>
  );
}

function Finder({ scope, name, opener, close }: { scope: FindScope; name: string | undefined; opener: HTMLElement; close: () => void }) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const groups = findDestinations(routes, scope, query);
  const options = groups.flatMap(g => g.options);
  const selected = Math.min(cursor, options.length - 1);
  const active = options[selected];
  const short = scope.multisig && shortAddress(scope.multisig);
  const help = groups[0]?.label === "Getting started";
  const settings = help && options.find(item => item.feature === "settings" && item.href === "/settings");
  const fallback = !active && findDestinations(routes, scope, "").flatMap(g => g.options)
    .find(item => item.feature === (short ? "proposals" : "squadrons"));
  const describe = scope.multisig ? "Find a page or proposal #" : "Find a page";

  useEffect(() => {
    // Sheet opens its native dialog first. The editable control now owns focus,
    // including while an option is selected with the arrow keys.
    input.current?.focus({ preventScroll: true });
    const dialog = input.current?.closest("dialog");
    const view = window.visualViewport;
    if (!dialog) return;
    const tab = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return;
      const stops = Array.from(dialog.querySelectorAll<HTMLElement>("input,a[href],button:not([tabindex='-1'])"));
      const next = stops.indexOf(document.activeElement as HTMLElement) + (event.shiftKey ? -1 : 1);
      event.preventDefault();
      stops[(next + stops.length) % stops.length]?.focus();
    };
    dialog.addEventListener("keydown", tab);
    const resize = () => {
      if (!view) return;
      dialog.style.setProperty("--find-view", view.height + "px");
      dialog.style.setProperty("--find-bottom", Math.max(0, window.innerHeight - view.height - view.offsetTop) + "px");
    };
    resize();
    view?.addEventListener("resize", resize);
    view?.addEventListener("scroll", resize);
    return () => {
      dialog.removeEventListener("keydown", tab);
      view?.removeEventListener("resize", resize);
      view?.removeEventListener("scroll", resize);
    };
  }, []);

  useLayoutEffect(() => {
    if (selected === 0 && list.current) list.current.scrollTop = 0;
    else document.getElementById(id + selected)?.scrollIntoView({ block: "nearest" });
  }, [selected, query, id]);

  const dismiss = (target?: Destination) => {
    input.current?.closest("dialog")?.close();
    close();
    if (target) {
      navigate(target.href);
      document.querySelector("main")?.focus({ preventScroll: true });
    } else if (opener.isConnected) opener.focus({ preventScroll: true });
  };
  const change = (q: string) => {
    setQuery(q);
    setCursor(0);
    input.current?.focus({ preventScroll: true });
  };
  const onKeyDown = (e: Key<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (active && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setCursor((selected + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else if (e.key === "Enter" && active) {
      e.preventDefault();
      dismiss(active);
    }
  };

  let offset = 0;
  return (
    <Sheet open title="Quick find" label="Quick find" testId="quick-find" onClose={() => dismiss()}>
      <div className="os-find">
        <div className="os-find-scope os-t-caption">
          <span id={id + "scope"}>
            <Glyph name={short ? "cube" : "apps"} />
            {short && name && name !== short ? <bdi>{name}</bdi> : null}
            <span>{short ?? "All pages"}</span>
          </span>
          <button type="button" aria-pressed={help} onClick={() => change(help ? "" : "help")}>Help</button>
        </div>
        <div className="os-find-input">
          <Lens />
          <input ref={input} type="text" inputMode="search" enterKeyHint="go" role="combobox" aria-label={describe}
            placeholder={describe} autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off" maxLength={96}
            aria-expanded="true" aria-autocomplete="list" aria-controls={id} aria-describedby={id + "scope"}
            aria-activedescendant={active ? id + selected : undefined} value={query}
            onChange={e => change(e.currentTarget.value)} onKeyDown={onKeyDown} />
          {query && <button type="button" aria-label="Clear search" onClick={() => change("")}><Glyph name="close" /></button>}
        </div>
        {help && (
          <div className="os-find-tip os-t-caption">
            <p>{scope.multisig
              ? "Type # and a proposal number to open it. Use Search in Proposals for a memo, address or amount."
              : "Open Squadrons to add a multisig by address. You can explore it without connecting a wallet."}</p>
            {settings && <Link to={settings.href + "?help=setup"}>Help and setup</Link>}
          </div>
        )}
        <div className="os-sr" role="status">{options.length === 1 ? "1 result" : options.length + " results"}</div>
        <div className="os-find-list" ref={list} id={id} role="listbox" aria-label="Destinations">
          {groups.map(g => (
            <div key={g.label} role="group" aria-label={g.label}>
              <div className="os-find-group os-t-caption" aria-hidden="true">{g.label}</div>
              {g.options.map(item => {
                const index = offset++;
                return (
                  <button type="button" id={id + index} key={item.href} role="option" aria-selected={selected === index}
                    tabIndex={-1} className="os-find-row" onMouseDown={e => e.preventDefault()} onClick={() => dismiss(item)}>
                    <span className="os-find-icon"><Glyph name={item.icon} /></span>
                    <span className="os-find-item">
                      <span className="os-t-label">{item.title}</span>
                      {item.hint && <span className="os-t-caption">{item.hint}</span>}
                    </span>
                    <Glyph name="right" />
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {!active && <div className="os-find-empty">
          <strong className="os-t-label">No matching pages</strong>
          <p className="os-t-body-small">{scope.multisig
            ? "Try a proposal number like #6. Search memos and amounts in Proposals."
            : "Open a squadron to find proposals and treasury tools."}</p>
          {fallback && <button type="button" className="os-btn os-btn--quiet" onClick={() => dismiss(fallback)}>
            Open {fallback.title}
          </button>}
        </div>}
        <div className="os-find-keys os-t-caption" aria-hidden="true">
          <span>↑ ↓ to move</span><span>Enter to open</span><span>Esc to close</span>
        </div>
      </div>
    </Sheet>
  );
}
