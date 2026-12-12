import { useEffect, useId, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, Glyph, KitStyles, Sheet, shortKey } from "@opensquadron/ui-web";
import { Link, navigate, ReadErrorText, useIdentity, useOpenConnection, useOpenIdentity, useParams, useSettings } from "../../app/index.ts";
import { useSquadron } from "../../data/api/index.ts";
import { AppRequestReview } from "../import/ImportScreen.tsx";
import { useCompanion } from "./companion.ts";
import { labelOf, originLabel, parseSite, SITES, validVault } from "./sites.ts";
import type { Site, Vault } from "./sites.ts";
import "./apps.css";

function SymbolTile({ kind }: { kind: Site["kind"] }) {
  return (
    <span className={`os-apps-symbol is-${kind}`} aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
        {kind === "swap" ? <>
          <path d="m22 4 5 5-5 5M27 9H13a8 8 0 0 0-8 8M10 28l-5-5 5-5M5 23h14a8 8 0 0 0 8-8" />
        </> : kind === "lending" ? <>
          <path d="M4 12 16 5l12 7H4Zm4 5v5m8-5v5m8-5v5M4 27h24" />
        </> : kind === "liquidity" ? <>
          <path d="M26 18a10 10 0 1 1-20 0C6 12 16 3 16 3s10 9 10 15Z" />
          <path d="M11 19a5 5 0 0 0 5 5" />
        </> : <>
          <circle cx="16" cy="16" r="12"/><ellipse cx="16" cy="16" rx="5" ry="12"/><path d="M4 16h24"/>
        </>}
      </svg>
    </span>
  );
}

export default function Apps() {
  const { multisig = "" } = useParams();
  const { settings } = useSettings();
  const { identity } = useIdentity();
  const subject = identity.mode === "none" ? null : identity.key;
  const scope = JSON.stringify([multisig, settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary,
    identity.mode, subject, identity.mode === "wallet" ? identity.walletName : null]);
  return (
    <section className="os-apps" data-testid="apps" aria-label="Apps">
      <KitStyles />
      <AppsHome key={scope} multisig={multisig} />
    </section>
  );
}

function AppsHome({ multisig }: { multisig: string }) {
  const squadron = useSquadron({ multisig });
  const { identity } = useIdentity();
  const { settings, pair } = useSettings();
  const wallet = useWallet();
  const [selection, setSelection] = useState<number | null>(null);
  const data = squadron.data;
  const vaults = data?.vaults ?? [];
  const vault = selection === null ? vaults[0] : vaults.find((v) => v.index === selection);
  const index = vault?.index;
  useEffect(() => {
    if (index !== undefined) setSelection((s) => s ?? index);
  }, [index]);

  if (squadron.isPending) return <div className="os-card os-apps-status os-t-body" role="status">Loading vaults…</div>;
  if (!data || squadron.isError || data.multisig !== multisig) return (
    <div className="os-card os-apps-status">
      <h1 className="os-t-title">Apps</h1>
      <p role="alert" className="os-t-body"><ReadErrorText error={squadron.error} fallback="Couldn’t confirm this squadron’s vaults." /></p>
      <Button onClick={() => void squadron.refetch()} loading={squadron.isFetching}>Try again</Button>
    </div>
  );
  if (!vault) return (
    <div className="os-card os-apps-status">
      <h1 className="os-t-title">Choose a vault</h1>
      <p className="os-t-body">The selected vault is unavailable. Check this squadron before connecting a site.</p>
      {vaults.length ? <Button onClick={() => setSelection(vaults[0]!.index)}>Use {labelOf(vaults[0]!)}</Button>
        : <Button onClick={() => void squadron.refetch()} loading={squadron.isFetching}>Refresh vaults</Button>}
      <Link to={`/s/${multisig}`} className="os-btn os-btn--secondary">Back to overview</Link>
    </div>
  );

  if (!validVault(multisig, vaults, vault)) {
    const other = vaults.find((item) => validVault(multisig, vaults, item));
    return (
      <div className="os-card os-apps-status" data-testid="apps-vault-error">
        <h1 className="os-t-title">Check your vault</h1>
        <p role="alert" className="os-t-body">We couldn’t verify the address for Vault {vault.index}. Refresh before sharing an address or opening a site.</p>
        <Button onClick={() => void squadron.refetch()} loading={squadron.isFetching}>Refresh vaults</Button>
        {other && <Button onClick={() => setSelection(other.index)}>Use {labelOf(other)}</Button>}
        <Link to={`/s/${multisig}`} className="os-btn os-btn--secondary">Back to overview</Link>
      </div>
    );
  }

  const connected = identity.mode === "wallet" && wallet.connected && !wallet.disconnecting &&
    wallet.publicKey?.toBase58() === identity.key && !!wallet.signTransaction;
  const canPropose = identity.mode === "wallet" && data.members.some((m) => m.key === identity.key && m.initiate);
  const condition = settings.network !== "mainnet-beta" ? "network"
    : !connected ? "wallet"
    : !canPropose ? "permission"
    : !pair.ok ? "providers" : "ok";
  return <Directory key={JSON.stringify([vault.index, vault.address, condition])} {...{ multisig, vaults, vault, condition }}
    onSelect={setSelection} />;
}

type Condition = "ok" | "network" | "wallet" | "permission" | "providers";
const explanation: Record<Condition, string> = {
  network: "The companion supports Solana mainnet. This squadron is on Devnet.",
  wallet: "Connect a member wallet to propose transactions from this site.",
  permission: "This member can’t create proposals. Choose a wallet with the Propose permission.",
  providers: "Choose two independent mainnet providers before connecting a vault.",
  ok: "The companion opens this site in a new tab. Confirm the address there to let it request a proposal.",
};

function Directory({ multisig, vault, vaults, onSelect, condition }: {
  multisig: string; vault: Vault; vaults: readonly Vault[]; onSelect: (index: number) => void; condition: Condition;
}) {
  const { settings } = useSettings();
  const { open, session, close, installed, notice, answer, returnToSite } = useCompanion(settings, vault, condition === "ok");
  const [chosen, setChosen] = useState<Site | null>(null);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState("");
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const connection = useOpenConnection();
  const identity = useOpenIdentity();
  const input = useId();
  const key = useRef<HTMLElement>(null);
  const inputError = useId();
  const importPath = `/s/${multisig}/import?vault=${vault.index}`;
  useEffect(() => {
    if (copy !== "copied") return;
    const timer = window.setTimeout(() => setCopy("idle"), 2500);
    return () => clearTimeout(timer);
  }, [copy]);

  async function copyAddress() {
    try { await navigator.clipboard.writeText(vault.address); setCopy("copied"); }
    catch {
      setCopy("manual");
      if (key.current) {
        const range = document.createRange();
        range.selectNodeContents(key.current);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }
    }
  }

  if (session?.request) {
    const request = session.request;
    const { transaction, id, receivedAt, isCurrent } = request;
    const disconnect = (path?: string) => {
      if (!answer(request, null)) return;
      close();
      if (path) navigate(path);
    };
    return (
      <AppRequestReview key={id} {...{ multisig, transaction }} vaultIndex={vault.index} vaultAddress={vault.address}
        grant={{ receivedAt, isCurrent, disconnect }} origin={session.site.origin}
        onReject={() => answer(request, null)} onResult={(result) => answer(request, result)} />
    );
  }

  return (
    <div className="os-apps-page">
      <header className="os-apps-heading">
        <h1 className="os-t-title">Apps</h1>
        {!session ? <Link to={importPath} className="os-btn os-btn--secondary" data-testid="apps-import">
          <Glyph name="paste" /> Import transaction
        </Link> : null}
      </header>

      <div className="os-card os-apps-vault" data-testid="apps-vault">
        <span className="os-apps-vault-mark"><Glyph name="cube" /></span>
        <div className="os-apps-vault-name">
          <span className="os-t-caption os-muted">{settings.network === "devnet" ? "Solana devnet" : "Solana mainnet"} · Vault {vault.index}</span>
          {vaults.length > 1 && !session ? (
            <label className="os-apps-picker">
              <span className="os-t-heading">{labelOf(vault)}</span>
              <Glyph name="caret" />
              <select aria-label="Choose a vault" value={vault.index} data-testid="apps-vault-select"
                onChange={(e) => onSelect(Number(e.currentTarget.value))}>
                {vaults.map((v) => <option key={v.index} value={v.index}>{labelOf(v)} · {shortKey(v.address)}</option>)}
              </select>
            </label>
          ) : <span className="os-t-heading">{labelOf(vault)}</span>}
        </div>
        <div className="os-apps-account">
          <code className="os-t-mono-small" data-testid="apps-key" ref={key}>{vault.address}</code>
          <Button tone="quiet" small onClick={() => void copyAddress()} testId="apps-copy"
            aria-label={copy === "copied" ? "Copied vault address" : "Copy vault address"} glyph={copy === "copied" ? "check" : "copy"}>
            {copy === "copied" ? "Copied" : "Copy"}
          </Button>
        </div>
        {copy === "manual" ? <p className="os-t-caption os-muted" role="status">Copy the selected address with your device’s Copy action.</p> : null}
      </div>

      {notice ? <p className="os-t-body os-apps-note" role="status" data-testid="apps-notice">{notice}</p> : null}
      {session ? (
        <section className="os-card os-apps-session" data-testid="apps-session" data-stage={session.stage}>
          <SymbolTile kind={session.site.kind} />
          <div>
            <span className="os-t-caption os-muted">{session.stage === "opening" ? "Checking network" : session.stage === "permission" ? "Permission needed" : "Connected"}</span>
            <h2 className="os-t-heading">{session.site.origin}</h2>
            <p className="os-t-body os-muted">{session.stage === "opening" ? "Verifying the network with both RPC providers."
              : session.stage === "permission" ? "Open the companion in the site’s toolbar. Check the site and vault, then share the address."
              : "Choose OpenSquadron in the site’s wallet list. Each request returns here for review."}</p>
            <p className="os-t-caption os-muted">Leaving Apps or reloading the site ends this connection. It expires after 15 minutes.</p>
          </div>
          <div className="os-apps-controls">
            {session.stage !== "opening" && <Button tone="primary" onClick={returnToSite}>Return to site</Button>}
            <Button onClick={() => close(session.stage === "connected" ? "Disconnected from the site." : "Connection cancelled.")} testId="apps-end">
              {session.stage === "connected" ? "Disconnect" : "Cancel"}
            </Button>
          </div>
        </section>
      ) : (
        <>
          <section className="os-apps-section" aria-labelledby="apps-directory">
            <h2 id="apps-directory" className="os-t-heading">Explore Solana</h2>
            <div className="os-apps-grid">
              {SITES.map((site) => (
                <button key={site.origin} type="button" className="os-card os-apps-tile" onClick={() => setChosen(site)}
                  data-testid={`apps-site-${site.kind}`}>
                  <SymbolTile kind={site.kind} />
                  <span className="os-apps-tile-text">
                    <strong className="os-t-heading">{site.name}</strong>
                    <span className="os-t-body os-muted">{site.detail}</span>
                    <span className="os-t-caption os-muted">{originLabel(site.origin)}</span>
                  </span>
                  <Glyph name="right" />
                </button>
              ))}
            </div>
          </section>
          <form className="os-card os-apps-custom" noValidate onSubmit={(event) => {
            event.preventDefault();
            const target = parseSite(custom);
            if (!target) { setError("Enter an HTTPS domain such as jup.ag. Leave out paths, links with sign-in details and port numbers."); return; }
            setError("");
            setChosen(target);
          }}>
            <label className="os-t-heading" htmlFor={input}>Open another site</label>
            <div className="os-apps-address">
              <input className="os-t-body" type="text" inputMode="url" placeholder="Enter a domain" autoCapitalize="none"
                autoComplete="off" spellCheck={false} value={custom} maxLength={270} data-testid="apps-url" id={input}
                aria-invalid={!!error} aria-describedby={error ? inputError : undefined}
                onChange={(e) => { setCustom(e.currentTarget.value); setError(""); }} />
              <Button type="submit" testId="apps-check-site">Review</Button>
            </div>
            {error ? <p role="alert" id={inputError} className="os-t-caption os-apps-error">{error}</p> : null}
          </form>
          <details className="os-apps-guide" data-testid="apps-guide">
            <summary className="os-t-body"><Glyph name="key" /> How vault connections work <Glyph name="caret" /></summary>
            <p className="os-t-body">A site can ask for a proposal. Only a member with permission can create it. Voting and execution happen separately in OpenSquadron.</p>
            {installed ? <>
              <p className="os-t-body">Review one transfer or a supported Jupiter swap. The route, accounts and minimum must match a fresh check. Added fee instructions require a separate swap.</p>
              <p className="os-t-body">The desktop companion shares the selected vault’s public address after you approve the site. Some apps expect an instant signature and may show an error after a proposal is created. Check your queue before trying again.</p>
            </> : (
              <p className="os-t-body">This browser opens sites in a separate tab. It won’t share your vault automatically. If a site can export an unsigned transfer, set your vault as its account and use Import transaction to review the file or text here.</p>
            )}
            <p className="os-t-body">In the iPhone and Android apps, open Apps and choose OpenSquadron in a site’s wallet list. Site support varies. Unsupported instructions and requests for personal signatures are declined.</p>
          </details>
        </>
      )}

      <Sheet open={!!chosen} onClose={() => setChosen(null)} label="Review site" title="Review site" testId="apps-review-site">
        {chosen ? (
          <div className="os-apps-review">
            <div className="os-apps-review-site">
              <SymbolTile kind={chosen.kind} />
              <div>
                <h2 className="os-t-heading">{chosen.name}</h2>
                <p className="os-t-body" data-testid="apps-origin">{chosen.origin}</p>
              </div>
            </div>
            {chosen.kind === "site" ? <p className="os-t-body os-apps-caution">You entered this domain. Check every character before opening it.</p> : null}
            <div className="os-apps-destination">
              <span className="os-t-label">{vault.name?.trim() ? `${vault.name.trim()} · ` : ""}Vault {vault.index}</span>
              <code className="os-t-mono-small">{vault.address}</code>
            </div>
            <p className="os-t-body">{installed ? explanation[condition] : "This site opens in a separate tab. Your vault stays disconnected. You can review an unsigned transaction here using Import."}</p>
            {installed && condition === "ok" && <>
              <p className="os-t-caption os-muted">A site that expects an instant signature may show an error after you create a proposal. Check Proposals before trying again.</p>
              <Button wide tone="primary" testId="apps-connect" onClick={() => { setChosen(null); void open(chosen); }}>Open with companion</Button>
            </>}
            {installed && (condition === "wallet" || condition === "permission" || condition === "providers") && (
              <Button wide tone="primary" onClick={() => { setChosen(null); if (condition === "providers") connection(); else identity(); }}>
                {condition === "providers" ? "Review providers" : condition === "wallet" ? "Connect a wallet" : "Switch wallet"}
              </Button>
            )}
            <a className={`os-btn os-btn--${installed ? "secondary" : "primary"}`} href={chosen.origin + "/"}
              target="_blank" rel="noopener noreferrer" data-testid="apps-open-site" onClick={() => setChosen(null)}>
              <Glyph name="external" /> {installed ? "Visit without connecting" : "Open website"}
            </a>
            <Button wide tone="quiet" onClick={() => setChosen(null)}>Cancel</Button>
          </div>
        ) : null}
      </Sheet>
    </div>
  );
}
