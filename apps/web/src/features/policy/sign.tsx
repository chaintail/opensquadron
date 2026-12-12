/**
 * Sign policy: the S11 sheet with the message-sign purpose. The wallet signs the policy text
 * (`policySigningMessage`: squadron, version, hash); nothing is sent until the hold completes, and
 * what comes back is checked on this device (`checkPolicy`) before it is stored.
 *
 * The kit's hold button has verbs approve, reject, execute and cancel only; `HoldSign` below is the
 * same button with the verb "sign" (change request to D-03: add the verb, then delete `HoldSign`).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { preparePolicy } from "@opensquadron/policy";
import { Button, Glyph, Sheet, holdProgress } from "@opensquadron/ui-web";
import { SigningNetworkError, sameConnection } from "../../app/cluster.ts";
import { useSettings, loadSettings } from "../../app/SettingsProvider.tsx";
import { walletCurrent, onWalletChange } from "../connect/walletCurrent.ts";
import { useMemberSession } from "../connect/MemberSessionProvider.tsx";
import { PolicyProblem } from "./client.ts";
import type { PolicyHost } from "./client.ts";
import { submitPolicy } from "./authorize.ts";
import type { PolicyIntent, PolicyResult, Grant } from "./authorize.ts";
import { RuleComparison } from "./Agreement.tsx";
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
    progress.current = 0;
    const t0 = performance.now();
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

  useEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      cancelAnimationFrame(raf.current);
    };
  }, [cancel]);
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
        if (!e.isPrimary || e.button !== 0) return;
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

interface SignSheetProps {
  intent: PolicyIntent;
  grant: Grant;
  host: PolicyHost;
  walletName: string;
  onClose(): void;
  onRefresh(): void;
  onSigned(result: PolicyResult): void;
}

type Work = { kind: "ready" | "signing" } | { kind: "failed"; reason: string; refresh: boolean };

export function SignSheet({ intent, grant, host, walletName, onClose, onRefresh, onSigned }: SignSheetProps) {
  const { body, state, snapshot } = intent;
  const wallet = useWallet();
  const { settings } = useSettings();
  const session = useMemberSession();
  const adapter = wallet.wallet?.adapter;
  const { multisig, threshold } = snapshot;
  const [prepared, setPrepared] = useState<{ hash: string; message: string } | null>(null);
  const [work, setWork] = useState<Work>({ kind: "ready" });
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const latest = useRef({ wallet, settings, session });
  useLayoutEffect(() => { latest.current = { wallet, settings, session }; });
  useLayoutEffect(() => onWalletChange(adapter, grant.wallet, () => {
    pending.current?.abort();
    latest.current.session.signOut();
  }), [adapter, grant]);
  useLayoutEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [intent, grant, adapter, host]);
  useEffect(() => {
    let alive = true;
    void preparePolicy(multisig, body).then(p => {
      if (!alive) return;
      if (intent.kind === "cosign" && p.hash !== state.pending?.policy.hash) {
        setWork({ kind: "failed", reason: "This policy changed. Refresh to check the latest version.", refresh: true });
      } else setPrepared(p);
    }, () => {
      if (alive) setWork({ kind: "failed", reason: "Couldn’t prepare the policy. Review the current version.", refresh: true });
    });
    return () => { alive = false; };
  }, [intent, multisig, body, state]);

  const sign = async () => {
    if (!prepared || pending.current || work.kind !== "ready") return;
    const controller = new AbortController();
    pending.current = controller;
    const current = () => {
      const { wallet: w, session: s, settings: config } = latest.current;
      return pending.current === controller && !controller.signal.aborted && walletCurrent(adapter, grant.wallet) && w.connected &&
        !w.connecting && !w.disconnecting && w.wallet?.adapter === adapter && w.publicKey?.toBase58() === grant.wallet &&
        !!w.signMessage && s.state === "active" && s.wallet === grant.wallet &&
        s.fetcher === grant.fetcher && sameConnection(settings, config) && sameConnection(settings, loadSettings());
    };
    setWork({ kind: "signing" });
    try {
      const result = await submitPolicy({
        intent, grant, settings, host, expectedHash: prepared.hash, signal: controller.signal, current,
        sign: bytes => latest.current.wallet.signMessage!(bytes),
      });
      if (current()) onSigned(result);
    } catch (error) {
      if (pending.current !== controller) return;
      const reason = error instanceof SigningNetworkError || error instanceof PolicyProblem
        ? error.message : "Couldn’t confirm membership and policy status. Refresh before signing.";
      setWork({ kind: "failed", reason, refresh: !(error instanceof PolicyProblem && error.retry) });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };

  const busy = work.kind === "signing";
  return (
    <Sheet open onClose={onClose} dismissible={!busy} label={"Sign policy v" + body.version} title={intent.kind === "cosign" ? "Co-sign policy" : W.sign} meta={W.versionShort(body.version)} testId="s23-sign-sheet">
      <div className="pl-sign">
        <p className="os-t-body">Approve v{body.version} on {settings.network === "devnet" ? "Devnet" : "Mainnet"}.{" "}
          {threshold > 1 ? "It takes " + threshold + " voting signatures to activate." : "Your signature can activate it."} No funds move.</p>
        <RuleComparison body={body} previous={state.active} />
        <dl className="pl-sign__list">
          <div><dt className="os-t-placard">Squadron</dt><dd className="os-t-mono">{multisig}</dd></div>
          <div><dt className="os-t-placard">Signing wallet · {walletName}</dt><dd className="os-t-mono">{grant.wallet}</dd></div>
          <div>
            <dt className="os-t-placard">{W.hash}</dt>
            <dd>{prepared ? <HashText hash={prepared.hash} testId="s23-sign-hash" /> : <span className="pl-sk os-t-mono">{"0".repeat(14)}</span>}</dd>
          </div>
        </dl>
        {prepared ? <details className="pl-proof"><summary className="os-t-label">Exact wallet message</summary>
          <pre className="os-t-mono" data-testid="s23-message">{prepared.message}</pre></details> : null}
        {work.kind === "failed" ? (
          <div className="pl-sign__failed os-t-label" role="alert" data-testid="s23-sign-failed">
            <Glyph name="x" />
            <span>{work.reason}</span>
            <Button small onClick={work.refresh ? onRefresh : () => { setAttempt(n => n + 1); setWork({ kind: "ready" }); }} testId="s23-sign-retry">
              {work.refresh ? "Refresh policy" : W.retry}
            </Button>
          </div>
        ) : <HoldSign key={attempt} object={"policy v" + body.version} disabled={!prepared || busy} onConfirm={() => void sign()} />}
        {busy ? <p className="os-t-caption pl-sign__key" role="status">Checking the network, voters and current version…</p> : null}
      </div>
    </Sheet>
  );
}
