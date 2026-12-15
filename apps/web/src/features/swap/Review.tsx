import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { describe } from "@opensquadron/decode";
import { fromRaw } from "@opensquadron/risk";
import { Button, Sheet } from "@opensquadron/ui-web";
import { shortAddress } from "../../app/address.ts";
import { useReviewSigner } from "../../app/reviewSigner.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { VerdictChip } from "../intel/parts.tsx";
import type { Market } from "./hooks.ts";
import { bpsText, QUOTE_LIFETIME, unit } from "./model.ts";
import { SellSource } from "./SellSource.tsx";
import { prepareReview } from "./proposal.ts";
import type { Review } from "./proposal.ts";
import { CHANGED, EXPIRED, problem } from "./quote.ts";
import type { Quote } from "./quote.ts";
import { SITE_LIFETIME, siteCurrent } from "./siteGuard.ts";
import { submit } from "./submission.ts";
import type { Device, Pending } from "./submission.ts";

interface Props {
  device: Device;
  creator: string;
  quote: Quote;
  active: boolean;
  checks: Market;
  now: number;
  close: () => void;
  pending?: (p: Pending | null) => void;
  created: (index: string) => void;
  unconfirmed?: (index: string) => void;
}

type Phase = "preparing" | "ready" | "checking" | "wallet" | "confirming" | "error";
const SESSION_ENDED = "Your connected wallet changed. Go back and review the swap again.";

export function ReviewSheet({ device, creator, quote, active, checks, now, close, pending, created, unconfirmed }: Props) {
  const wallet = useWallet();
  // Both Swap and site requests mount this sheet once per explicit review.
  const signer = useReviewSigner();
  const [review, setReview] = useState<Review>();
  const [phase, setPhase] = useState<Phase>("preparing");
  const [error, setError] = useState("");
  const [ack, setAck] = useState("");
  const [frozen] = useState({ creator, quote, device, marketKey: checks.key });
  const ongoing = useRef(false);
  const live = useRef(false);
  const submitAbort = useRef<AbortController | null>(null);
  const { input, env } = quote;
  const until = Math.min(quote.started + QUOTE_LIFETIME, quote.site ? quote.site.receivedAt + SITE_LIFETIME : Infinity);
  const seconds = Math.ceil((until - now) / 1000);
  // Once the form no longer identifies this exact quote, a later matching refresh
  // cannot re-enable the old hold. A member must review the terms again.
  const [superseded, setSuperseded] = useState(false);
  useLayoutEffect(() => { if (!active) setSuperseded(true); }, [active]);
  const changed = superseded || !active || checks.blocked || frozen.quote !== quote || frozen.creator !== creator || frozen.device !== device ||
    frozen.marketKey !== checks.key || wallet.publicKey?.toBase58() !== creator;
  const invalid = quote.site && !siteCurrent(quote.site) ? "The site request ended. Ask for a new request."
    : !signer.current() ? SESSION_ENDED : changed ? CHANGED : seconds <= 0 ? EXPIRED : "";
  const mustRead = checks.verdict === "stop";
  const canHold = !invalid && (!mustRead || ack === checks.key);
  const eligible = useRef(false);
  eligible.current = canHold;
  const busy = phase === "checking" || phase === "wallet" || phase === "confirming";

  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      submitAbort.current?.abort();
    };
  }, []);
  useEffect(() => {
    let stopped = false;
    void prepareReview(frozen.device.rpc, frozen.quote, frozen.creator).then(value => {
      if (stopped) return;
      setReview(value);
      setPhase("ready");
    }, reason => {
      if (stopped) return;
      setError(problem(reason));
      setPhase("error");
    });
    return () => { stopped = true; };
  }, [frozen]);

  async function confirm() {
    if (ongoing.current || !review || !canHold || !signer.signTransaction || !signer.current() || phase !== "ready") return;
    ongoing.current = true;
    const abort = new AbortController();
    submitAbort.current = abort;
    setPhase("checking");
    let submitted: Pending | undefined;
    try {
      const index = await submit({
        device, review, sign: signer.signTransaction, policy: checks.policyIdentity,
        current: () => signer.current() && eligible.current && wallet.wallet?.adapter.publicKey?.toBase58() === creator,
        onWallet: () => setPhase("wallet"),
        onPending: record => { submitted = record; pending?.(record); setPhase("confirming"); },
        signal: abort.signal,
      });
      if (!live.current) return;
      if (index) created(index);
      else if (submitted && unconfirmed) unconfirmed(submitted.index);
      else close();
    } catch (reason) {
      if (!live.current) return;
      pending?.(null);
      setError(!submitted && !signer.current() ? SESSION_ENDED : problem(reason));
      setPhase("error");
    }
  }

  const action = review?.verified.action;
  const stop = error || (!busy ? invalid : "");
  return <Sheet open onClose={close} dismissible={!busy} title="Review proposal" label="Review proposal"
    meta={`#${env.transactionIndex}`} heading={action ? describe(action).title : undefined} testId="swap-review">
    <div className="swap-review">
      {quote.site && <p className="swap-origin os-t-label">Requested by <bdi>{quote.site.origin}</bdi></p>}
      {review && action && <>
        <dl className="swap-list">
          <div><dt>Vault {env.vaultIndex} sells</dt><dd>{action.sellAmount} {unit(action.sell)}</dd></div>
          <div><dt>Minimum received</dt><dd className="swap-floor">{action.minBuyAmount} {unit(action.buy)}</dd></div>
          <div><dt>Route</dt><dd>{quote.built.dexLabels.join(" → ")}</dd></div>
          <div><dt>Slippage</dt><dd>{bpsText(input.slippage)}</dd></div>
          <div><dt>Simulated as vault</dt><dd>{fromRaw(review.effects.received, input.buy.decimals)} {unit(input.buy)}</dd></div>
          {review.effects.rent !== 0n && <div><dt>Vault rent {review.effects.rent < 0n ? "returned" : "reserved"}</dt>
            <dd>{fromRaw((review.effects.rent < 0n ? -review.effects.rent : review.effects.rent).toString(), 9)} SOL</dd></div>}
          <div><dt>Wallet fees &amp; rent</dt><dd>≈ {fromRaw(review.cost.lamports, 9)} SOL</dd></div>
        </dl>
        {input.sellAccount && <SellSource account={input.sellAccount} balance={input.sellBalance} asset={input.sell} review />}
        <p className="swap-status"><VerdictChip verdict={checks.verdict} />{checks.reason}</p>
        {checks.localOnly && <p className="os-t-caption">{checks.localOnly}</p>}
        {checks.warning && !mustRead && <p className="os-t-caption">{checks.warning}</p>}
        <p className="os-t-caption">This creates a proposal only. Execution needs {quote.snapshot.threshold} approval{quote.snapshot.threshold === 1 ? "" : "s"}
          {env.timeLockSec ? ` and a ${env.timeLockSec} second wait` : ""}. The minimum stays fixed even if the quote expires.</p>
        <details className="swap-details">
          <summary>Verified on this device · 2 RPCs</summary>
          <dl className="swap-keys">
            <div><dt>Squadron</dt><dd>{input.multisig}</dd></div>
            <div><dt>Vault</dt><dd>{env.vault}</dd></div>
            <div><dt>Sell mint</dt><dd>{input.sell.mint === "SOL" ? "Native SOL" : input.sell.mint}</dd></div>
            <div><dt>Buy mint</dt><dd>{input.buy.mint === "SOL" ? "Native SOL" : input.buy.mint}</dd></div>
            <div><dt>Signing key</dt><dd>{creator}</dd></div>
            <div><dt>Maximum priority fee</dt><dd>{fromRaw(review.verified.checked.computeBudget.priorityFeeLamports, 9)} SOL</dd></div>
            {quote.site && <>
              <div><dt>Site request hash</dt><dd>{quote.site.requestHash}</dd></div>
              <div><dt>Lookup tables</dt><dd>{quote.site.tables.length} checked at slot {review.vault.slot}</dd></div>
            </>}
            <div><dt>Vault message hash</dt><dd>{review.verified.intent.payloadHash}</dd></div>
          </dl>
        </details>
        {mustRead && !stop && <label className="swap-ack">
          <input type="checkbox" checked={ack === checks.key} disabled={busy} onChange={e => setAck(e.target.checked ? checks.key : "")} />
          I understand the minimum is below the market tolerance of {bpsText(checks.tolerance)}.
        </label>}
      </>}
      {stop ? <>
        <p role="alert" className="swap-stop">{stop}</p>
        <Button wide onClick={close}>Back to swap</Button>
      </> : phase === "ready" && action ? <>
        <HoldCreate label="Hold to create proposal" accessible="Hold to create proposal" disabled={!canHold}
          onConfirm={() => void confirm()} waitForSheet testId="swap-hold" />
        <p className="swap-centre os-t-caption">{wallet.wallet?.adapter.name} · {shortAddress(creator)} · {seconds}s left</p>
      </> : <p role="status">{phase === "preparing" ? "Verifying the proposal and simulating as vault…" :
        phase === "checking" ? "Checking the quote and vault again…" :
        phase === "wallet" ? "Confirm in your wallet." : "Waiting for confirmation…"}</p>}
    </div>
  </Sheet>;
}
