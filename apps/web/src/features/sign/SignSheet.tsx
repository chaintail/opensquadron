/**
 * S11: the sign sheet. One sheet, its states in place: ready (or the block that stands where the
 * hold would be), wallet, sending, result, and for a keeper venue the settlement steps. The hold is
 * the only filled control while it is offered.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { DecodedAction, ProposalView, RiskFlag, Settlement, Sig } from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import { paymentReview } from "../proposals/payments.ts";
import { actionAssets, evidenceLabel, proposalDescription, unverifiedMints } from "../proposals/model.ts";
import { unlockDate } from "../proposals/timing.ts";
import {
  Arrows, Button, CountdownChip, Formation, Glyph, HoldToConfirm, KeeperTags, KeyLine, KeyText, NothingToSign, ResultHead, Seal, SendingDots, Sheet, SignatureRow, StatusBlock, Step, Steps, Tag, ToneTag, countdown, shortKey,
} from "@opensquadron/ui-web";
import type { ArrowState, HoldTone } from "@opensquadron/ui-web";
import { needsPriceAck } from "../intel/priceGate.ts";
import type { SigningGate } from "./swapMarket.ts";
import { FLAG_TITLES, W } from "../proposals/words.ts";
import type { SheetAction, SigningRead } from "./engine.ts";
import { additionalTerms, BLOCKED_WORDING, HOLD_VERB, longHold, needsAck, cancelOutcome, cancellationReceipt, rejectionReceipt, resultWord, reviewTerms, settlesByKeeper, severalOrders, sheetPlacard } from "./model.ts";
import { KvRows, Skeleton } from "./parts.tsx";
import type { AuthorityReview } from "./useAuthorityReview.tsx";
import type { Phase } from "./useSignFlow.ts";

export interface SignSheetProps {
  open: boolean;
  action: SheetAction;
  index: string;
  phase: Phase;
  /** The proposal as the read path shows it: simulation tags and the summary while checking. */
  projection?: ProposalView;
  earlier?: boolean;
  /** Null when no wallet is connected. */
  signer: { key: string; wallet: string } | null;
  sessionEnded?: boolean;
  settlement?: Settlement | null;
  explorer: (kind: "tx" | "address", value: string) => string;
  price: SigningGate;
  authority?: AuthorityReview | null;
  onRecheckPrice?: () => void;
  checkingPrice: boolean;
  priceIssue: "changed" | "expired" | null;
  onConfirm: (acknowledged: boolean) => void;
  onRetry: () => void;
  onContinueMemoryOnly?: () => void;
  onClose: () => void;
  connect?: React.ReactNode;
}

function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia("(pointer: coarse)");
    const on = () => setCoarse(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return coarse;
}

function SimulationTags({ projection, action, executeChecked, earlier }: { projection?: ProposalView; action: SheetAction; executeChecked: boolean; earlier: boolean }) {
  if (action === "cancel" || action === "reject") return null;
  const keeper = projection ? settlesByKeeper(projection.actions) : false;
  const verdict = projection?.simulation?.verdict;
  const prior = earlier || projection?.stale || !projection?.read.match || projection.simulation?.scope !== "innerAsVault";
  return (
    <div className="sg-tags">
      {verdict === "contradicted" ? <Tag id="contradicted" />
        : verdict !== "confirmed" ? <Tag id="notSimulated" />
        : prior ? <ToneTag tone="muted" glyph={null} testId="s11-earlier">Earlier simulation</ToneTag>
        : keeper ? <KeeperTags /> : <Tag id="simulatedAsVault" />}
      {executeChecked && (action === "execute" || action === "approveAndExecute") ? <Tag id="executeCheckPassed" testId="s11-exec-check" /> : null}
      {projection?.stale ? <Tag id="stale" /> : null}
    </div>
  );
}

function Hold({ action, index, acknowledged, needs, onConfirm, disabled, checking }: {
  action: SheetAction; index: string; acknowledged: boolean; needs: boolean; onConfirm: () => void; disabled?: boolean; checking?: boolean;
}) {
  const verb = HOLD_VERB[action];
  const isLong = longHold(action, needs);
  const tone: HoldTone =
    action === "execute" ? "pass"
      : action === "cancel" ? "outlineStop"
        : action === "reject" || (needs && verb === "approve") ? "danger"
          : "ink";
  const hint = checking
    ? "Checking both endpoints before you sign."
    : action === "cancel"
      ? "Your wallet signs one vote to cancel."
      : isLong
      ? "Hold for two seconds. Your wallet signs next."
      : "Hold for one second. Your wallet signs next.";
  return (
    <div className="sg-holdwrap">
      <HoldToConfirm
        verb={verb}
        object={`proposal ${index}`}
        onConfirm={onConfirm}
        long={isLong}
        tone={tone}
        disabled={disabled || (needs && !acknowledged)}
        anyway={needs}
        hint={hint}
        testId="s11-hold"
      />
    </div>
  );
}

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

let holdSerial = 0;
const nextHold = () => ++holdSerial;

/**
 * An instruction no decoder words, shown raw: its program, every account in order with its signer
 * and writable bits, and the whole instruction data. Each key is full and copyable.
 */
function RawAction({ a }: { a: Extract<DecodedAction, { kind: "unknown" }> }) {
  return (
    <dl className="sg-raw os-t-mono-small" data-testid="s11-raw">
      <dt>{W.program}</dt>
      <dd><KeyText value={a.programId} full /></dd>
      <dt>{W.accounts}</dt>
      <dd>
        <ol>
          {a.accounts.map((k, i) => (
            <li key={`${k.pubkey}-${i}`} data-testid={`s11-raw-account-${i}`}>
              <span>{i}</span>
              <KeyText value={k.pubkey} full />
              {k.isSigner ? <span>{W.signer}</span> : null}
              {k.isWritable ? <span>{W.writable}</span> : null}
            </li>
          ))}
        </ol>
      </dd>
      <dt>{W.data}</dt>
      <dd><p className="sg-raw__data" data-testid="s11-raw-data">{a.dataHex}</p></dd>
    </dl>
  );
}

function CheckedPayment({ payment }: { payment: NonNullable<SigningRead["tokenPayments"]>["lines"][number] | undefined }) {
  if (!payment) return null;
  return (
    <ul className="sg-act__lines os-t-body-small" data-testid="s11-token-payment">
      <li>Token-2022 · {payment.decimals} decimals</li>
      <li>{payment.createsAccount ? "New recipient account owner" : "Recipient account owner"} <KeyText value={payment.owner} full /></li>
      <li>{payment.createsAccount ? "The new account will have a fixed owner." : payment.destinationImmutable
        ? "The recipient owner is fixed while the account exists." : "The recipient owner can change. Check again before execution."}</li>
      <li>Transfer authority <KeyText value={payment.authority} full /></li>
      <li>Token program <KeyText value={payment.program} full /></li>
    </ul>
  );
}

/** Every action the payload decodes to, in order, each with every line of its wording. */
function ActionList({ actions, blocked, tokenPayments }: {
  actions: readonly DecodedAction[]; blocked?: boolean; tokenPayments: SigningRead["tokenPayments"];
}) {
  if (actions.length === 0) return null;
  const words = actions.map(a => {
    const d = blocked && a.kind === "unknown" ? describe(a, BLOCKED_WORDING) : proposalDescription(a);
    return { ...d, lines: [...d.lines, ...additionalTerms(a)] };
  });
  const many = actions.length > 1;
  const repeatedCollateral = actions.filter(a => a.kind === "perp.collateral" ||
    (a.kind === "perp.open" || a.kind === "perp.close") && a.collateral).length > 1;
  const payments = paymentReview(actions);
  const mints = [...new Set(actions.flatMap(a => {
    const unverified = unverifiedMints(a);
    return actionAssets(a).map(asset => asset.mint).filter(mint => mint !== "SOL" && !unverified.includes(mint));
  }))];
  return (
    <section className="sg-acts" aria-label="What this proposal does" data-testid="s11-actions">
      {many ? <h3 className="os-t-placard sg-acts__head">{`All ${actions.length} actions`}</h3> : null}
      {payments?.notes.map(note => (
        <div className="sg-warn sg-warn--warn os-t-body-small" key={note}>{note}</div>
      ))}
      {repeatedCollateral && <p className="sg-note os-t-body-small">
        Separate instructions can move the same collateral. Review each step without adding the amounts.
      </p>}
      <ol className="os-card sg-acts__list">
        {words.map((d, i) => (
          <li key={i} className="sg-act" data-testid={`s11-action-${i}`} data-kind={actions[i]!.kind}>
            {many ? <span className="os-t-label sg-act__title">{d.title}</span> : null}
            {d.lines.filter((l) => l.trim() !== "").length > 0 ? (
              <ul className="sg-act__lines os-t-body-small">
                {d.lines.filter((l) => l.trim() !== "").map((l, k) => (
                  <li key={k}>{l}</li>
                ))}
              </ul>
            ) : null}
            <CheckedPayment payment={tokenPayments?.lines.find(line => line.action === i)} />
            {unverifiedMints(actions[i]!).map((mint, j) => (
              <p className="os-t-body-small" key={j}>Unverified asset <KeyText value={mint} full /></p>
            ))}
            {actions[i]!.kind === "unknown" ? <RawAction a={actions[i] as Extract<DecodedAction, { kind: "unknown" }>} /> : null}
          </li>
        ))}
      </ol>
      {mints.length > 0 ? (
        <details className="sg-mints os-t-body-small">
          <summary>{mints.length === 1 ? "Token mint" : "Token mints"}</summary>
          {mints.map(mint => <KeyText key={mint} value={mint} full />)}
        </details>
      ) : null}
    </section>
  );
}

function AuthorityList({ review }: { review: AuthorityReview }) {
  if (!review.rows.length) return null;
  return (
    <section className="sg-acts" aria-label="Who gets access" data-testid="s11-access">
      <h3 className="os-t-placard sg-acts__head">Who gets access</h3>
      <ul className="os-card sg-acts__list">
        {review.rows.map(row => (
          <li key={row.key} className="sg-act" data-kind="grant">
            <span className="os-t-label sg-act__title">{row.permissions}</span>
            {row.agent ? <span className="os-t-body-small sg-warn sg-warn--warn">Agent · proposal access only</span> : null}
            <KeyText value={row.key} full />
          </li>
        ))}
      </ul>
      {review.controls ? <div className="sg-error" data-testid="s11-access-check">{review.controls}</div> : null}
    </section>
  );
}

/** The warnings behind "I read the warning above": every flag with its evidence, and why else it asks. */
function Warnings({ flags, config, contradicted }: { flags: readonly RiskFlag[]; config: boolean; contradicted: boolean }) {
  if (flags.length === 0 && !config && !contradicted) return null;
  return (
    <section className="sg-warns" aria-label="Warnings" data-testid="s11-warnings">
      {flags.map((f, i) => (
        <div key={`${f.code}-${i}`} className={`sg-warn sg-warn--${f.severity}`} data-testid={`s11-flag-${f.code}`}>
          <Glyph name={f.severity === "danger" ? "x" : f.severity === "warn" ? "bang" : "dash"} className="sg-glyph" />
          <div className="sg-warn__text">
            <b className="os-t-label">{FLAG_TITLES[f.code]}</b>
            {Object.keys(f.evidence).length > 0 ? (
              <dl className="sg-warn__ev os-t-caption">
                {Object.entries(f.evidence).map(([k, v]) => (
                  <div key={k} style={{ display: "contents" }}>
                    <dt>{evidenceLabel(k)}</dt>
                    <dd className={ADDRESS.test(v) ? "os-t-mono-small" : undefined}>{ADDRESS.test(v) ? shortKey(v) : v}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
        </div>
      ))}
      {contradicted ? (
        <div className="sg-warn sg-warn--danger" data-testid="s11-flag-contradicted">
          <Glyph name="x" className="sg-glyph" />
          <div className="sg-warn__text"><b className="os-t-label">Simulation contradicts the proposal</b></div>
        </div>
      ) : null}
      {config ? (
        <div className="sg-warn sg-warn--warn" data-testid="s11-flag-config">
          <Glyph name="bang" className="sg-glyph" />
          <div className="sg-warn__text"><b className="os-t-label">This changes the squadron's settings</b></div>
        </div>
      ) : null}
    </section>
  );
}

function AckRow({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <label className="os-ack" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} data-testid="s11-ack" />
      <span>I read the warning above</span>
    </label>
  );
}

function BlockView({
  phase,
  onRetry,
  onContinueMemoryOnly,
}: {
  phase: Extract<Phase, { p: "blocked" }>;
  onRetry: () => void;
  onContinueMemoryOnly?: () => void;
}) {
  const b = phase.block;
  switch (b.kind) {
    case "endpoints":
      return <NothingToSign reason="endpoints" testId="s11-blocked" />;
    case "executeCheck":
      return <NothingToSign reason="executeCheck" testId="s11-blocked" />;
    case "locked":
      return (
        <StatusBlock testId="s11-blocked">
          <CountdownChip executableAt={b.releaseAt} testId="s11-countdown" />
        </StatusBlock>
      );
    case "unknown":
    case "unsupportedWallet":
      return (
        <StatusBlock glyph="x" tone="stop" wrap testId="s11-blocked">
          {b.title}
          <br />
          {b.detail}
        </StatusBlock>
      );
    case "pendingCorrupt":
      return (
        <div className="sg-error" data-testid="s11-pending-corrupt">
          <StatusBlock glyph="x" tone="stop" wrap testId="s11-blocked">
            {b.title}
            <br />
            {b.detail}
          </StatusBlock>
          <Button tone="secondary" wide onClick={onRetry} testId="s11-recheck">
            Check again
          </Button>
        </div>
      );
    case "pendingPersist":
      return (
        <div className="sg-error" data-testid="s11-pending-persist">
          <StatusBlock glyph="x" tone="stop" wrap testId="s11-blocked">
            {b.title}
            <br />
            {b.detail}
          </StatusBlock>
          <Button tone="primary" wide onClick={onRetry} testId="s11-retry-save">
            {b.hasSignedTx ? "Retry save" : "Try again"}
          </Button>
          {onContinueMemoryOnly ? (
            <Button tone="secondary" wide onClick={onContinueMemoryOnly} testId="s11-continue-memory">
              Continue in memory-only mode
            </Button>
          ) : null}
        </div>
      );
    case "pendingNetwork":
      return (
        <div className="sg-error" data-testid="s11-pending-network">
          <StatusBlock glyph="bang" wrap testId="s11-blocked">
            {b.title}
            <br />
            {b.detail}
          </StatusBlock>
          {b.choice ? <p className="sg-sigkey os-t-mono" data-testid="s11-signature">{shortKey(b.choice.signature)}</p> : null}
          <Button tone="secondary" wide onClick={onRetry} testId="s11-recheck">
            {b.choice?.label ?? "Check again"}
          </Button>
        </div>
      );
    case "signingInOtherTab":
      return (
        <div className="sg-error" data-testid="s11-other-tab">
          <StatusBlock glyph="bang" wrap testId="s11-blocked">
            {b.title}
            <br />
            {b.detail}
          </StatusBlock>
          <Button tone="secondary" wide onClick={onRetry} testId="s11-recheck">
            Check again
          </Button>
        </div>
      );
    case "refused":
      return (
        <StatusBlock glyph="x" tone="stop" wrap testId="s11-blocked">
          {b.message} Nothing to sign.
        </StatusBlock>
      );
    case "closed":
      return (
        <StatusBlock wrap testId="s11-blocked">
          {b.text}
        </StatusBlock>
      );
  }
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function SettlementSteps({ settlement, signature, at }: { settlement: Settlement | null | undefined; signature: Sig; at: number }) {
  const [now, setNow] = useState(() => Date.now());
  const pending = settlement?.state === "pending" ? settlement : null;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pending]);
  const s = settlement;
  // The keeper answered either way; a failure shows once, on the last step.
  const keeperState = !s || s.state === "pending" ? "now" : "done";
  const request = s && (s.state === "pending" || s.state === "refundPending") ? s.request : undefined;
  return (
    <Steps testId="s11-settlement">
      <Step
        n={1}
        state="done"
        word="Request sent"
        end={clock(at)}
        detail={<span>execute <span className="os-key__text">{shortKey(signature)}</span></span>}
        testId="s11-step-request"
      />
      <Step
        n={2}
        state={keeperState}
        word="Waiting for keeper"
        end={pending ? `expires in ${countdown(Math.max(0, pending.expiresAt - now))}` : undefined}
        detail={request ? <span>request <span className="os-key__text">{shortKey(request)}</span></span> : undefined}
        testId="s11-step-keeper"
      />
      {!s || s.state === "pending" ? (
        <Step n={3} state="todo" word="Outcome pending" detail="The position changes when a keeper fills the request." testId="s11-step-fill" />
      ) : s.state === "filled" ? (
        <Step
          n={3}
          state="done"
          word="Filled"
          detail={s.fillSig ? <span>fill <span className="os-key__text">{shortKey(s.fillSig)}</span></span> : undefined}
          testId="s11-step-fill"
        />
      ) : s.state === "refundPending" ? (
        <Step n={3} state="now" word="Refund pending" testId="s11-step-fill" />
      ) : s.state === "refunded" ? (
        <Step
          n={3}
          state="done"
          word="Refunded"
          detail={s.refundSig ? <>{s.reason} <span>refund <span className="os-key__text">{shortKey(s.refundSig)}</span></span></> : s.reason}
          testId="s11-step-fill"
        />
      ) : (
        <Step n={3} state="stop" word="Failed" detail={s.code} testId="s11-step-fill" />
      )}
    </Steps>
  );
}

export function SignSheet(props: SignSheetProps) {
  const { open, action, index, phase, projection, signer, authority, settlement, explorer, onConfirm, onRetry, onContinueMemoryOnly, onClose, connect } = props;
  const { price, checkingPrice, priceIssue } = props;
  const [acceptedKey, setAcceptedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const reviewId = useId();
  useEffect(() => { setExpanded(false); }, [open, index, action]);
  const coarse = useCoarsePointer();
  const read: SigningRead | undefined = "read" in phase ? phase.read : undefined;
  const actions = read?.actions ?? projection?.actions ?? [];
  const batch = read?.batch;
  const isBatch = read ? read.txKind === "batch" : projection?.kind === "batch";
  const terms = !isBatch && actions.length ? reviewTerms(actions) : undefined;
  const summary = batch ? `Batch of ${batch.size} ${batch.size === 1 ? "item" : "items"}`
    : isBatch ? "Review batch items" : terms?.title;
  const vault = read ? read.vaultIndex : (projection?.vaultIndex ?? null);
  const earlier = !!props.earlier || !read || read.status !== projection?.status ||
    read.statusAt !== projection.statusAt || JSON.stringify(read.actions) !== JSON.stringify(projection.actions);
  const needs = read ? needsAck(action, read, projection) || needsPriceAck(price) : false;
  const waitingPrice = price.state === "pending" || checkingPrice || !!price.blocked;
  const showExtraWarnings = action !== "reject" && action !== "cancel";
  // Pending and submitted signatures keep their independent status checks.
  const statusOnly = "signature" in phase && !!phase.signature || phase.p === "blocked" &&
    (phase.block.kind === "pendingNetwork" || phase.block.kind === "pendingCorrupt");
  const ended = !!props.sessionEnded && !statusOnly && phase.p !== "checking";
  const busy = !ended && (phase.p === "wallet" || phase.p === "sending");
  const isResult = ended || phase.p === "done" || phase.p === "failed" || phase.p === "unsettled";
  const endedPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ended && open) endedPanel.current?.querySelector("button")?.focus();
  }, [ended, open]);
  const changed = phase.p === "ready" && phase.changed === true;
  const unknownBlock = phase.p === "blocked" && phase.block.kind === "unknown" ? phase.block : undefined;
  const shownRead = phase.p === "ready" ? phase.read : null;
  // The hold starts over for each read it is offered on.
  const holdIds = useRef(new WeakMap<SigningRead, number>());
  let holdKey = 0;
  if (read) {
    const known = holdIds.current.get(read);
    holdKey = known ?? nextHold();
    if (known === undefined) holdIds.current.set(read, holdKey);
  }
  const ackKey = JSON.stringify([holdKey, action, signer?.key, needs, price.key, authority?.stamp, projection?.flags, projection?.simulation?.verdict]);
  // The finished hold is one-shot. A delayed or changed check needs a fresh button.
  const holdAttempt = JSON.stringify([ackKey, checkingPrice, priceIssue]);
  const acknowledged = acceptedKey === ackKey;
  const setAcknowledged = (checked: boolean) => setAcceptedKey(checked ? ackKey : null);
  useEffect(() => { setAcceptedKey(null); }, [ackKey, shownRead, priceIssue]);
  const flags: RiskFlag[] = read ? [...read.flags, ...(projection?.flags ?? []).filter((f) => !read.flags.some((g) => g.code === f.code))] : [];
  const contradicted = projection?.simulation?.verdict === "contradicted";

  const keyLine = signer ? <KeyLine wallet={signer.wallet} keyText={signer.key} device={coarse ? "phone" : "key"} testId="s11-key" /> : null;
  let afterText: string | null = null;
  // Only the fresh two-endpoint read can project the result of this member's vote.
  if (signer && read && phase.p !== "blocked") {
    const { approved, rejected, threshold, rejectCutoff } = read;
    if (action === "approve" || action === "approveAndExecute") {
      const next = approved.includes(signer.key) ? approved.length : approved.length + 1;
      afterText = `${next} of ${threshold} ${threshold === 1 ? "approval" : "approvals"}`;
    } else if (action === "reject") {
      const next = rejected.includes(signer.key) ? rejected.length : rejected.length + 1;
      afterText = next >= rejectCutoff ? "Rejects the proposal if your vote lands next." : `${next} of ${rejectCutoff} votes to reject. Voting stays open.`;
    } else if (action === "cancel") {
      afterText = cancelOutcome(read, signer.key);
    } else if (action === "execute") {
      afterText = settlesByKeeper(actions) ? "Request sent to keeper" : "Executes on chain";
    }
  }
  const payments = paymentReview(actions);
  const rows: [string, React.ReactNode][] = terms?.rows ?? [];
  if (vault !== null) rows.push([batch ? "Batch vault" : "From", `Vault ${vault}`]);
  if (batch && read) {
    rows.push(["Progress", <span data-testid="s11-batch-progress">{batch.executed} of {batch.size} {batch.size === 1 ? "item" : "items"} executed</span>]);
    rows.push(["Squadron", <KeyText value={read.multisig} full />]);
    rows.push(["Proposed by", <KeyText value={batch.creator} full />]);
  }
  if (read?.status === "approved" && (action === "cancel" || action === "execute")) {
    if (read.txKind === "config" && read.stale) rows.push(["Execution", "Blocked by a settings change"]);
    else if (read.executableAt !== undefined && read.executableAt <= 8_640_000_000_000_000) {
      rows.push(["Scheduled unlock", unlockDate(read.executableAt)]);
    }
  }
  if (afterText) rows.push([batch ? "If your vote lands" : "After your signature", afterText]);

  let body: React.ReactNode;
  if (ended) {
    body = (
      <div className="sg-stack" ref={endedPanel}>
        <StatusBlock glyph="bang" wrap testId="s11-session-ended">
          Your wallet connection changed. This review ended. Check the proposal status before starting a new review.
        </StatusBlock>
        <Button tone="secondary" wide onClick={onClose} testId="s11-session-close">Close review</Button>
      </div>
    );
  } else if (!signer) {
    body = (
      <div className="sg-stack">
        {rows.length ? <KvRows rows={rows} /> : null}
        <StatusBlock testId="s11-blocked">Connect a wallet to vote</StatusBlock>
        {connect}
      </div>
    );
  } else if (phase.p === "checking" || phase.p === "ready" || phase.p === "blocked" || phase.p === "error") {
    const warning = changed || !!authority?.problem || needs || priceIssue || !!price.blocked || flags.length > 0 || !!payments?.notes.length;
    const count = actions.length === 1 ? "1 action" : actions.length + " actions";
    body = (
      <div className={phase.p === "ready" ? "sg-stack sg-review" : "sg-stack"} data-expanded={expanded}>
        {phase.p === "ready" ? (
          <button
            type="button" className="sg-expand os-t-label" data-testid="s11-expand"
            aria-controls={reviewId} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          >
            <span>{expanded ? "Compact review" : "Expand review"}</span>
            <span className={warning ? "sg-expand__warning os-t-caption" : "os-t-caption"}>
              {authority?.problem ? "Check access" : changed ? "Proposal changed" : payments?.repeated ? "Repeated destination" :
                warning ? needs && acknowledged ? "Warning reviewed" : "Check warnings" : count}
            </span>
          </button>
        ) : null}
        <div
          id={reviewId} className="sg-review__details sg-stack"
          role="region" aria-label="Proposal details and warnings" tabIndex={phase.p === "ready" ? 0 : undefined}
        >
          {changed ? (
            <StatusBlock glyph="bang" wrap testId="s11-changed">
              This proposal changed. Read it again before you hold.
            </StatusBlock>
          ) : null}
          {rows.length ? <KvRows rows={rows} testId="s11-rows" /> : <Skeleton kind="line" />}
          {batch && read ? (
            <div className="sg-stack" data-testid="s11-batch-vote">
              {action === "cancel" ? <>
                <p className="sg-note os-t-body-small">
                  This vote covers every remaining item. Completed items cannot be reversed.
                  More items can run before enough cancellation votes land.
                </p>
                {!batch.needsResize ? <p className="sg-note os-t-caption">
                  Your wallet pays the network fee. If the roster grows before confirmation, the program may also charge rent for extra account space.
                </p> : null}
              </> : action === "reject" ? (
                <p className="sg-note os-t-body-small">
                  You’re voting to reject the entire batch.{signer && read.approved.includes(signer.key) ? " This replaces your earlier approval." : ""}
                </p>
              ) : null}
            </div>
          ) : read ? <ActionList actions={read.actions} tokenPayments={read.tokenPayments} blocked={unknownBlock !== undefined} /> : null}
          {phase.p === "ready" && authority ? <AuthorityList review={authority} /> : null}
          {!batch && <SimulationTags projection={projection} earlier={earlier} action={action} executeChecked={phase.p === "ready"} />}
          {read ? <Warnings flags={flags} config={showExtraWarnings && read.txKind === "config"} contradicted={showExtraWarnings && contradicted} /> : null}
          {phase.p === "ready" && phase.storageNotice ? (
            <StatusBlock glyph="bang" wrap testId="s11-storage-fallback">
              {phase.storageNotice}
            </StatusBlock>
          ) : null}
          {phase.p === "ready" && priceIssue && (
            <StatusBlock glyph="bang" wrap testId="s11-price-changed">
              {priceIssue === "expired" ? "The price check didn’t finish. Check your connection, then hold again."
                : "The price check changed. Review it before holding again."}
            </StatusBlock>
          )}
          {phase.p === "ready" && (price.message || checkingPrice) && (
            <StatusBlock glyph="bang" wrap testId="s11-price">
              {checkingPrice ? "Checking prices again…" : price.message}
            </StatusBlock>
          )}
          {phase.p === "ready" && needs && !waitingPrice && !authority?.problem ? <AckRow checked={acknowledged} onChange={setAcknowledged} /> : null}
        </div>
        <div className="sg-foot">
          {phase.p === "blocked" ? (
            <BlockView phase={phase} onRetry={onRetry} onContinueMemoryOnly={onContinueMemoryOnly} />
          ) : phase.p === "ready" && authority?.problem ? (
            <StatusBlock glyph="bang" wrap testId="s11-access-block">{authority.problem}</StatusBlock>
          ) : phase.p === "ready" && price.blocked ? (
            <Button tone="secondary" wide onClick={props.onRecheckPrice} testId="s11-recheck">Check again</Button>
          ) : phase.p === "error" ? (
            <div className="sg-error" data-testid="s11-error">
              <StatusBlock glyph="bang" wrap>
                {phase.message}
              </StatusBlock>
              <Button tone="secondary" wide onClick={onRetry} testId="s11-retry">
                Try again
              </Button>
            </div>
          ) : (
            <Hold key={holdAttempt} action={action} index={index} acknowledged={acknowledged} needs={needs} onConfirm={() => onConfirm(acknowledged)} disabled={phase.p !== "ready" || waitingPrice} checking={phase.p === "checking"} />
          )}
          {keyLine}
        </div>
      </div>
    );
  } else if (phase.p === "wallet") {
    body = (
      <div className="sg-stack">
        <StatusBlock glyph="finger" testId="s11-wallet">
          Confirm in {signer.wallet}
        </StatusBlock>
        <Button tone="secondary" small onClick={onRetry} testId="s11-back">
          Back
        </Button>
        <div className="sg-foot">{keyLine}</div>
      </div>
    );
  } else if (phase.p === "sending") {
    body = (
      <div className="sg-stack">
        <StatusBlock lead={<SendingDots />} testId="s11-sending">
          {phase.otherSigner ? "Checking another member's execute" : "Sending"}
        </StatusBlock>
        {phase.otherSigner ? (
          <StatusBlock glyph="bang" wrap testId="s11-other-signer">
            Pending execute signed by {shortKey(phase.otherSigner)}
          </StatusBlock>
        ) : null}
        {phase.storageNotice ? (
          <StatusBlock glyph="bang" wrap testId="s11-storage-fallback">
            {phase.storageNotice}
          </StatusBlock>
        ) : null}
        <p className="sg-sigkey os-t-mono" data-testid="s11-signature">{shortKey(phase.signature)}</p>
      </div>
    );
  } else if (phase.p === "done") {
    const after = phase.after;
    const resolvedRead = after ?? phase.read;
    const orders = resolvedRead?.actions ?? projection?.actions ?? [];
    const keeper = (action === "execute" || action === "approveAndExecute") && settlesByKeeper(orders);
    const group = keeper && severalOrders(orders);
    const formation = action === "approve" ? after : undefined;
    const executableAt = after && after.status === "approved" && action === "approve" ? after.statusAt + after.timeLockSec * 1000 - after.chainNow + after.readAt : undefined;
    const sealStates: ArrowState[] | undefined = formation
      ? Array.from({ length: Math.max(1, formation.voters.length) }, (_, i) => (i < formation.approved.length ? "on" : "off"))
      : undefined;
    const refreshing = phase.refreshing === true && !after;
    const refreshingLine = (
      <span className="os-t-caption os-faint" role="status" data-testid="s11-refreshing">
        <Tag id="stale" />
      </span>
    );
    body = (
      <div className="sg-stack">
        {keeper ? (
          <ResultHead tone="pass" word={resultWord(action, after)} testId="s11-result">
            {refreshing ? (
              refreshingLine
            ) : summary ? (
              <span className="os-t-caption os-faint">{summary}</span>
            ) : null}
          </ResultHead>
        ) : (
          <Seal
            word={resultWord(action, after)}
            tone={action === "reject" || action === "cancel" ? "stop" : undefined}
            art={!refreshing && formation && action === "approve" ? <Arrows n={Math.max(1, formation.voters.length)} size={64} states={sealStates} /> : undefined}
            hint={
              executableAt !== undefined && after && after.timeLockSec > 0 ? (
                <CountdownChip executableAt={executableAt} testId="s11-countdown" />
              ) : !refreshing && !formation && summary ? (
                summary
              ) : undefined
            }
            testId="s11-result"
          >
            {refreshing ? (
              refreshingLine
            ) : action === "cancel" ? (
              <p className="sg-note os-t-body-small" data-testid="s11-cancellation">{cancellationReceipt(after)}</p>
            ) : action === "reject" ? (
              <p className="sg-note os-t-body-small" data-testid="s11-rejection">{rejectionReceipt(after)}</p>
            ) : formation ? (
              <Formation
                voters={formation.voters.length}
                threshold={formation.threshold}
                approved={formation.approved.length}
                rejected={formation.rejected.length}
                freshIndex={action === "approve" ? formation.approved.length - 1 : undefined}
                testId="s11-formation"
              />
            ) : null}
          </Seal>
        )}
        {group && <StatusBlock wrap>Order outcomes are unverified. Check each position separately before placing another order.</StatusBlock>}
        {keeper && !group ? null : (
          <SignatureRow
            signature={phase.signature}
            explorer={explorer("tx", phase.signature)}
            testId="s11-signature"
            copyTestId="s11-copy"
            explorerTestId="s11-explorer"
          />
        )}
        {keeper && !group ? <SettlementSteps settlement={settlement} signature={phase.signature} at={phase.at} /> : null}
        <Button tone={keeper ? "secondary" : "primary"} wide onClick={onClose} testId="s11-done">
          Done
        </Button>
      </div>
    );
  } else if (phase.p === "unsettled") {
    body = (
      <div className="sg-stack">
        <ResultHead tone="stop" word="Check proposal" testId="s11-result">
          <span className="os-t-caption os-faint" data-testid="s11-error-line">{phase.message}</span>
        </ResultHead>
        {phase.otherSigner ? (
          <StatusBlock glyph="bang" wrap testId="s11-other-signer">
            Pending execute signed by another member ({shortKey(phase.otherSigner)})
          </StatusBlock>
        ) : null}
        {phase.storageNotice ? (
          <StatusBlock glyph="bang" wrap testId="s11-storage-fallback">
            {phase.storageNotice}
          </StatusBlock>
        ) : null}
        <SignatureRow
          signature={phase.signature}
          explorer={explorer("tx", phase.signature)}
          testId="s11-signature"
          copyTestId="s11-copy"
          explorerTestId="s11-explorer"
        />
        <Button tone="primary" wide onClick={onRetry} testId="s11-check-status">
          Check status
        </Button>
        <Button tone="secondary" wide onClick={onClose} testId="s11-done">
          Done
        </Button>
      </div>
    );
  } else {
    body = (
      <div className="sg-stack">
        <ResultHead tone="stop" word={phase.word} testId="s11-result">
          <span className="os-t-caption os-faint" data-testid="s11-error-line">{phase.message}</span>
        </ResultHead>
        {phase.signature ? (
          <SignatureRow
            signature={phase.signature}
            explorer={explorer("tx", phase.signature)}
            testId="s11-signature"
            copyTestId="s11-copy"
            explorerTestId="s11-explorer"
          />
        ) : null}
        <Button tone="primary" wide onClick={onRetry} testId="s11-retry">
          Try again
        </Button>
        <Button tone="secondary" wide onClick={onClose} testId="s11-done">
          Done
        </Button>
      </div>
    );
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dismissible={!busy}
      label={`Sign proposal ${index}`}
      title={sheetPlacard(action, unknownBlock)}
      meta={`#${index}`}
      heading={isResult ? undefined : summary}
      testId="s11"
    >
      <div key={phase.p} className="sg-fade" data-phase={phase.p}>
        {body}
      </div>
    </Sheet>
  );
}
