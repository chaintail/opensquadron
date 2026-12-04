/**
 * S11: the sign sheet. One sheet, its states in place: ready (or the block that stands where the
 * hold would be), wallet, sending, result, and for a keeper venue the settlement steps. The hold is
 * the only filled control while it is offered.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { ProposalView, Settlement, Sig } from "@opensquadron/contracts";
import {
  Button, CountdownChip, Formation, HoldToConfirm, KeeperTags, NothingToSign, SettlementChip, Sheet, shortKey, Tag, countdown,
} from "@opensquadron/ui-web";
import type { SheetAction, SigningRead } from "./engine.ts";
import { amountOf, HOLD_VERB, longHold, needsAck, RESULT_WORD, settlesByKeeper, summaryOf, VERB_PLACARD } from "./model.ts";
import { KeyLine, KvRows, ResultHead, SendingDots, SigRow, Skeleton, StatusBlock, Step, Steps } from "./parts.tsx";
import type { Phase } from "./useSignFlow.ts";

export interface SignSheetProps {
  open: boolean;
  action: SheetAction;
  index: string;
  phase: Phase;
  /** The proposal as the read path shows it: simulation tags and the summary while checking. */
  projection?: ProposalView;
  /** Null when no wallet is connected. */
  signer: { key: string; wallet: string } | null;
  settlement?: Settlement | null;
  explorer: (kind: "tx" | "address", value: string) => string;
  onConfirm: () => void;
  onRetry: () => void;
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

function SimulationTags({ projection, action, executeChecked }: { projection?: ProposalView; action: SheetAction; executeChecked: boolean }) {
  const keeper = projection ? settlesByKeeper(projection.actions) : false;
  const verdict = projection?.simulation?.verdict;
  return (
    <div className="sg-tags">
      {verdict === "contradicted" ? <Tag id="contradicted" /> : verdict === "confirmed" ? (keeper ? <KeeperTags /> : <Tag id="simulatedAsVault" />) : <Tag id="notSimulated" />}
      {executeChecked && (action === "execute" || action === "approveAndExecute") ? <Tag id="executeCheckPassed" testId="s11-exec-check" /> : null}
      {projection?.stale ? <Tag id="stale" /> : null}
    </div>
  );
}

function Hold({ action, index, acknowledged, needs, onConfirm, disabled }: { action: SheetAction; index: string; acknowledged: boolean; needs: boolean; onConfirm: () => void; disabled?: boolean }) {
  const verb = HOLD_VERB[action];
  const wrap = action === "execute" ? "sg-holdwrap sg-holdwrap--execute" : action === "cancel" ? "sg-holdwrap sg-holdwrap--cancel" : "sg-holdwrap";
  return (
    <div className={wrap}>
      <HoldToConfirm
        verb={verb}
        object={`proposal ${index}`}
        onConfirm={onConfirm}
        long={longHold(action, needs)}
        danger={action === "reject" || (needs && verb === "approve")}
        disabled={disabled || (needs && !acknowledged)}
        anyway={needs}
        testId="s11-hold"
      />
    </div>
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

function BlockView({ phase }: { phase: Extract<Phase, { p: "blocked" }> }) {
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
      <Step state="done" word="Request sent" end={clock(at)} detail={`execute ${shortKey(signature)}`} testId="s11-step-request" />
      <Step
        state={keeperState}
        word="Waiting for keeper"
        end={pending ? `expires in ${countdown(Math.max(0, pending.expiresAt - now))}` : undefined}
        detail={request ? `request ${shortKey(request)}` : undefined}
        testId="s11-step-keeper"
      />
      {!s || s.state === "pending" ? (
        <Step state="todo" word="Filled" detail="The position changes when a keeper fills the request." testId="s11-step-fill" />
      ) : s.state === "filled" ? (
        <Step state="done" word="Filled" detail={s.fillSig ? `fill ${shortKey(s.fillSig)}` : undefined} testId="s11-step-fill" />
      ) : s.state === "refundPending" ? (
        <Step state="now" word="Refund pending" testId="s11-step-fill" />
      ) : s.state === "refunded" ? (
        <Step state="done" word="Refunded" detail={s.refundSig ? <>{s.reason} {`refund ${shortKey(s.refundSig)}`}</> : s.reason} testId="s11-step-fill" />
      ) : (
        <Step state="stop" word="Failed" detail={s.code} testId="s11-step-fill" />
      )}
    </Steps>
  );
}

export function SignSheet(props: SignSheetProps) {
  const { open, action, index, phase, projection, signer, settlement, explorer, onConfirm, onRetry, onClose, connect } = props;
  const [acknowledged, setAcknowledged] = useState(false);
  const coarse = useCoarsePointer();
  const read: SigningRead | undefined = "read" in phase ? phase.read : undefined;
  const actions = read?.actions ?? projection?.actions ?? [];
  const summary = actions.length ? summaryOf(actions) : undefined;
  const amount = actions.length ? amountOf(actions) : null;
  const vault = read?.vaultIndex ?? projection?.vaultIndex ?? null;
  const needs = read ? needsAck(action, read, projection) : false;
  const busy = phase.p === "wallet" || phase.p === "sending";
  const isResult = phase.p === "done" || phase.p === "failed";
  const lastAck = useRef(needs);
  useEffect(() => {
    if (lastAck.current !== needs) setAcknowledged(false);
    lastAck.current = needs;
  }, [needs]);

  const keyLine = signer ? <KeyLine wallet={signer.wallet} keyText={signer.key} coarse={coarse} /> : null;
  const rows: [string, React.ReactNode][] = [];
  if (amount) rows.push(["Amount", amount]);
  if (vault !== null) rows.push(["From", `Vault ${vault}`]);

  let body: React.ReactNode;
  if (!signer) {
    body = (
      <div className="sg-stack">
        {rows.length ? <KvRows rows={rows} /> : null}
        <StatusBlock testId="s11-blocked">Connect a wallet to vote</StatusBlock>
        {connect}
      </div>
    );
  } else if (phase.p === "checking" || phase.p === "ready" || phase.p === "blocked" || phase.p === "error") {
    body = (
      <div className="sg-stack">
        {rows.length ? <KvRows rows={rows} testId="s11-rows" /> : <Skeleton kind="line" />}
        <SimulationTags projection={projection} action={action} executeChecked={phase.p === "ready"} />
        {phase.p === "ready" && needs ? <AckRow checked={acknowledged} onChange={setAcknowledged} /> : null}
        {phase.p === "blocked" ? (
          <BlockView phase={phase} />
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
          <Hold action={action} index={index} acknowledged={acknowledged} needs={needs} onConfirm={onConfirm} disabled={phase.p !== "ready"} />
        )}
        {keyLine}
      </div>
    );
  } else if (phase.p === "wallet") {
    body = (
      <div className="sg-stack">
        <StatusBlock local="finger" testId="s11-wallet">
          Confirm in {signer.wallet}
        </StatusBlock>
        <Button tone="secondary" small onClick={onRetry} testId="s11-back">
          Back
        </Button>
        {keyLine}
      </div>
    );
  } else if (phase.p === "sending") {
    body = (
      <div className="sg-stack">
        <StatusBlock testId="s11-sending">
          <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--spacing-3)" }}>
            <SendingDots />
            Sending
          </span>
        </StatusBlock>
        <div className="sg-key os-t-mono-small" data-testid="s11-signature">{shortKey(phase.signature)}</div>
      </div>
    );
  } else if (phase.p === "done") {
    const after = phase.after;
    const keeper = (action === "execute" || action === "approveAndExecute") && settlesByKeeper(phase.read.actions);
    const formation = action === "approve" || action === "reject" ? (after ?? phase.read) : undefined;
    const executableAt = after && after.status === "approved" && action === "approve" ? after.statusAt + after.timeLockSec * 1000 - after.chainNow + after.readAt : undefined;
    body = (
      <div className="sg-stack">
        <ResultHead tone="pass" word={RESULT_WORD[action]} testId="s11-result">
          {formation ? (
            <Formation voters={formation.voters.length} threshold={formation.threshold} approved={formation.approved.length} rejected={formation.rejected.length} freshIndex={action === "approve" ? formation.approved.length - 1 : undefined} testId="s11-formation" />
          ) : summary ? (
            <span className="os-t-caption os-faint">{summary}</span>
          ) : null}
        </ResultHead>
        {keeper ? null : <SigRow signature={phase.signature} explorer={explorer("tx", phase.signature)} testId="s11-signature" />}
        {executableAt !== undefined && after && after.timeLockSec > 0 ? (
          <div className="sg-tags">
            <CountdownChip executableAt={executableAt} testId="s11-countdown" />
          </div>
        ) : null}
        {keeper ? <SettlementSteps settlement={settlement} signature={phase.signature} at={phase.at} /> : null}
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
        {phase.signature ? <SigRow signature={phase.signature} explorer={explorer("tx", phase.signature)} testId="s11-signature" /> : null}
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
      title={VERB_PLACARD[action]}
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
