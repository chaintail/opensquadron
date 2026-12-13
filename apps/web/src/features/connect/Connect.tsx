/** S01: connect the key you sign with, or watch an address without a key. */
import { useCallback, useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import type { WalletName } from "@solana/wallet-adapter-base";
import { Button, Glyph, KeyText, Sheet, ToneTag } from "@opensquadron/ui-web";
import { Link, navigate, useIdentity, useSettings } from "../../app/index.ts";
import { parseSquadronInput, proposalPath } from "../squadrons/book.ts";
import { Discovered } from "../squadrons/Discovered.tsx";
import { Chevron, Dots, Field, Group, Line, List, Page, RowSkeleton } from "./bridge/ui.tsx";
import { canScan, ScanView } from "./bridge/scan.tsx";
import { isSeedVault, orderWallets, walletSlug, WALLET_SITES } from "./wallets.ts";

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
      if (pending || connecting) return;
      clearProblem();
      setPending(name);
      if (wallet?.adapter.name === name) {
        await connect().catch(() => undefined);
        return;
      }
      // Switching: end the old session first, so its disconnect event cannot undo the new choice.
      if (connected) {
        try {
          await disconnect();
        } catch {
          setPending(null);
          return;
        }
      }
      select(name as WalletName);
    },
    [pending, connecting, wallet, connected, select, connect, disconnect, clearProblem],
  );

  const sites = WALLET_SITES.filter((s) => !entries.some((e) => e.name.toLowerCase() === s.name.toLowerCase()));

  if (entries.length === 0 && !waited) return <RowSkeleton rows={2} variant="wallet" testId="s01-loading" />;

  if (entries.length === 0) {
    return (
      <div className="os-card ob-state" data-testid="s01-none">
        <h2 className="os-t-heading">No wallet found in this browser</h2>
        <p className="os-t-body-small">Open this page in your wallet’s browser, install a wallet below, or watch a public address.</p>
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
                disabled={pending !== null || connecting}
                aria-busy={isPending}
                data-testid={`s01-wallet-${walletSlug(w.name)}`}
                onClick={() => void choose(w.name)}
              >
                <img className="ob-icon" src={w.icon} alt="" width={32} height={32} />
                <span className="ob-row__main">
                  <span className="os-t-label ob-row__name">{w.name}</span>
                  <span className="os-t-caption os-muted">{isPending ? `Approve in ${w.name}` : w.installed ? "Installed" : "Open wallet"}</span>
                </span>
                {isSeedVault(w.name) ? <ToneTag tone="ink" glyph={null}>Seeker</ToneTag> : null}
                {isPending ? <Dots /> : <Chevron />}
              </button>
              {isPending ? <div className="ob-row-note"><Line live>Finish connecting in your wallet or dismiss the request there.</Line></div> : null}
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
  const { settings } = useSettings();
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
  const target = parseSquadronInput(value);
  const proposal = target.ok ? target.proposal : undefined;
  const otherNetwork = !!proposal && settings.network !== "mainnet-beta";
  const submit = (text: string) => {
    const parsed = parseSquadronInput(text);
    if (parsed.ok && parsed.proposal) {
      if (settings.network !== "mainnet-beta") return;
      onClose();
      navigate(proposalPath(parsed.multisig, parsed.proposal));
    } else if (parsed.ok && watch(parsed.multisig)) onClose();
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
            label="Address or squadron link"
            hint={proposal ? "Open this public Mainnet proposal without changing your watched address." : "Use a public Solana address or proposal link. A watched address cannot sign."}
            error={otherNetwork ? "Switch to Mainnet in Settings to open this proposal." :
              invalid ? "That is not a Solana address." : undefined}
            inputProps={{
              value,
              placeholder: "Paste a public address or link",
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
            <Button tone="primary" wide type="submit" disabled={otherNetwork} testId="s01-watch-open">
              {proposal ? "Open proposal #" + proposal : "Open"}
            </Button>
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
            setInvalid(false);
            const scan = parseSquadronInput(text);
            if (!scan.ok || !scan.proposal) submit(text);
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
  const [watching, setWatching] = useState(false);
  const [switching, setSwitching] = useState(false);
  const mode = identity.mode;
  useEffect(() => {
    if (mode !== "wallet") setSwitching(false);
  }, [mode]);

  return (
    <Page testId="s01" centre>
      <header className="ob-hero">
        <span className="ob-choice-icon"><Glyph name={mode === "watch" ? "eye" : "wallet"} /></span>
        <h1 className="os-t-title">{mode === "none" ? "Connect a wallet" : mode === "wallet" ? "Connected" : "Watching"}</h1>
        <p className="ob-lede os-t-body">
          {mode === "none" ? "Find squadrons for your wallet. Connecting doesn’t sign a transaction." :
            mode === "watch" ? "You can view balances and proposals. Connect your own wallet to sign." :
            "Your wallet is connected. Each squadron sets its own permissions."}
        </p>
      </header>

      {mode === "wallet" ? (
        <>
          <KeyChip label="Your key" address={identity.key} />
          {switching ? (
            <div className="ob-stack">
              <WalletPicker onDone={() => setSwitching(false)} />
              <Button tone="quiet" onClick={() => setSwitching(false)}>Cancel switch</Button>
            </div>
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
            <Button onClick={() => setWatching(true)} testId="s01-watch-another">Watch another</Button>
            <Button onClick={stopWatching} testId="s01-stop-watching">Stop watching</Button>
          </div>
        </>
      ) : null}

      {mode === "none" ? <WalletPicker onDone={() => undefined} /> : null}

      {mode === "none" ? (
        <List label="Watch an address">
          <li>
            <button type="button" className="ob-row ob-row--wallet" data-testid="s01-watch" onClick={() => setWatching(true)}>
              <span className="ob-choice-icon"><Glyph name="eye" /></span>
              <span className="ob-row__main">
                <span className="os-t-label">Watch an address</span>
                <span className="os-t-caption os-muted">Read only, no wallet needed.</span>
              </span>
              <span style={{ marginInlineStart: "auto" }}><Chevron /></span>
            </button>
          </li>
        </List>
      ) : null}

      {mode !== "none" ? (
        <Group title="Squadrons for this key" testId="s01-squadrons">
          <Discovered key={identity.key} />
        </Group>
      ) : null}

      <Link className="os-btn os-btn--line" to="/squadrons" data-testid="s01-open">
        {mode === "none" ? "Add a squadron by address" : "Open or add a squadron"} <Glyph name="right" />
      </Link>

      {mode === "watch" ? (
        <Group title="Connect your wallet">
          <Line>Connecting will end watch mode.</Line>
          <WalletPicker onDone={() => undefined} />
        </Group>
      ) : null}

      <footer className="ob-footer os-t-caption">
        <span>Licensed under AGPL-3.0</span>
        <a href="https://github.com/chaintail/opensquadron" target="_blank" rel="noopener noreferrer">View source</a>
      </footer>
      <WatchSheet open={watching} onClose={() => setWatching(false)} />
    </Page>
  );
}
