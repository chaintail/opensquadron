import { useEffect, useId, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, Glyph, KitStyles, Sheet, shortKey } from "@opensquadron/ui-web";
import { Link, navigate, ReadErrorText, useIdentity, useOpenConnection, useOpenIdentity, useParams, useSettings } from "../../app/index.ts";
import { useSquadron } from "../../data/api/index.ts";
import { AppRequestReview } from "../import/ImportScreen.tsx";
import { COMPANION_ID, useCompanion } from "./companion.ts";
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
  ok: "Check the site and vault in the new tab before sharing. The site can see public balances and activity, and ask you to review a proposal.",
};

function SetupGuide({ inReview = false }: { inReview?: boolean }) {
  return (
    <details className="os-apps-guide" data-testid={inReview ? "apps-review-setup" : "apps-setup"}>
      <summary className="os-t-body"><Glyph name="key" /> How to connect a vault <Glyph name="caret" /></summary>
      <p className="os-t-body"><strong>On your phone</strong>, open Apps in OpenSquadron for iPhone or Android. Open the site, choose OpenSquadron in its wallet list and check the address before sharing.</p>
      <p className="os-t-body"><strong>On desktop</strong>, use Chrome 116 or later with the reviewed OpenSquadron Companion. There’s no store listing. Never install a copy offered by a site requesting access.</p>
      <ol className="os-t-body">
        <li>In chrome://extensions, enable Developer mode. Choose <strong>Load unpacked</strong> and select the verified companion folder containing manifest.json.</li>
        <li>Refresh Apps on app.opensquadron.com. Choose a mainnet vault, two independent providers and a member wallet with Propose permission.</li>
        <li>Choose a site and select <strong>Open with companion</strong>. Open the companion from Chrome’s Extensions menu in the site tab. Check the site and vault before sharing.</li>
      </ol>
      <p className="os-t-caption">Already installed? Check the extension in this Chrome profile. After an update, reload it and refresh Apps. The expected ID is <code>{COMPANION_ID}</code>.</p>
    </details>
  );
}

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
            <span className="os-t-caption os-muted">{session.stage === "opening" ? "Checking network" : session.stage === "permission" ? "Permission needed" : "Site access allowed"}</span>
            <h2 className="os-t-heading">{session.site.origin}</h2>
            <p className="os-t-body os-muted">{session.stage === "opening" ? "Verifying the network with both RPC providers."
              : session.stage === "permission" ? "In the site tab, open OpenSquadron Companion from Chrome’s Extensions menu. Compare the site and vault, then choose Share vault address."
              : "Choose OpenSquadron in the site’s wallet list. Each request returns here for review."}</p>
            <p className="os-t-caption os-muted">Leaving Apps or reloading the site ends access. The connection lasts up to 15 minutes.</p>
            {session.stage === "connected" && (
              <details className="os-apps-guide" data-testid="apps-session-help">
                <summary className="os-t-body">Can’t find the wallet or finish a request? <Glyph name="caret" /></summary>
                <p className="os-t-body">Reopen the site’s wallet list. Some sites only check for wallets on startup or require an instant signature.</p>
                <p className="os-t-body">Send one unsigned transaction at a time. It can contain several payments or one supported Jupiter swap. If the site shows an error, check Proposals before trying again.</p>
                <p className="os-t-body">Use Disconnect here or in the toolbar to end access. This won’t undo a proposal or erase information already shared.</p>
              </details>
            )}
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
            <p className="os-t-body os-muted">These shortcuts open third-party websites. Only transfers and supported Jupiter swaps can become proposals here.</p>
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
                <h2 className="os-t-heading">{chosen.name}</h2>
                <p className="os-t-body" data-testid="apps-origin">{chosen.origin}</p>
              </div>
            </div>
            {chosen.kind === "site" ? <p className="os-t-body os-apps-caution">You entered this domain. Check every character before opening it.</p> : null}
            <div className="os-apps-destination">
              <span className="os-t-label">{vault.name?.trim() ? `${vault.name.trim()} · ` : ""}Vault {vault.index}</span>
              <code className="os-t-mono-small">{vault.address}</code>
            </div>
            <p className="os-t-body">{installed ? explanation[condition] : "The site opens in a separate tab. Your vault stays disconnected. If the site exports an unsigned transfer, use Import transaction to review it here."}</p>
            {!installed && <SetupGuide inReview />}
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
