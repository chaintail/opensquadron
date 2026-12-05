/** S01: connect the key you sign with, or watch an address without a key. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import type { WalletName } from "@solana/wallet-adapter-base";
import { tokens } from "@opensquadron/ui-tokens";
import { Button, KeyText, Mark as KitMark, Sheet, ToneTag, WordMark } from "@opensquadron/ui-web";
import { useIdentity } from "../../app/index.ts";
import { Discovered } from "../squadrons/Discovered.tsx";
import { Chevron, Dots, EyeGlyph, Field, Group, Line, List, Page, RowSkeleton } from "./bridge/ui.tsx";
import { canScan, ScanView } from "./bridge/scan.tsx";
import { isSeedVault, orderWallets, walletSlug, WALLET_SITES } from "./wallets.ts";

const SOURCE_URL = "https://github.com/chaintail/opensquadron";

/** Pads the top so the lockup's centre sits at a fraction of the window height, and lets the footer rest at the bottom. */
function useFrame() {
  const hero = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const fit = () => {
      const h = hero.current;
      const p = page.current;
      if (!h || !p) return;
      const wide = window.matchMedia(`(min-width: ${tokens.layout.desktopMin}px)`).matches;
      const fraction = wide ? 0.24 : 0.18;
      const lockup = h.firstElementChild as HTMLElement | null;
      const half = (lockup?.offsetHeight ?? 0) / 2;
      h.style.paddingTop = "0px";
      const top = h.getBoundingClientRect().top + window.scrollY;
      h.style.paddingTop = `${Math.max(0, Math.round(fraction * window.innerHeight - top - half))}px`;
      const tabbar = document.querySelector<HTMLElement>("nav.os-tabbar");
      const main = p.closest("main");
      // The footer rests `--ob-bottom` above the tab bar (phones) or the window edge (desktop).
      const rest = parseFloat(getComputedStyle(p).getPropertyValue("--ob-bottom")) || 0;
      const chrome = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.offsetHeight : 0;
      const padding = main ? parseFloat(getComputedStyle(main).paddingBottom) : 0;
      p.style.marginBottom = `${chrome + rest - padding}px`;
      p.style.minHeight = `${Math.max(0, window.innerHeight - (p.getBoundingClientRect().top + window.scrollY) - chrome - rest)}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  return { hero, page };
}

function WalletPicker({ onDone }: { onDone: () => void }) {
  const { wallets, wallet, select, connect, disconnect, connecting, connected } = useWallet();
  const { problem, clearProblem } = useIdentity();
  const [pending, setPending] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  // Wallets announce themselves a moment after the page loads; "none found" waits for them.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 400);
    return () => clearTimeout(t);
  }, []);

  const entries = orderWallets(
    wallets
      .filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable)
      .map((w) => ({ name: w.adapter.name as string, icon: w.adapter.icon, installed: w.readyState === WalletReadyState.Installed })),
  );

  useEffect(() => {
    if (pending !== null && connected && wallet?.adapter.name === pending) {
      setPending(null);
      onDone();
    }
  }, [pending, connected, wallet, onDone]);
  useEffect(() => {
    if (problem !== null) setPending(null);
  }, [problem]);

  const choose = useCallback(
    async (name: string) => {
      clearProblem();
      setPending(name);
      if (wallet?.adapter.name === name) {
        await connect().catch(() => undefined);
        return;
      }
      // Switching: end the old session first, so its disconnect event cannot undo the new choice.
      if (connected) await disconnect().catch(() => undefined);
      select(name as WalletName);
    },
    [wallet, connected, select, connect, disconnect, clearProblem],
  );

  const sites = WALLET_SITES.filter((s) => !entries.some((e) => e.name.toLowerCase() === s.name.toLowerCase()));

  if (entries.length === 0 && !waited) return <RowSkeleton rows={2} variant="wallet" testId="s01-loading" />;

  if (entries.length === 0) {
    return (
      <div className="os-card ob-state" data-testid="s01-none">
        <h2 className="os-t-heading">No wallet found in this browser</h2>
        <div className="ob-links">
          {WALLET_SITES.map((s) => (
            <a key={s.name} href={s.url} target="_blank" rel="noreferrer" className="os-t-label">{s.name}</a>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="ob-stack">
      <List label="Wallets" testId="s01-wallets">
        {entries.map((w) => {
          const isPending = pending === w.name && (connecting || problem === null);
          const failed = problem !== null && problem.walletName === w.name;
          return (
            <li key={w.name}>
              <button
                type="button"
                className={pending !== null && !isPending ? "ob-row ob-row--wallet is-dim" : "ob-row ob-row--wallet"}
                disabled={pending !== null && !isPending}
                aria-busy={isPending}
                data-testid={`s01-wallet-${walletSlug(w.name)}`}
                onClick={() => void choose(w.name)}
              >
                <img className="ob-icon" src={w.icon} alt="" width={32} height={32} />
                <span className="ob-row__main">
                  <span className="os-t-label ob-row__name">{w.name}</span>
                  <span className="os-t-caption os-muted">{isPending ? `Approve in ${w.name}` : w.installed ? "Installed" : ""}</span>
                </span>
                {isSeedVault(w.name) ? <ToneTag tone="ink" glyph={null}>Seeker</ToneTag> : null}
                {isPending ? <Dots /> : null}
              </button>
              {failed ? (
                <div className="ob-stack" style={{ padding: "0 var(--spacing-4) var(--spacing-3)" }} data-testid="s01-refused">
                  <Line tone="stop">{`${w.name} did not connect.`}</Line>
                  <Button small onClick={() => void choose(w.name)}>Try again</Button>
                </div>
              ) : null}
            </li>
          );
        })}
        {sites.length > 0 ? (
          <li>
            <button type="button" className="ob-row" aria-expanded={more} data-testid="s01-more" onClick={() => setMore((m) => !m)}>
              <span className="os-t-label">More wallets</span>
              <span className="ob-chev" style={{ marginInlineStart: "auto", transform: more ? "rotate(90deg)" : undefined }}><Chevron /></span>
            </button>
            {more ? (
              <div className="ob-links" style={{ padding: "0 var(--spacing-4)" }}>
                {sites.map((s) => (
                  <a key={s.name} href={s.url} target="_blank" rel="noreferrer" className="os-t-label">{s.name}</a>
                ))}
              </div>
            ) : null}
          </li>
        ) : null}
      </List>
    </div>
  );
}

function WatchSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { watch } = useIdentity();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [scanning, setScanning] = useState(false);
  useEffect(() => {
    if (open) {
      setValue("");
      setInvalid(false);
      setScanning(false);
    }
  }, [open]);
  const submit = (text: string) => {
    if (watch(text)) onClose();
    else setInvalid(true);
  };
  return (
    <>
      <Sheet open={open && !scanning} onClose={onClose} label="Watch an address" title="Watch an address" testId="s01-watch-sheet">
        <form
          className="ob-sheet"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit(value);
          }}
        >
          <Field
            label="Address"
            error={invalid ? "That is not a Solana address." : undefined}
            inputProps={{
              value,
              placeholder: "Paste an address or scan a QR code",
              autoFocus: true,
              onChange: (e) => {
                setValue(e.target.value);
                setInvalid(false);
              },
            }}
            testId="s01-watch-input"
            errorTestId="s01-watch-error"
          />
          <div className="ob-actions">
            {canScan() ? <Button wide onClick={() => setScanning(true)} testId="s01-watch-scan">Scan QR</Button> : null}
            <Button tone="primary" wide type="submit" testId="s01-watch-open">Open</Button>
          </div>
        </form>
      </Sheet>
      {open && scanning ? (
        <ScanView
          hint="Scan QR"
          closeLabel="Close"
          onClose={() => setScanning(false)}
          onRead={(text) => {
            setScanning(false);
            setValue(text);
            submit(text);
          }}
        />
      ) : null}
    </>
  );
}

function KeyChip({ label, address }: { label: string; address: string }) {
  return (
    <div className="os-card ob-keychip" data-testid="s01-key">
      <span className="os-t-label ob-keychip__label">{label}</span>
      <KeyText value={address} />
    </div>
  );
}

export function Connect() {
  const { identity, stopWatching } = useIdentity();
  const { disconnect } = useWallet();
  const { hero, page } = useFrame();
  const [watching, setWatching] = useState(false);
  const [switching, setSwitching] = useState(false);
  const mode = identity.mode;
  useEffect(() => {
    if (mode !== "wallet") setSwitching(false);
  }, [mode]);

  return (
    <Page testId="s01" centre rootRef={page}>
      <header ref={hero} className="ob-hero">
        <div className="ob-lockup">
          <KitMark />
          <WordMark label="OpenSquadron" />
        </div>
        <h1 className="os-t-title">{mode === "none" ? "Connect a wallet" : mode === "wallet" ? "Connected" : "Watching"}</h1>
        {mode === "none" ? <p className="ob-lede os-t-body">Sign with your own key. OpenSquadron never holds it.</p> : null}
      </header>

      {mode === "wallet" ? (
        <>
          <KeyChip label="Your key" address={identity.key} />
          {switching ? (
            <WalletPicker onDone={() => setSwitching(false)} />
          ) : (
            <div className="ob-actions">
              <Button onClick={() => setSwitching(true)} testId="s01-switch">Switch wallet</Button>
              <Button tone="danger" onClick={() => void disconnect().catch(() => undefined)} testId="s01-disconnect">Disconnect</Button>
            </div>
          )}
        </>
      ) : null}

      {mode === "watch" ? (
        <>
          <KeyChip label="Watch only" address={identity.key} />
          <div className="ob-actions">
            <Button onClick={stopWatching} testId="s01-stop-watching">Stop watching</Button>
          </div>
        </>
      ) : null}

      {mode === "none" || mode === "watch" ? <WalletPicker onDone={() => undefined} /> : null}

      {mode === "none" ? (
        <List label="Watch an address">
          <li>
            <button type="button" className="ob-row ob-row--wallet" data-testid="s01-watch" onClick={() => setWatching(true)}>
              <EyeGlyph />
              <span className="os-t-label">Watch an address</span>
              <span style={{ marginInlineStart: "auto" }}><Chevron /></span>
            </button>
          </li>
        </List>
      ) : null}

      {mode !== "none" ? (
        <Group title="Squadrons for this key" testId="s01-squadrons">
          <Discovered />
        </Group>
      ) : null}

      <footer className="ob-footer os-t-caption">
        <span>Open source. Apache 2.0.</span>
        <a href={SOURCE_URL} target="_blank" rel="noreferrer">Source</a>
      </footer>

      <WatchSheet open={watching} onClose={() => setWatching(false)} />
    </Page>
  );
}
