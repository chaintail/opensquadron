import { useEffect, useRef, useState } from "react";
import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { nestedVoteCandidate, proposalPda, readNestedVote, transactionPda, type NestedVoteReview } from "@opensquadron/squads";
import { fromRaw } from "@opensquadron/risk";
import { Button, KeyText } from "@opensquadron/ui-web";
import { Link, useSettings } from "../../app/index.ts";
import { useBook } from "../squadrons/useBook.ts";
import { approvalRule, currentVote, introducedVote, linkedEffect, linkedPath, votePair } from "./nested.ts";
import "./nested.css";

type Props = { p: ProposalView; snapshot: SquadronSnapshot };
type ReviewState = "idle" | "pending" | "error" | "expired" | NestedVoteReview;

function Payment({ review }: { review: NestedVoteReview }) {
  const { target: t, payment } = review;
  const closed = t.status === "cancelled" || t.status === "rejected" ||
    (t.status !== "executed" && t.stale && (t.kind === "config" || t.status !== "approved"));
  if (!payment) return <p>{closed ? "The linked proposal can no longer execute."
    : t.status === "executed" ? "The linked proposal executed separately."
    : "Carrying out the linked instructions requires separate execution."}</p>;
  return <p data-testid="s10-linked-payment">
    {closed ? "This proposal can no longer send" : t.status === "executed"
      ? `Proposal #${t.index} separately executed a transfer of` : `Only separate execution of #${t.index} sends`}{" "}
    <strong>{fromRaw(payment.lamports, 9)} SOL</strong> to <KeyText value={payment.recipient} />.
  </p>;
}

function Explanation({ review }: { review: NestedVoteReview }) {
  const { source, target, vote, read, payment } = review;
  const { book, network } = useBook();
  const cancel = vote.choice === "cancelV2";
  const slots = read.accounts.map(a => a.slot);
  const range = Math.min(...slots) === Math.max(...slots) ? "Slot " + slots[0] : `Slots ${Math.min(...slots)}–${Math.max(...slots)}`;
  return <div className="pd-vote-body os-t-body-small" data-testid="s10-linked-review">
    <p>{introducedVote(review)} Your vote here gives you no personal vote there.</p>
    {cancel && <p className="pd-vote-rent">Vault {source.vaultIndex} would also pay any extra rent needed to enlarge the linked proposal account.</p>}
    <ol>
      {[source, target].map((p, i) =>
        <li key={p.multisig} data-testid={i ? "s10-linked-target" : "s10-linked-source"}>
          <h3 className="os-t-label">
            {i ? "Linked squadron" : "This squadron"}{book.names[p.multisig] ? <> · <bdi>{book.names[p.multisig]}</bdi></> : null}
            {" "}#{p.index} · {p.status}{p.stale ? " · stale" : ""}
          </h3>
          <KeyText value={p.multisig} />
          <p>{approvalRule(p)}</p>
          {!i ? <p>Voting vault <KeyText value={vote.vault} /></p> : <>
            <p>{linkedEffect(review)}</p>
            <Payment review={review} />
          </>}
        </li>)}
    </ol>
    <details>
      <summary className="os-t-caption">Both providers matched · {range}</summary>
      <p>Voting vault <KeyText value={vote.vault} full /></p>
      {payment && <>
        <p>Payment vault <KeyText value={payment.vault} full /></p>
        <p>Recipient <KeyText value={payment.recipient} full /></p>
      </>}
      <p className="os-t-caption">Each account shows its verified slot and data hash. Names come from this device.</p>
      {[source, target].map((p, index) => <div key={p.multisig}>
        <h4 className="os-t-label">{index ? "Linked squadron" : "This squadron"} · #{p.index}</h4>
        {[p.multisig, proposalPda(p.multisig, p.index), transactionPda(p.multisig, p.index)].map((address, n) => {
          const { slot, dataHash } = read.accounts.find(a => a.address === address)!;
          return <p key={address} className="os-t-caption">
            {["Multisig", "Proposal", "Transaction"][n]} · {slot} <KeyText value={address} full />
            <code className="os-t-mono-small">{dataHash}</code>
          </p>;
        })}
      </div>)}
    </details>
    <Link className="os-btn os-btn--secondary os-btn--small" data-testid="s10-linked-open" to={linkedPath(review, network)}>
      Open #{target.index} read-only
    </Link>
  </div>;
}

/** An explanation remains local to this mounted source and observation. It is never written
 * into a proposal, a signing cache, or the squadron book. */
function Check({ p, snapshot, endpoints }: Props & { endpoints: [string, string] }) {
  const [checked, setState] = useState<ReviewState>("idle");
  const state = typeof checked === "object" && checked.read.endpoints.some((host, i) => host !== endpoints[i]) ? "expired" : checked;
  const request = useRef<AbortController | null>(null);
  const review = typeof state === "object" ? state : null;
  useEffect(() => () => request.current?.abort(), [endpoints[0], endpoints[1]]);
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(() => setState("expired"), 60_000);
    return () => window.clearTimeout(timer);
  }, [review]);

  async function check() {
    if (request.current) return;
    if (review) { setState("idle"); return; }
    setState("pending");
    const controller = new AbortController();
    request.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const rpc = new SolanaRpc(endpoints, { batchSize: 1, signal: controller.signal, projectionReads: false });
      const result = await readNestedVote(rpc, p, controller.signal);
      if (!controller.signal.aborted) setState(currentVote(result, snapshot) ? result : "error");
    } catch {
      setState("error");
    } finally {
      window.clearTimeout(timer);
      request.current = null;
    }
  }

  return <section className="pd-sec os-card pd-vote" aria-label="Linked vote" data-testid="s10-linked">
    <div className="pd-vote-head">
      <h2 className="os-t-heading">{review ? "A vote in another squadron" : "Possible vault vote"}</h2>
      <Button tone="secondary" small disabled={state === "pending"} onClick={check} testId="s10-linked-check">
        {review ? "Hide details" : state === "pending" ? "Checking…" : state === "idle" ? "Check linked vote" : "Check again"}
      </Button>
    </div>
    <div aria-live="polite">
      {review ? <Explanation review={review} /> :
        <p className="os-t-body-small">
          {state === "error" ? "Couldn’t verify both proposals. Check the raw instructions or refresh this proposal and try again."
            : state === "expired" ? "Check again for current rules and votes."
            : state === "pending" ? "Checking both proposals on your two providers…"
            : "Compare both proposals and their voting rules. This read-only check signs nothing."}
        </p>}
    </div>
  </section>;
}

export function NestedVote({ p, snapshot }: Props) {
  const { settings, pair } = useSettings();
  if (p.actions.length !== 1 || p.actions[0]?.kind !== "unknown" || !nestedVoteCandidate(p)) return null;
  const endpoints = votePair(pair, p.read);
  if (!endpoints) return null;
  // Do not put URLs (which may include credentials) into a React key or visible error.
  const key = JSON.stringify([settings.network, endpoints[0] === new URL(pair.pair[0]).href, p.multisig, p.index, p.innerMessageB64,
    p.read.accounts, p.status, p.statusAt, p.stale, p.creator, p.approved, p.rejected, p.cancelled, p.executableAt, p.rejectCutoff,
    snapshot.slot, snapshot.threshold, snapshot.timeLockSec, snapshot.members, snapshot.vaults]);
  return <Check key={key} p={p} snapshot={snapshot} endpoints={endpoints} />;
}
