/**
 * Sign policy: the S11 sheet with the message-sign purpose. The wallet signs the policy text
 * (`policySigningMessage`: squadron, version, hash); nothing is sent until the hold completes, and
 * what comes back is checked on this device (`checkPolicy`) before it is stored.
 *
 * The kit's hold button has verbs approve, reject, execute and cancel only; `HoldSign` below is the
 * same button with the verb "sign" (change request to D-03: add the verb, then delete `HoldSign`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { checkPolicy, preparePolicy } from "@opensquadron/policy";
import { Button, Glyph, Sheet, holdProgress, shortKey } from "@opensquadron/ui-web";
import { policyClient } from "./client.ts";
import { signedPolicy } from "./model.ts";
import { HashText } from "./parts.tsx";
import { W } from "./words.ts";

type Phase = "idle" | "holding" | "done";

/** Parse a CSS millisecond value ("1150ms") with a numeric fallback. */
function parseMs(raw: string, fallback: number): number {
  const m = /^([0-9.]+)ms$/.exec(raw.trim());
  return m?.[1] ? Number(m[1]) : fallback;
}

function buzz(pattern: number | number[]): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  try {
    navigator.vibrate(pattern);
  } catch {
    // No haptics on this device.
  }
}

/** Hold to sign: Onyx's ticked fill over `motion.holdToConfirmMs`; release drains over `motion.holdReleaseMs`; Space or Enter held works the same. */
export function HoldSign({ object, onConfirm, disabled }: { object: string; onConfirm: () => void; disabled?: boolean }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const holding = useRef(false);
  const progress = useRef(0);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;

  const draw = (k: number) => {
    btn.current?.style.setProperty("--os-p", String(k));
  };

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    const b = btn.current;
    const from = progress.current;
    const full = b ? parseMs(getComputedStyle(b).getPropertyValue("--motion-hold-release"), 359) : 359;
    const span = Math.max(1, from * full);
    const t0 = performance.now();
    const drain = (now: number) => {
      const k = Math.max(0, from * (1 - (now - t0) / span));
      progress.current = k;
      draw(k);
      if (k > 0 && !holding.current) raf.current = requestAnimationFrame(drain);
    };
    raf.current = requestAnimationFrame(drain);
    setPhase("idle");
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current || phase === "done") return;
    cancelAnimationFrame(raf.current);
    const duration = parseMs(getComputedStyle(b).getPropertyValue("--motion-hold-to-confirm"), 1150);
    holding.current = true;
    setPhase("holding");
    buzz(8);
    const t0 = performance.now() - progress.current * duration;
    const step = (now: number) => {
      if (!holding.current) return;
      const k = holdProgress(now - t0, duration);
      progress.current = k;
      draw(k);
      if (k >= 1) {
        holding.current = false;
        setPhase("done");
        buzz([10, 40, 24]);
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    draw(Math.max(progress.current, 0.002));
    raf.current = requestAnimationFrame(step);
  }, [phase]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  const text = phase === "holding" ? "Keep holding" : phase === "done" ? "Opening wallet" : "Hold to sign";
  const glyph = phase === "done" ? "check" : "finger";
  return (
    <button
      ref={btn}
      type="button"
      className={phase === "done" ? "os-btn os-btn--wide os-hold is-done" : "os-btn os-btn--wide os-hold"}
      disabled={disabled}
      aria-label={`Hold to sign ${object}`}
      aria-roledescription="hold to confirm"
      data-testid="s23-hold"
      data-phase={phase}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (btn.current?.hasPointerCapture?.(e.pointerId)) btn.current.releasePointerCapture(e.pointerId);
        btn.current?.focus({ preventScroll: true });
        start();
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onPointerLeave={cancel}
      onBlur={cancel}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === " " || e.key === "Enter") cancel();
      }}
      onClick={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span className="os-hold__fill" />
      <span className="os-hold__ticks" aria-hidden="true" />
      <span className="os-hold__label">
        <Glyph name={glyph} />
        <span>{text}</span>
      </span>
      <span className="os-hold__label os-hold__label--on" aria-hidden="true">
        <Glyph name={glyph} />
        <span data-label={text} />
      </span>
    </button>
  );
}

export interface SignSheetProps {
  open: boolean;
  onClose: () => void;
  multisig: Address;
  body: PolicyBody;
  snapshot: SquadronSnapshot;
  previous: Pick<Policy, "version"> | null;
  /** The signing wallet's key. */
  signer: Address;
  walletName: string;
  onSigned: (policy: Policy) => void;
}

type Work = { kind: "ready" } | { kind: "signing" } | { kind: "failed"; reason: string };

export function SignSheet({ open, onClose, multisig, body, snapshot, previous, signer, walletName, onSigned }: SignSheetProps) {
  const { signMessage } = useWallet();
  const [prepared, setPrepared] = useState<{ hash: string; message: string } | null>(null);
  const [work, setWork] = useState<Work>({ kind: "ready" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setPrepared(null);
    setWork({ kind: "ready" });
    void preparePolicy(multisig, body).then((p) => alive && setPrepared(p));
    return () => {
      alive = false;
    };
  }, [open, multisig, body]);

  const sign = async () => {
    if (!prepared) return;
    if (!signMessage) {
      setWork({ kind: "failed", reason: W.noMessageSigning });
      return;
    }
    setWork({ kind: "signing" });
    try {
      const signature = await signMessage(new TextEncoder().encode(prepared.message));
      const policy = signedPolicy(body, prepared.hash, signer, signature);
      // The same check the server runs: hash, a human member's key, the signature, a rising version.
      const checked = await checkPolicy(policy, { multisig, snapshot, ...(previous ? { previous } : {}) });
      if (!checked.ok) throw new Error(checked.detail);
      const stored = await policyClient.write(multisig, policy);
      onSigned(stored);
    } catch {
      setWork({ kind: "failed", reason: W.notSent });
    }
  };

  const busy = work.kind === "signing";
  return (
    <Sheet open={open} onClose={onClose} dismissible={!busy} label={`Sign policy v${body.version}`} title={W.sign} meta={W.versionShort(body.version)} testId="s23-sign-sheet">
      <div className="pl-sign">
        <dl className="pl-sign__list">
          <div>
            <dt className="os-t-placard">{W.hash}</dt>
            <dd>{prepared ? <HashText hash={prepared.hash} testId="s23-sign-hash" /> : <span className="pl-sk os-t-mono">{"0".repeat(14)}</span>}</dd>
          </div>
        </dl>
        {work.kind === "failed" ? (
          <p className="pl-sign__failed os-t-label" role="alert" data-testid="s23-sign-failed">
            <Glyph name="x" />
            <span>{work.reason}</span>
            <Button small onClick={() => { setAttempt((n) => n + 1); setWork({ kind: "ready" }); }} testId="s23-sign-retry">
              {W.retry}
            </Button>
          </p>
        ) : null}
        <HoldSign key={attempt} object={`policy v${body.version}`} disabled={!prepared || busy || work.kind === "failed"} onConfirm={() => void sign()} />
        <p className="pl-sign__key os-t-mono">{W.signsWith(walletName, shortKey(signer))}</p>
      </div>
    </Sheet>
  );
}
