/**
 * The S10 dock: the one verb this signer has on this proposal, or the reason there is none.
 * Verbs hand off to the sign sheet (S11), which holds to confirm and talks to the wallet; the dock
 * itself never signs. Endpoint mismatch and a failed execute check cannot be acknowledged.
 */
import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import type { ProposalView, Settlement as SettlementState, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { Button, CountdownChip, Glyph, KeyLine, KeyText, NothingToSign, SettlementChip, Tag } from "@opensquadron/ui-web";
import { navigate } from "../../app/index.ts";
import { useSettlement } from "../../data/api/index.ts";
import { isExecuteCheckBehind } from "./executeCheck.ts";
import { useExecuteCheck, useTabbarLift } from "./hooks.ts";
import { needsPriceAck } from "../intel/priceGate.ts";
import { usePriceGate } from "../intel/usePriceGate.ts";
import { dockState, signHref } from "./model.ts";
import type { SignAction, Viewer } from "./model.ts";
import { W } from "./words.ts";

/** Opens the shell's identity dialog, the one place a wallet connects. */
function openIdentity(): void {
  document.querySelector<HTMLButtonElement>('[data-testid="identity-button"]')?.click();
}

function Settlement({ data }: { data: SettlementState }) {
  const sig = data.state === "filled" ? data.fillSig : data.state === "refunded" ? data.refundSig : data.state === "pending" || data.state === "refundPending" ? data.request : undefined;
  return (
    <div className="pd-settle" data-testid="s10-settlement">
      <SettlementChip settlement={data} />
      {sig ? <KeyText value={sig} /> : null}
    </div>
  );
}

export function Dock({ p, snapshot, viewer, walletName, now }: { p: ProposalView; snapshot: SquadronSnapshot; viewer: Viewer; walletName: string | null; now: UnixMs }) {
  const [ack, setAck] = useState<string | null>(null);
  const lift = useTabbarLift();
  const first = dockState(p, snapshot, viewer, now);
  const check = useExecuteCheck(p, viewer.canSign ? viewer.key : null, first.kind === "ready" && !p.executeCheck);
  const state = check ? dockState({ ...p, executeCheck: check }, snapshot, viewer, now) : first;
  const checking = first.kind === "ready" && !p.executeCheck && (!check || isExecuteCheckBehind(check)) && viewer.canSign;
  const settlement = useSettlement({ multisig: p.multisig, index: p.index }, { enabled: state.kind === "settlement" });
  const voting = state.kind === "vote";
  const executing = state.kind === "ready" && state.canExecute;
  const { gate } = usePriceGate(p.multisig, voting || executing ? p.actions : []);
  const pending = gate.state === "pending";
  const flagged = (voting && state.flagged) || needsPriceAck(gate);
  const ackKey = JSON.stringify([p.multisig, p.index, p.status, viewer.key, p.innerMessageB64, p.flags, gate.key]);
  useEffect(() => setAck(null), [ackKey]);
  const notice = (
    <>
      {gate.message && <p className="pd-price os-t-body-small" role="status" data-testid="s10-price-gate" data-level={gate.state}>{gate.message}</p>}
      {flagged && !pending && (
        <label className="os-ack">
          <input type="checkbox" checked={ack === ackKey} onChange={(e) => setAck(e.target.checked ? ackKey : null)} data-testid="s10-ack" />
          <span>{W.ack}</span>
        </label>
      )}
    </>
  );
  // An executed hedge with no settlement read yet has nothing to show: no empty bar over the page.
  if (state.kind === "none" || (state.kind === "settlement" && !settlement.data)) return null;
  const go = (action: SignAction) => navigate(signHref(p.multisig, p.index, action));
  const keyLine = walletName && viewer.key ? (
    <div className="pd-key">
      <KeyLine wallet={walletName} keyText={viewer.key} />
    </div>
  ) : null;
  const style = { "--pd-dock-lift": `${lift}px` } as CSSProperties;

  let body;
  let signs = false;
  switch (state.kind) {
    case "vote":
      signs = true;
      body = (
        <>
          {notice}
          <div className="os-row">
            <Button tone="secondary" testId="s10-reject" onClick={() => go("reject")}>{W.reject}</Button>
            {flagged ? (
              <Button tone="danger" glyph="dart" disabled={pending || ack !== ackKey} testId="s10-approve" onClick={() => go("approve-anyway")}>{W.approveAnyway}</Button>
            ) : state.approveExecute ? (
              <Button tone="primary" glyph="dart" disabled={pending} testId="s10-approve" onClick={() => go("approve-execute")}>{W.approveAndExecute}</Button>
            ) : (
              <Button tone="primary" glyph="dart" disabled={pending} testId="s10-approve" onClick={() => go("approve")}>{W.approve}</Button>
            )}
          </div>
        </>
      );
      break;
    case "unknown":
      signs = state.canReject || state.canCancel;
      body = (
        <>
          <div className="os-block os-block--wrap pd-unknown" role="status" data-testid="s10-unknown">
            <Glyph name="x" />
            <span>{W.unknownInstruction}</span>
          </div>
          {state.canReject || state.canCancel ? (
            <div className="os-row pd-dock__actions">
              {state.canReject ? <Button tone="secondary" wide testId="s10-reject" onClick={() => go("reject")}>{W.reject}</Button> : null}
              {state.canCancel ? <Button tone="secondary" wide testId="s10-cancel" onClick={() => go("cancel")}>{W.cancel}</Button> : null}
            </div>
          ) : null}
        </>
      );
      break;
    case "mismatch":
      body = <NothingToSign reason="endpoints" testId="s10-nothing" />;
      break;
    case "execFailed":
      body = (
        <>
          <NothingToSign reason="executeCheck" testId="s10-nothing" />
          {state.reason ? <p className="pd-reason os-t-mono-small">{state.reason}</p> : null}
        </>
      );
      break;
    case "waiting":
      body = (
        <div className="os-block os-block--plain" role="status" data-testid="s10-waiting">
          <Glyph name="clock" />
          <span>{W.youApproved(state.more)}</span>
        </div>
      );
      break;
    case "locked":
      signs = state.canCancel;
      body = (
        <div className="os-row">
          {state.canCancel ? <Button tone="secondary" testId="s10-cancel" onClick={() => go("cancel")}>{W.cancel}</Button> : null}
          <div className="os-block os-block--plain" role="status">
            <CountdownChip executableAt={state.executableAt} />
          </div>
        </div>
      );
      break;
    case "ready":
      signs = true;
      body = (
        <>
          {notice}
          {state.canExecute ? (
            <div className="pd-dock__tag">
              <Tag id="executeCheckPassed" />
            </div>
          ) : checking ? (
            <p className="pd-reason os-t-caption" role="status" data-testid="s10-exec-checking">{W.checkingExecute}</p>
          ) : null}
          <div className="os-row">
            {state.canCancel ? <Button tone="secondary" testId="s10-cancel" onClick={() => go("cancel")}>{W.cancel}</Button> : null}
            <Button tone="pass" glyph="play" disabled={!state.canExecute || pending || (flagged && ack !== ackKey)} testId="s10-execute" onClick={() => go("execute")}>{W.execute}</Button>
          </div>
        </>
      );
      break;
    case "repropose":
      signs = true;
      body = (
        <div className="os-row">
          <Button tone="primary" testId="s10-repropose" onClick={() => go("repropose")}>{W.proposeAgain}</Button>
        </div>
      );
      break;
    case "settlement":
      body = settlement.data ? <Settlement data={settlement.data} /> : null;
      break;
    case "rejected":
      body = (
        <div className="os-block os-block--plain" role="status" data-testid="s10-finished">
          <Glyph name="dash" />
          <span>{W.rejectedNothingMoved}</span>
        </div>
      );
      break;
    case "watch":
      body = (
        <div className="os-row">
          <div className="os-block os-block--plain" role="status" data-testid="s10-watch">
            <span>{W.connectToVote}</span>
          </div>
          <Button tone="primary" className="pd-fit" testId="s10-connect" onClick={openIdentity}>{W.connect}</Button>
        </div>
      );
      break;
  }
  return (
    <div className="pd-dock" style={style} data-testid="s10-dock" data-dock={state.kind}>
      {body}
      {signs ? keyLine : null}
    </div>
  );
}
