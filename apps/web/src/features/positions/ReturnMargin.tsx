import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Address, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { fromRaw } from "@opensquadron/risk";
import { Button, Sheet } from "@opensquadron/ui-web";
import { PHOENIX_EMBER_STATE } from "@opensquadron/venue-phoenix";
import { Link } from "../../app/index.ts";
import { captureReviewSigner } from "../../app/reviewSigner.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import type { useReceipt } from "../hedge/Outcome.tsx";
import type { Receipt, ReceiptSource } from "../hedge/engine/receipt.ts";
import type { ReturnReview, ReturnSession } from "./marginReturn.ts";
import { positiveMargin, returnProblem, ReturnBlocked } from "./marginStatus.ts";

type Props = {
  row: ValuedBalance;
  now: number;
  snapshot: SquadronSnapshot | undefined;
  creator: Address | null;
  paired: boolean;
  busy: boolean;
  receipt: ReturnType<typeof useReceipt>;
  source: ReceiptSource | undefined;
  sign: Parameters<typeof captureReviewSigner>[0];
  connected: () => boolean;
  engage: Dispatch<SetStateAction<Address | null>>;
  refresh: () => void;
};
type Attempt = {
  abort: AbortController;
  signer: ReturnType<typeof captureReviewSigner>;
  session?: ReturnSession;
  saved?: Receipt;
  submitting?: boolean;
};

const cash = (raw: string) => fromRaw(raw, 6);
const sol = (raw: string) => fromRaw(raw, 9);

function Terms({ review }: { review: ReturnReview }) {
  const { exit } = review;
  return <>
    <dl className="s19-detail os-t-body">
      <dt>Return to Vault {review.vaultIndex}</dt><dd>{cash(exit.amount)} USDC</dd>
      <dt>Vault</dt><dd>{exit.vault}</dd>
      <dt>USDC destination</dt><dd data-testid="s19-return-target">{exit.usdcAta}</dd>
      <dt>Current vault USDC</dt><dd>{cash(exit.vaultUsdc)} USDC</dd>
      <dt>Proposer</dt><dd>{review.creator}</dd>
      <dt>Estimated rent and fees</dt><dd>{sol(review.walletLamports)} SOL from your wallet</dd>
      <dt>Time lock after approval</dt><dd>{review.timeLockSec} s</dd>
    </dl>
    <p className="os-t-body">This creates a proposal. Members still need to approve and execute it. No USDC moves now.</p>
    <ol className="s19-return__steps os-t-body">
      {exit.createsPhoenixAta && <li>Create the vault’s Phoenix token account. Estimated rent is {sol(review.vaultRent)} SOL from the vault.</li>}
      <li>Approve Ember to spend exactly {cash(exit.amount)} Phoenix tokens from the vault’s Phoenix token account.</li>
      <li>Request the full withdrawal from the Phoenix trader into that account.</li>
      <li>Redeem those tokens for {cash(exit.amount)} USDC in the same vault. Both simulations left zero Phoenix tokens and no remaining delegation.</li>
    </ol>
    <details open>
      <summary>Token approval and Phoenix fees</summary>
      <dl className="s19-detail os-t-caption">
        <dt>Trader</dt><dd>{exit.trader}</dd>
        <dt>Phoenix token account</dt><dd>{exit.phoenixAta}</dd>
        <dt>Ember delegate</dt><dd>{PHOENIX_EMBER_STATE}</dd>
        <dt>Configured withdrawal fee</dt><dd>{cash(exit.withdrawalFee)} USD · {exit.withdrawalFee} quote lots</dd>
        <dt>Configured queue fee</dt><dd>{cash(exit.enqueuingFee)} USD · {exit.enqueuingFee} quote lots</dd>
      </dl>
      <p className="os-t-caption">Both providers simulated a full return with no deduction. At approval, check the SPL token delegation and the two matching withdrawal instructions together.</p>
    </details>
    <p className="os-t-caption os-muted">Fees and queue conditions can change. This proposal requires immediate redemption and may fail if Phoenix queues the request. Check the executed proposal and the vault’s USDC balance before trying again.</p>
  </>;
}

export function ReturnMargin({ row, now, snapshot, creator, paired, receipt, source, sign, connected, busy, engage, refresh }: Props) {
  const [phase, setPhase] = useState<"idle" | "checking" | "ready" | "submitting">("idle");
  const [review, setReview] = useState<ReturnReview | null>(null);
  const [problem, setProblem] = useState<ReturnBlocked | null>(null);
  const attempt = useRef<Attempt | null>(null);
  const fresh = positiveMargin(row, now);
  const supported = fresh && snapshot?.vaults.find(v => v.index === row.vaultIndex)?.address === row.owner &&
    paired && !!creator && !!sign && !!source?.broadcastPair && !busy;
  const reset = () => {
    attempt.current?.abort.abort();
    attempt.current = null;
    engage(owner => owner === row.owner ? null : owner);
    setReview(null);
    setPhase("idle");
  };
  useLayoutEffect(() => {
    setReview(null);
    setPhase("idle");
    setProblem(null);
    return () => {
      attempt.current?.abort.abort();
      attempt.current = null;
      engage(owner => owner === row.owner ? null : owner);
    };
  }, [engage, row.owner, row.amount, row.vaultIndex, snapshot?.multisig, snapshot?.transactionIndex,
    supported, creator, receipt.session]);
  useLayoutEffect(() => {
    const active = attempt.current;
    if (active && !active.saved && (receipt.blocked || !active.signer.current())) reset();
    else if (phase === "ready" && review && now >= review.expiresAt) {
      reset();
      setProblem(new ReturnBlocked("Review expired. Check the current amounts again."));
    }
  });

  async function check() {
    if (attempt.current || !supported || !snapshot || !creator || !source || !receipt.active() || !connected()) return;
    const abort = new AbortController();
    const signer = captureReviewSigner(sign, () => attempt.current?.abort === abort && !abort.signal.aborted);
    const active: Attempt = { abort, signer };
    attempt.current = active;
    if (!signer.current()) {
      attempt.current = null;
      return;
    }
    engage(row.owner);
    setProblem(null);
    setPhase("checking");
    const current = () => attempt.current?.abort === abort && !abort.signal.aborted && connected() &&
      (active.saved ? receipt.matches(active.saved) : signer.current() && receipt.active());
    try {
      const [{ prepareReturn }, { startupVenues }] = await Promise.all([
        import("./marginReturn.ts"), import("../../app/venues.ts"),
      ]);
      if (!current()) return;
      const session = { creator, source, venues: startupVenues(), settings: receipt.settings, signal: abort.signal, current };
      active.session = session;
      const result = await prepareReturn(session, snapshot, row);
      if (current()) {
        setReview(result);
        setPhase("ready");
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        reset();
        setProblem(returnProblem(error));
      }
    }
  }

  async function confirm() {
    const active = attempt.current;
    const session = active?.session;
    const reviewSign = active?.signer.signTransaction;
    if (!active || !session || !review || active.submitting || phase !== "ready" || !supported ||
        !reviewSign || !session.current()) return;
    active.submitting = true;
    setPhase("submitting");
    try {
      await receipt.lock(async () => {
        const { submitReturn } = await import("./marginReturn.ts");
        const outcome = await submitReturn(session, review, reviewSign, entry => {
          receipt.save(entry);
          active.saved = entry;
        });
        if (!active.saved || !receipt.matches(active.saved)) return;
        if (outcome === "confirmed" || outcome === "failed" || outcome === "expired" || outcome === "notSent") {
          receipt.settle(active.saved, outcome === "confirmed");
          refresh();
        } else receipt.note(active.saved, null);
      });
    } catch (error) {
      if (active.saved) receipt.note(active.saved, error);
      else if (active === attempt.current) setProblem(returnProblem(error));
    } finally {
      if (active === attempt.current) reset();
    }
  }

  if (!fresh || receipt.blocked) return null;
  if (!supported) return busy ? null : <p className="s19-return__status os-t-caption">
    {receipt.settings.network !== "mainnet-beta" ? "Margin returns require Mainnet." :
      !paired ? <Link to="/settings?help=rpc">Set up two independent RPC connections</Link> :
      !snapshot ? <Button small onClick={refresh}>Refresh vault permissions</Button> :
      !creator ? connected() ? "This wallet needs proposal permission to check a return." :
        "Connect a wallet with proposal permission to check a return." :
      <Link to="/settings?help=rpc">Check connection settings for live margin returns</Link>}
  </p>;
  return <>
    {problem && <div className="s19-return__status os-t-body" role="alert" data-testid="s19-return-error">
      <p>{problem.message}</p>
      {problem.proposal ? <Link to={`/s/${snapshot!.multisig}/proposals/${problem.proposal}`}>Review proposal #{problem.proposal}</Link> :
        <div className="s19-return">
          <Button small onClick={() => { setProblem(null); refresh(); }}>Refresh positions</Button>
          <Link to={`/s/${snapshot!.multisig}/proposals?tab=active`}>Check proposals</Link>
          <Link to={`/s/${snapshot!.multisig}/activity`}>View activity</Link>
        </div>}
    </div>}
    <Button tone="primary" aria-disabled={phase !== "idle"} loading={phase === "checking"} testId={`s19-return-${row.vaultIndex}`}
      onClick={() => void check()}>{phase === "checking" ? "Checking…" : "Check USDC return"}</Button>
    <Sheet open={!!review} onClose={reset} dismissible={phase !== "submitting"} label="Review margin return"
      title="Return Phoenix margin" heading={review ? `${cash(review.exit.amount)} USDC to Vault ${review.vaultIndex}` : undefined}
      meta={review ? `#${review.index}` : undefined} testId="s19-return-sheet">
      {review && <div className="s19-sheet">
        <Terms review={review} />
        <p className="os-t-caption">Review expires in {Math.max(0, Math.ceil((review.expiresAt - now) / 1000))} s</p>
        <HoldCreate waitForSheet label={phase === "submitting" ? "Checking…" : "Hold to create"}
          accessible={`Hold to create margin return proposal ${review.index}`} testId="s19-return-hold"
          disabled={phase !== "ready" || now >= review.expiresAt} onConfirm={() => void confirm()} />
      </div>}
    </Sheet>
  </>;
}
