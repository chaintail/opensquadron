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

/** Hold to sign: fill from the leading edge over `motion.holdToConfirmMs`; release returns it; Space or Enter held works the same. */
export function HoldSign({ object, onConfirm, disabled }: { object: string; onConfirm: () => void; disabled?: boolean }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const holding = useRef(false);
  const progress = useRef(0);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;

  const fill = () => btn.current?.querySelector<HTMLElement>(".os-hold__fill") ?? null;

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    const f = fill();
    if (f) {
      f.style.transition = "transform var(--motion-fast) var(--motion-ease-out)";
      f.style.transform = "scaleX(0)";
    }
    progress.current = 0;
    setPhase("idle");
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current) return;
    const raw = getComputedStyle(b).getPropertyValue("--motion-hold-to-confirm").trim();
    const duration = /^([0-9.]+)ms$/.test(raw) ? Number(raw.slice(0, -2)) : 1100;
    const f = fill();
    if (f) f.style.transition = "none";
    holding.current = true;
    setPhase("holding");
    const t0 = performance.now();
    const step = (now: number) => {
      if (!holding.current) return;
      const k = holdProgress(now - t0, duration);
      progress.current = k;
      if (f) f.style.transform = `scaleX(${k})`;
      if (k >= 1) {
        holding.current = false;
        setPhase("done");
        if ("vibrate" in navigator) {
          try {
            navigator.vibrate(18);
          } catch {
            // No haptics on this device.
          }
        }
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    if (f) f.style.transform = "scaleX(0.002)";
    raf.current = requestAnimationFrame(step);
  }, []);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  const text = phase === "holding" ? "Keep holding" : phase === "done" ? "Opening wallet" : "Hold to sign";
  return (
    <button
      ref={btn}
      type="button"
      className={phase === "done" ? "os-btn os-btn--wide os-hold is-done" : "os-btn os-btn--wide os-hold"}
      disabled={disabled}
      aria-label={`Hold to sign ${object}`}
      data-testid="s23-hold"
      data-phase={phase}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (btn.current?.hasPointerCapture(e.pointerId)) btn.current.releasePointerCapture(e.pointerId);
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
      <span className="os-hold__label">
        <Glyph name={phase === "done" ? "check" : "dart"} />
        <span>{text}</span>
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
