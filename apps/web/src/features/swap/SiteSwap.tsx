import { useEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { fromRaw } from "@opensquadron/risk";
import { SolanaRpc } from "@opensquadron/solana";
import { Button, KitStyles } from "@opensquadron/ui-web";
import { navigate, useIdentity, useOpenIdentity, useSettings } from "../../app/index.ts";
import { useAccountBalances } from "../../data/api/index.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import { useClock } from "../intel/useChecks.ts";
import { showToast } from "../send/toast.ts";
import { Checks } from "./Checks.tsx";
import { ReviewSheet } from "./Review.tsx";
import { bpsText, choices, QUOTE_LIFETIME, unit } from "./model.ts";
import { useMarket } from "./hooks.ts";
import { problem, quoteClient } from "./quote.ts";
import type { Quote } from "./quote.ts";
import { resolveSite, separateSwap, siteQuote } from "./site.ts";
import type { SiteRequest, SiteTerms } from "./site.ts";
import { SITE_LIFETIME, siteCurrent } from "./siteGuard.ts";
import { pendingKey, receiptIssue, swapReceipt } from "./submission.ts";
import type { Device } from "./submission.ts";
import "./swap.css";

interface Props extends SiteRequest {
  onReject: () => void;
  onResult: (value: { status: "submitted" | "pending"; index: string }) => void;
  onSeparate: (path: string) => void;
}

/** Mounted only for a particular companion request. No URL supplies the
 * origin, instructions or grant. Fetch a market quote only after consent. */
export function AppSwapReview(props: Props) {
  const [request] = useState<SiteRequest>(props);
  const { multisig, vaultIndex, vaultAddress, origin } = request;
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const wallet = useWallet();
  const openIdentity = useOpenIdentity();
  const queries = useQueryClient();
  const now = useClock(1000);
  const creator = identity.mode === "wallet" ? identity.key : "";
  const device = useMemo<Device | null>(() => settings.network === "mainnet-beta" && pair.ok
    ? { settings, rpc: new SolanaRpc([...pair.pair]), broadcast: createBroadcastPair(pair.pair) } : null, [pair, settings]);
  const balances = useAccountBalances({ multisig, vaultIndex }, { enabled: !!device });
  const [terms, setTerms] = useState<SiteTerms>();
  const [quote, setQuote] = useState<Quote>();
  const [attempted, setAttempted] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [quoteError, setQuoteError] = useState("");
  const market = useMarket(multisig, quote, now);
  const inflight = useRef<AbortController | null>(null);
  // The request deadline gates release. Once submitted, its own public
  // receipt still needs an outcome if confirmation takes longer than 90 s.
  const submitting = useRef(false);
  const expired = !submitting.current && !siteCurrent(request);
  const deadline = request.receivedAt + SITE_LIFETIME;
  const seconds = Math.ceil((Math.min(deadline, quote ? quote.started + QUOTE_LIFETIME : Infinity) - now) / 1000);
  const holdings = JSON.stringify(choices(balances.data ?? [], vaultIndex, vaultAddress, "request"));
  const ready = !!device && !!balances.data && !balances.isError && !expired;
  useEffect(() => {
    if (submitting.current) return;
    let live = true;
    setTerms(undefined);
    setFailure("");
    setBusy(false);
    setReviewing(false);
    setAttempted(false);
    setQuote(undefined);
    setQuoteError("");
    if (!ready) return;
    void resolveSite(device.rpc, request, JSON.parse(holdings)).then(value => {
      if (live) setTerms(value);
    }, error => {
      if (live) setFailure(problem(error));
    });
    return () => {
      live = false;
      inflight.current?.abort();
      inflight.current = null;
    };
  }, [request, device, ready, holdings]);

  async function checkRoute() {
    if (inflight.current || reviewing || !ready || !siteCurrent(request) || !terms || terms.separateOnly) return;
    const controller = new AbortController();
    inflight.current = controller;
    setBusy(true);
    setQuote(undefined);
    setQuoteError("");
    try {
      const next = await siteQuote(device.rpc, terms, quoteClient(controller.signal));
      if (!controller.signal.aborted) setQuote(next);
    } catch (error) {
      if (!controller.signal.aborted) setQuoteError(problem(error));
    } finally {
      if (!controller.signal.aborted) {
        inflight.current = null;
        setBusy(false);
      }
    }
  }

  function result(status: "submitted" | "pending", index: string) {
    try {
      if (request.isCurrent() === true) props.onResult({ status, index });
    } catch { /* A closed site cannot undo the submission. */ }
    if (status === "submitted") {
      showToast(`Proposal #${index} created`);
      void queries.invalidateQueries({ predicate: q => ["useProposals", "useSquadron", "useOverview"].includes(String(q.queryKey[3])) });
      navigate(`/s/${multisig}/proposals/${index}`);
    } else {
      navigate(`/s/${multisig}/swap`);
    }
  }

  const stop = expired ? "This site request ended. Ask the site for a new request."
    : !device ? "Connect two independent mainnet RPC providers to review a swap."
    : balances.isError ? "Could not check this vault’s balances." : failure;
  const receipt = creator ? swapReceipt(pendingKey(multisig, creator)) : null;
  const pending = receipt && receipt.kind !== "empty";
  const member = quote?.snapshot.members.find(m => m.key === creator);
  const canPropose = member?.initiate && wallet.connected && !wallet.disconnecting &&
    wallet.publicKey?.toBase58() === creator && !!wallet.signTransaction;
  const active = ready && !!terms && !!canPropose && !market.loading && !market.blocked && seconds > 0;
  const input = terms?.input;
  return <section className="swap swap-draft" data-testid="site-swap">
    <KitStyles />
    <div className="swap-notice os-card">
      <div className="swap-row os-t-caption">
        <strong>Vault {vaultIndex} · Site request</strong>
        <Button small onClick={props.onReject} disabled={reviewing}>Decline</Button>
      </div>
      <p className="swap-origin os-t-label"><bdi>{origin}</bdi></p>
      <dl className="swap-keys"><div><dt>Vault signer</dt><dd>{vaultAddress}</dd></div></dl>
      {stop ? <p role="alert" className="swap-stop">{stop}</p> : !terms || !input ?
        <p role="status">Checking the site’s instructions against two RPC providers…</p> : <>
        <h1 className="os-t-title">Swap {fromRaw(input.raw, input.sell.decimals)} {unit(input.sell)} for {unit(input.buy)}</h1>
        <dl className="swap-list">
          <div><dt>Site estimate</dt><dd>{fromRaw(terms.out, input.buy.decimals)} {unit(input.buy)}</dd></div>
          {quote?.site ? <div><dt>Fresh estimate</dt><dd>{fromRaw(quote.site.marketOutRaw, input.buy.decimals)} {unit(input.buy)}</dd></div> : <>
            <div><dt>Minimum received</dt><dd className="swap-floor">{fromRaw(terms.minimum, input.buy.decimals)} {unit(input.buy)}</dd></div>
            <div><dt>Jupiter route</dt><dd>{terms.site.labels.join(" → ")}</dd></div>
          </>}
          <div><dt>Slippage</dt><dd>{bpsText(input.slippage)}</dd></div>
        </dl>
        <details className="swap-details">
          <summary>Addresses and request details</summary>
          <dl className="swap-keys">
            <div><dt>Sell mint</dt><dd>{input.sell.mint}</dd></div>
            <div><dt>Receive mint</dt><dd>{input.buy.mint}</dd></div>
            <div><dt>Received</dt><dd>{new Date(request.receivedAt).toLocaleTimeString()}</dd></div>
            <div><dt>Accounts verified at slot</dt><dd>{terms.site.slot}</dd></div>
            <div><dt>Site request hash</dt><dd>{terms.site.requestHash}</dd></div>
          </dl>
        </details>
        <p className="os-t-caption">Signing creates a proposal. Members approve and execute it separately. The site gets only the proposal number and status.</p>
        {pending ? <p role="alert">{receiptIssue(receipt) || "A previous swap is still pending. Check its status in Swap before starting another."}</p>
          : terms.separateOnly ? <p role="alert" className="swap-stop">The site added fee instructions that can’t run inside a vault proposal.</p>
          : quote ? <>
            <Checks {...{ quote, checks: market, now, seconds }} refresh={() => void checkRoute()} loading={busy || reviewing} />
            {!canPropose ? <Button wide onClick={openIdentity}>Connect a member who can propose</Button> :
              <Button wide tone="primary" disabled={!active || reviewing} onClick={() => setReviewing(true)}>Review proposal</Button>}
          </> : <>
            {quoteError && <p role="alert" className="swap-stop">{quoteError}</p>}
            <p className="os-t-caption">Checking sends the vault address, pair, amount and slippage to Jupiter for a fresh quote. The site’s route and minimum stay fixed.</p>
            <Button wide tone="primary" disabled={busy || reviewing} onClick={() => void checkRoute()}>
              {busy ? "Checking route…" : quoteError ? "Check again" : "Check route"}
            </Button>
          </>}
        {!pending && (terms.separateOnly || quoteError || market.blocked || attempted) && <>
          <p className="os-t-caption">Decline this request and disconnect to start an editable swap. Only the vault, tokens, amount and slippage carry over. You’ll review a new route and minimum.</p>
          <Button wide disabled={reviewing || busy} onClick={() => {
            if (siteCurrent(request)) props.onSeparate(separateSwap(terms));
          }}>Decline and start separate swap</Button>
        </>}
      </>}
    </div>
    {reviewing && device && quote && <ReviewSheet device={device} quote={quote} creator={creator}
      active={active} checks={market} now={now} pending={record => { submitting.current = !!record; }}
      close={() => { setReviewing(false); setAttempted(true); }}
      created={index => result("submitted", index)} unconfirmed={index => result("pending", index)} />}
  </section>;
}
