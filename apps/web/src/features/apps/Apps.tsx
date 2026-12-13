import { useEffect, useId, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, Glyph, KitStyles, Sheet, shortKey } from "@opensquadron/ui-web";
import { Link, navigate, ReadErrorText, useIdentity, useOpenConnection, useOpenIdentity, useParams, useSettings } from "../../app/index.ts";
import { useSquadron } from "../../data/api/index.ts";
import { AppRequestReview } from "../import/ImportScreen.tsx";
import { checkRequest, requestsSwap, type AppResult } from "../import/request.ts";
import { useReturns } from "./useReturns.ts";
import { useCompanion } from "./companion.ts";
import { labelOf, originLabel, parseSite, SITES, validVault } from "./sites.ts";
import type { Site, Vault } from "./sites.ts";
import { destinations } from "./compatibility.ts";
import type { Condition } from "./compatibility.ts";
import { SetupGuide, SiteDecision } from "./SiteDecision.tsx";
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
  const connected = identity.mode === "wallet" && wallet.connected && !wallet.disconnecting &&
    wallet.publicKey?.toBase58() === identity.key && !!wallet.signTransaction;
  const canPropose = identity.mode === "wallet" && data?.members.some((m) => m.key === identity.key && m.initiate);
  const condition = settings.network !== "mainnet-beta" ? "network"
    : !connected ? "wallet"
    : !canPropose ? "permission"
    : !pair.ok ? "providers" : "ok";
  const returns = useReturns(multisig, condition === "ok" && identity.mode === "wallet" ? identity.key : null,
    wallet.wallet?.adapter, data?.vaults);
  const vault = selection === null ? returns.restore ?? vaults[0] : vaults.find((v) => v.index === selection);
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

  return <Directory key={JSON.stringify([vault.index, vault.address, condition])} {...{ multisig, vaults, vault, condition, returns }}
    onSelect={next => { returns.clear(); setSelection(next); }} />;
}

function Directory({ multisig, vault, vaults, onSelect, condition, returns }: {
  returns: ReturnType<typeof useReturns>;
  multisig: string; vault: Vault; vaults: readonly Vault[]; onSelect: (index: number) => void; condition: Condition;
}) {
  const { settings } = useSettings();
  const { open, session, close: endAccess, installed, notice, answer, returnToSite } = useCompanion(settings, vault, condition === "ok");
  const [chosen, setChosen] = useState<Site | null>(null);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState("");
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const connection = useOpenConnection();
  const identity = useOpenIdentity();
  const input = useId();
  const key = useRef<HTMLElement>(null);
  const inputError = useId();
  const links = destinations(multisig, vault.index);
  const [lastSite, setLastSite] = useState<Site | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const close = (message?: string) => {
    setLastSite(null);
    endAccess(message);
  };
  const endAndCheck = () => {
    close();
    navigate(links.proposals);
  };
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
    const report = (result: AppResult) => {
      // A lost reply to the site cannot undo a verified local result. A result from
      // an old request must never be attached to the next connection.
      try {
        if (!isCurrent()) return;
        const checked = checkRequest({ multisig, transaction, vaultIndex: vault.index,
          vaultAddress: vault.address, origin: session.site.origin }, settings.network);
        if (checked.ok) returns.save(vault, requestsSwap(checked.pasted) ? "swap" : "payment", result);
      } finally {
        answer(request, result);
      }
    };
    const disconnect = (path?: string) => {
      if (!answer(request, null)) return;
      close();
      if (path) navigate(path);
    };
    return (
      <div className="os-apps-page">
        <AppRequestReview key={id} {...{ multisig, transaction }} vaultIndex={vault.index} vaultAddress={vault.address}
          grant={{ receivedAt, isCurrent, disconnect }} origin={session.site.origin}
          onReject={() => answer(request, null)} onResult={report} />
        <details className="os-apps-guide" data-testid="apps-request-help">
          <summary className="os-t-body">Unsupported request or site error? <Glyph name="caret" /></summary>
          <p className="os-t-body"><bdi dir="ltr">{session.site.origin}</bdi> · Vault {vault.index}</p>
          <code dir="ltr" className="os-t-mono-small">{vault.address}</code>
          <p className="os-t-body">Decline an unsupported request. A site that needs a signature can show an error even if you submitted a proposal. Check its status before trying again.</p>
          <p className="os-t-body">Disconnecting ends site access. It won’t cancel a proposal that was already sent.</p>
          <div className="os-apps-actions">
            <Button onClick={() => close()} testId="apps-request-end">Disconnect</Button>
            <Button onClick={endAndCheck} testId="apps-request-check">Disconnect and check Proposals</Button>
          </div>
        </details>
      </div>
    );
  }

  const followUps = session ? [] : returns.actions(vault);
  return (
    <div className="os-apps-page">
      <header className="os-apps-heading">
        <h1 ref={title} tabIndex={-1} className="os-t-title">Apps</h1>
        {!session ? <Link to={links.import} className="os-btn os-btn--secondary" data-testid="apps-import">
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

      {followUps.map(item => (
        <section className="os-apps-note" key={item.href} data-testid={"apps-" +
          (item.state === "submitted" || item.state === "pending" ? "outcome" : "saved")}>
          <h2 className="os-t-heading">{item.title}</h2>
          <p className="os-t-body">{item.detail}</p>
          <div className="os-apps-actions">
            <Link to={item.href}>{item.label}</Link>
            {item.state === "submitted" && <Button small onClick={() => {
              returns.clear();
              title.current?.focus({ preventScroll: true });
            }}>Dismiss</Button>}
          </div>
        </section>
      ))}
      {notice ? <div className="os-apps-note" role="status" data-testid="apps-notice">
        {lastSite && <p className="os-t-caption os-muted">Previous site · <bdi dir="ltr">{lastSite.origin}</bdi> · Vault {vault.index}</p>}
        <p className="os-t-body">{notice}</p>
        {lastSite && !followUps.length && <Link to={links.proposals} data-testid="apps-previous-proposals">Check Proposals</Link>}
      </div> : null}
      {session ? (
        <section className="os-card os-apps-session" data-testid="apps-session" data-stage={session.stage}>
          <SymbolTile kind={session.site.kind} />
          <div>
            <span className="os-t-caption os-muted">{session.stage === "opening" ? "Checking network" : session.stage === "permission" ? "Permission needed" : session.stage === "review" ? "Receiving request" : "Site access allowed"}</span>
            <h2 dir="ltr" className="os-t-heading">{session.site.origin}</h2>
            <p className="os-t-body os-muted">{session.stage === "opening" ? "Verifying the network with both RPC providers."
              : session.stage === "permission" ? "In the site tab, open OpenSquadron Companion from Chrome’s Extensions menu. Compare the site and vault, then choose Share vault address."
              : "Choose OpenSquadron in the site’s wallet list. Each request returns here for review."}</p>
            <p className="os-t-caption os-muted">Access lasts up to 15 minutes. Disconnect to switch sites or vaults. Leaving Apps or reloading the site also ends access.</p>
            {session.stage === "connected" && (
              <details className="os-apps-guide" data-testid="apps-session-help">
                <summary className="os-t-body">Can’t find the wallet or finish a request? <Glyph name="caret" /></summary>
                <p className="os-t-body">Reopen the site’s wallet list. Some sites only check for wallets on startup or require an instant signature.</p>
                <p className="os-t-body">Send one unsigned transaction at a time. It can contain several payments or one supported Jupiter swap. If the site shows an error, check Proposals before trying again.</p>
                <p className="os-t-body">Use Disconnect here or in the toolbar to end access. This won’t undo a proposal or erase information already shared.</p>
                <div className="os-apps-actions">
                  <Button onClick={endAndCheck} testId="apps-session-check">Disconnect and check Proposals</Button>
                </div>
              </details>
            )}
          </div>
          <div className="os-apps-controls">
            {session.stage !== "opening" && <Button tone="primary" onClick={returnToSite}>Return to site</Button>}
            <Button onClick={() => close(session.stage === "connected" || session.stage === "review" ? "Disconnected from the site." : "Connection cancelled.")} testId="apps-end">
              {session.stage === "connected" || session.stage === "review" ? "Disconnect" : "Cancel"}
            </Button>
          </div>
        </section>
      ) : (
        <>
          <section className="os-apps-section" aria-labelledby="apps-directory">
            <h2 id="apps-directory" className="os-t-heading">Choose a website</h2>
            <p className="os-t-body os-muted">Check a site’s request before connecting. One unsigned transaction can contain payments or a supported Jupiter swap. A vault can’t sign in or provide an instant signature.</p>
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
            <p className="os-t-caption os-muted">These are website shortcuts. Compatibility depends on the request. Lending and liquidity actions aren’t supported.</p>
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
          <div className="os-apps-help">
            {!installed && <SetupGuide />}
            <details className="os-apps-guide" data-testid="apps-guide">
              <summary className="os-t-body">Which requests can I review? <Glyph name="caret" /></summary>
              <p className="os-t-body">Only a member with Propose permission can create a proposal. Voting and execution happen separately in OpenSquadron.</p>
              <p className="os-t-body">Use one unsigned mainnet transaction with the vault as its only signer. It can include several SOL or checked token payments. Each payment counts, even when a recipient repeats.</p>
              <p className="os-t-body">Requests for multiple transactions, login signatures, lending and liquidity instructions are unsupported.</p>
              {installed ? <>
                <p className="os-t-body">A Jupiter swap must match a fresh check of the route, accounts and minimum. Extra fee instructions require a separate swap.</p>
                <p className="os-t-body">The site never gets a signature. It may show an error after a proposal is created. Check Proposals before trying again.</p>
              </> : (
                <p className="os-t-body">Without a companion, use Import transaction for SOL or checked token transfers exported together in one unsigned transaction. For a new quote, open Swap in OpenSquadron.</p>
              )}
            </details>
          </div>
        </>
      )}

      <Sheet open={!!chosen} onClose={() => setChosen(null)} label="Review site" title="Review site" testId="apps-review-site">
        {chosen ? (
          <div className="os-apps-review">
            <div className="os-apps-review-site">
              <SymbolTile kind={chosen.kind} />
              <div>
                <h2 dir="ltr" className="os-t-heading" data-testid="apps-origin">{chosen.origin}</h2>
                <p className="os-t-caption">{chosen.kind === "site"
                  ? "Check every character. A familiar name can appear in a different domain."
                  : chosen.name}</p>
              </div>
            </div>
            <SiteDecision key={chosen.origin} site={chosen} {...{ multisig, vault, installed, condition, followUps }}
              onClose={() => setChosen(null)}
              onOpen={() => { returns.clear(); setCustom(""); setChosen(null); setLastSite(chosen); void open(chosen); }}
              onSettings={() => { setChosen(null); if (condition === "providers") connection(); else identity(); }} />
          </div>
        ) : null}
      </Sheet>
    </div>
  );
}
