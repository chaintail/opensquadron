/**
 * The reclaim sheet: one sheet, its states in place. Ready, or the block that stands where the hold
 * would be; then wallet, sending and the result. The hold is the only filled control while it is
 * offered. What it shows is what the intent covers: the decode of the payload this device read.
 */
import type { ReactNode } from "react";
import { Button, Glyph, NothingToSign, Sheet, shortKey } from "@opensquadron/ui-web";
import type { Address } from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import type { Phase } from "./useReclaim.ts";
import { leadAction } from "./model.ts";
import { ReclaimHold } from "./ReclaimHold.tsx";
import { W } from "./words.ts";

export interface ReclaimSheetProps {
  open: boolean;
  index: string;
  /** The row's own title, shown until the device's read has its own. */
  fallbackTitle: string;
  phase: Phase;
  /** Null when no wallet is connected. */
  signer: { key: Address; wallet: string } | null;
  /** The name a key carries in this squadron: a vault's name, a member's label, or its short form. */
  nameOf: (key: Address) => string;
  explorer: (kind: "tx" | "address", value: string) => string;
  onConfirm: () => void;
  onRetry: () => void;
  onClose: () => void;
  connect?: ReactNode;
}

function Status({ glyph, tone, children, testId }: { glyph?: "bang" | "x"; tone?: "stop"; children: ReactNode; testId?: string }) {
  return (
    <div className={tone === "stop" ? "ac-status ac-status--stop os-t-label" : "ac-status os-t-label"} role="status" data-testid={testId}>
      {glyph ? <Glyph name={glyph} className="ac-glyph" /> : null}
      <span>{children}</span>
    </div>
  );
}

/** A key as the squadron names it; a key with no name is the machine-checkable thing it is, in mono. */
function Who({ keyText, nameOf }: { keyText: Address; nameOf: (key: Address) => string }) {
  const name = nameOf(keyText);
  return name === shortKey(keyText) ? <span className="os-t-mono">{name}</span> : <span>{name}</span>;
}

function Rows({ rows, testId, skeleton }: { rows: [string, ReactNode][]; testId?: string; skeleton?: boolean }) {
  return (
    <dl className={skeleton ? "ac-kv ac-kv--skeleton os-t-body" : "ac-kv os-t-body"} data-testid={testId} aria-hidden={skeleton || undefined}>
      {rows.map(([k, v]) => (
        <div key={k} className="ac-kv__row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Why({ phase }: { phase: Extract<Phase, { p: "blocked" }> }) {
  const b = phase.block;
  switch (b.kind) {
    case "endpoints":
      return <NothingToSign reason="endpoints" testId="s15-blocked" />;
    case "gone":
      return <Status testId="s15-blocked">{W.sheetClosed}</Status>;
    case "refused":
      return (
        <Status glyph="x" tone="stop" testId="s15-blocked">
          {`${b.message} ${W.sheetNothingToSign}`}
        </Status>
      );
    case "rule":
      return (
        <Status testId="s15-blocked">
          {b.reason === "noCollector" ? W.sheetNoCollector : b.reason === "batch" ? W.sheetBatch : W.sheetOpen}
        </Status>
      );
  }
}

function SignatureRow({ signature, explorer }: { signature: string; explorer: string }) {
  const copy = () => void navigator.clipboard?.writeText(signature).catch(() => undefined);
  return (
    <div className="ac-sig" data-testid="s15-signature">
      <span className="ac-sig__text os-t-mono-small" title={signature}>
        {shortKey(signature)}
      </span>
      <button type="button" className="ac-link os-t-label" onClick={copy} aria-label="Copy signature">
        Copy
      </button>
      <a className="ac-link os-t-label" href={explorer} target="_blank" rel="noreferrer" data-testid="s15-explorer">
        Explorer
      </a>
    </div>
  );
}

function Result({ tone, word, children }: { tone: "pass" | "stop"; word: string; children?: ReactNode }) {
  return (
    <div className={tone === "stop" ? "ac-res ac-res--stop" : "ac-res"} data-testid="s15-result">
      <span className="ac-res__icon">
        <Glyph name={tone === "stop" ? "x" : "check"} />
      </span>
      <div className="ac-res__text">
        <p className="ac-res__word os-t-figure">{word}</p>
        {children}
      </div>
    </div>
  );
}

export function ReclaimSheet(props: ReclaimSheetProps) {
  const { open, index, fallbackTitle, phase, signer, nameOf, explorer, onConfirm, onRetry, onClose, connect } = props;
  const read = "read" in phase ? phase.read : undefined;
  const lead = read ? leadAction({ actions: read.actions }) : undefined;
  const heading = lead ? describe(lead).title : fallbackTitle;
  const busy = phase.p === "wallet" || phase.p === "sending";
  const rows = (): [string, ReactNode][] => [
    [W.sheetRentTo, read?.collector ? <Who key="to" keyText={read.collector} nameOf={nameOf} /> : "—"],
    [W.sheetFeeBy, W.sheetYou],
  ];

  let body: ReactNode;
  if (!signer) {
    body = (
      <div className="ac-stack">
        <Status testId="s15-blocked">{W.sheetConnect}</Status>
        {connect}
      </div>
    );
  } else if (phase.p === "retired") {
    body = (
      <div className="ac-stack">
        <p className="os-t-body" role="alert" data-testid="s15-retired">
          This wallet session ended or can’t sign. Close this review, reconnect your wallet and choose Reclaim again.
        </p>
        <Button autoFocus wide onClick={onClose} testId="s15-done">Close review</Button>
      </div>
    );
  } else if (phase.p === "checking" || phase.p === "ready" || phase.p === "blocked" || phase.p === "error") {
    body = (
      <div className="ac-stack">
        {phase.p === "checking" ? (
          <Rows skeleton rows={[[W.sheetRentTo, W.vault(0)], [W.sheetFeeBy, W.sheetYou]]} testId="s15-checking" />
        ) : read ? (
          <Rows rows={rows()} testId="s15-rows" />
        ) : null}
        {phase.p === "blocked" ? (
          <Why phase={phase} />
        ) : phase.p === "error" ? (
          <div className="ac-stack" data-testid="s15-error">
            <Status glyph="bang">{phase.message}</Status>
            <Button tone="secondary" wide onClick={onRetry} testId="s15-retry">
              {W.tryAgain}
            </Button>
          </div>
        ) : (
          <div className="ac-holdwrap">
            <ReclaimHold index={index} onConfirm={onConfirm} disabled={phase.p !== "ready"} testId="s15-hold" />
          </div>
        )}
        <div className="ac-key os-t-mono-small" data-testid="s15-key">
          {`Signs with ${signer.wallet}, key ${shortKey(signer.key)}`}
        </div>
      </div>
    );
  } else if (phase.p === "wallet") {
    body = (
      <div className="ac-stack">
        <Status testId="s15-wallet">{W.sheetWallet(signer.wallet)}</Status>
        <Button tone="secondary" small onClick={onRetry} testId="s15-back">
          {W.back}
        </Button>
      </div>
    );
  } else if (phase.p === "sending") {
    body = (
      <div className="ac-stack">
        <Status testId="s15-sending">{phase.watching ? "Checking the original signature…" : W.sheetSending}</Status>
        <div className="ac-key os-t-mono-small" data-testid="s15-signature">
          {shortKey(phase.signature)}
        </div>
      </div>
    );
  } else if (phase.p === "pending") {
    body = (
      <div className="ac-stack" data-testid="s15-pending">
        <Status glyph="bang">Waiting for confirmation</Status>
        {phase.message && <p className="os-t-body" role="alert">{phase.message}</p>}
        <p className="os-t-body">Checking again won’t request another signature or resend the transaction.</p>
        <SignatureRow signature={phase.signature} explorer={explorer("tx", phase.signature)} />
        <Button tone="primary" wide onClick={onRetry} testId="s15-check">Check status</Button>
        <Button tone="secondary" wide onClick={onClose} testId="s15-done">{W.done}</Button>
      </div>
    );
  } else if (phase.p === "done") {
    body = (
      <div className="ac-stack">
        <Result tone="pass" word={W.sheetDone}>
          <span className="os-t-caption os-faint">{`${W.sheetRentTo} ${read?.collector ? nameOf(read.collector) : ""}`.trim()}</span>
        </Result>
        <SignatureRow signature={phase.signature} explorer={explorer("tx", phase.signature)} />
        <Button tone="secondary" wide onClick={onClose} testId="s15-done">
          {W.done}
        </Button>
      </div>
    );
  } else {
    body = (
      <div className="ac-stack">
        <Result tone="stop" word={phase.word}>
          <span className="os-t-caption os-faint" data-testid="s15-error-line">
            {phase.message}
          </span>
        </Result>
        {phase.signature ? <SignatureRow signature={phase.signature} explorer={explorer("tx", phase.signature)} /> : null}
        <Button tone="primary" wide onClick={onRetry} testId="s15-retry">
          {W.tryAgain}
        </Button>
        <Button tone="secondary" wide onClick={onClose} testId="s15-done">
          {W.done}
        </Button>
      </div>
    );
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dismissible={!busy}
      label={W.rentFor(index)}
      title={W.sheetTitle}
      meta={`#${index}`}
      heading={phase.p === "done" || phase.p === "failed" ? undefined : heading}
      testId="s15-sheet"
    >
      <div key={phase.p} className="ac-fade" data-phase={phase.p}>
        {body}
      </div>
    </Sheet>
  );
}
