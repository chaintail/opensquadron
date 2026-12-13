/**
 * S23 parts: rule row, summary bar, version card, prices block, attribution row, edit fields and
 * the toast. Drawn from the kit (`@opensquadron/ui-web`) and the token roles. What the kit lacks is
 * drawn here and listed as a change request in README.md: the rule row, the attribution row, the
 * verdict glyph with its names, the out glyph, the number field and the switch.
 */
import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import type { Exact, Reading, UnixMs } from "@opensquadron/contracts";
import { Button, Glyph, Tag, KeyText, NBSP, age, usd } from "@opensquadron/ui-web";
import { Link, ReadErrorText } from "../../app/index.ts";
import { priceAge } from "../../data/market/prices.ts";
import { ATTRIBUTION, W } from "./words.ts";
import { shortHash, priceText, wholeUsd } from "./model.ts";
import type { RuleRow } from "./model.ts";

// ---------- small marks ----------

/** The out glyph: an arrow leaving a box. Not in the kit yet (`icon.out`); same stroke as the kit's glyphs. */
export function Out() {
  return (
    <svg className="os-glyph pl-out" viewBox="0 0 24 24" aria-hidden focusable="false">
      <path d="M14 4h6v6M20 4l-9 9M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Passed or stopped, with its accessible name; colour is never the only cue. */
export function StateMark({ state, word }: { state: "pass" | "breach"; word?: boolean }) {
  return state === "pass" ? (
    <span className="pl-mark pl-mark--pass" role="img" aria-label="Passed">
      <Glyph name="check" />
    </span>
  ) : (
    <span className="pl-mark pl-mark--stop" role={word ? undefined : "img"} aria-label={word ? undefined : "Stop"}>
      <Glyph name="x" />
      {word ? <span className="os-t-label">{W.breach}</span> : null}
    </span>
  );
}

// ---------- summary ----------

export function Summary({ breaches, checkedAt, loading, onJump }: { breaches: number; checkedAt: string | null; loading?: boolean; onJump?: () => void }) {
  const hold = breaches === 0;
  const text = loading ? W.loading : hold ? W.allHold : W.breaches(breaches);
  const cls = loading ? "pl-summary" : hold ? "pl-summary pl-summary--pass" : "pl-summary pl-summary--stop";
  const body = (
    <>
      <span className="pl-summary__mark">
        <Glyph name={hold ? "check" : "x"} />
      </span>
      <span className="pl-summary__text os-t-label">{text}</span>
      {checkedAt ? <span className="pl-summary__at os-t-caption">{W.checked(checkedAt)}</span> : <span className="pl-summary__at os-t-caption pl-sk">&nbsp;</span>}
    </>
  );
  // A tap on a breach summary scrolls to the first breach: a rule never changes place between visits.
  return !hold && onJump ? (
    <button type="button" className={`${cls} pl-summary--button`} onClick={onJump} data-testid="s23-summary" data-breaches={breaches}>
      {body}
    </button>
  ) : (
    <div className={cls} role={loading ? undefined : "status"} aria-hidden={loading || undefined} data-testid="s23-summary" data-breaches={loading ? undefined : breaches}>
      {body}
    </div>
  );
}

// ---------- rows ----------

export function RuleRowView({ row, href, changed }: { row: RuleRow; href?: string; changed?: boolean }) {
  const breach = row.state === "breach";
  return (
    <li className={["pl-rule", breach && "is-breach", changed && "is-changed"].filter(Boolean).join(" ")} data-testid={`s23-rule-${row.key}`} data-state={row.state} data-tag={row.tag}>
      <span className="pl-rule__name os-t-label">{row.name}</span>
      <span className="pl-rule__cur os-t-body">{row.current ?? ""}</span>
      <span className="pl-rule__lim os-t-caption">{row.limit ?? ""}</span>
      <span className="pl-rule__state">{row.state === "none" ? null : <StateMark state={row.state} word={breach} />}</span>
      <span className="pl-rule__tag">
        <Tag id={row.tag === "onChain" ? "onChain" : "policy"} />
        {href ? (
          <Link to={href} className="pl-rule__out" aria-label="Members">
            <Out />
          </Link>
        ) : null}
      </span>
    </li>
  );
}

export function Group({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  return (
    <section className="pl-group" data-testid={testId} aria-labelledby={`${testId}-h`}>
      <div className="os-sec">
        <h2 className="os-t-placard" id={`${testId}-h`}>
          {title}
        </h2>
        <span className="os-sec__ruler" aria-hidden />
      </div>
      {children}
    </section>
  );
}

// ---------- version card ----------

/** "9f2c41ab…7e10" in mono with copy; the copy puts the full hash on the clipboard. */
export function HashText({ hash, testId }: { hash: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    const c = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!c) return;
    c.writeText(hash).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <span className="os-key" data-testid={testId} data-hash={hash}>
      <span className="os-key__text os-t-mono" title={hash}>
        {shortHash(hash)}
      </span>
      <button type="button" className={copied ? "os-copy is-copied" : "os-copy"} onClick={copy} aria-label={copied ? "Copied" : W.copy}>
        <Glyph name={copied ? "check" : "copy"} />
      </button>
    </span>
  );
}

export interface VersionModel {
  version: number;
  hash: string;
  signer: { label: string | null; full: string };
  approval?: string;
  agent: { text: string; old: boolean } | null;
}

export function VersionCard({ model }: { model: VersionModel }) {
  return (
    <aside className="os-card pl-version" data-testid="s23-version-card" aria-labelledby="s23-version-h">
      <h2 className="os-t-heading" id="s23-version-h">
        {W.version(model.version)}
      </h2>
      <dl className="pl-version__list">
        <div>
          <dt className="os-t-placard">{W.hash}</dt>
          <dd>
            <HashText hash={model.hash} testId="s23-hash" />
          </dd>
        </div>
        <div>
          <dt className="os-t-placard">{W.signedBy}</dt>
          <dd className="pl-version__signer os-t-body">
            {model.signer.label ? <span>{model.signer.label}</span> : null}
            <KeyText value={model.signer.full} />
          </dd>
        </div>
      </dl>
      {model.approval ? <p className="pl-approval os-t-caption" data-testid="s23-active-count">{model.approval}</p> : null}
      {model.agent ? (
        <p className={model.agent.old ? "pl-version__agent is-old os-t-label" : "pl-version__agent os-t-label"} data-testid="s23-agent-version">
          <Glyph name={model.agent.old ? "bang" : "check"} />
          <span>{model.agent.text}</span>
        </p>
      ) : null}
    </aside>
  );
}

// ---------- prices used ----------

export interface PriceLine {
  symbol: string;
  mint: string;
  price: Reading<Exact> | null;
  /** The deepest pool's reserve, when a pool is known. */
  poolUsd: Exact | null;
  /** Mark value and liquidity value with the gap, for a long-tail token. */
  tail: { mark: Exact; liquidity: Exact; gap: string } | null;
}

/** Provider and age, "Coingecko 12 s": the provider spelled as the attribution file spells it. */
const PROVIDER: Record<Reading<unknown>["source"], string> = {
  chain: "Chain",
  coingecko: "Coingecko",
  cmc: "CMC",
  pyth: "Pyth",
  jupiter: "Jupiter",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

export function PriceChip({ reading, now }: { reading: Reading<Exact>; now: UnixMs }) {
  const { elapsedMs, old, invalid } = priceAge(reading, now);
  const label = invalid ? `time${NBSP}invalid` : `${age(elapsedMs)}${old ? `${NBSP}old` : ""}`;
  return (
    <span className={old ? "os-src os-src--old" : "os-src"}>
      {old ? <Glyph name="bang" /> : null}
      {`${PROVIDER[reading.source]}${NBSP}${label}`}
    </span>
  );
}

export function PriceRow({ line, now }: { line: PriceLine; now: UnixMs }) {
  return (
    <li className="pl-price" data-testid={`s23-price-${line.symbol}`}>
      <span className="pl-price__head">
        <span className="os-t-label" title={line.mint}>{line.symbol}</span>
        <span className="os-t-body os-num">{line.price ? priceText(line.price.value) : "Price unavailable"}</span>
        {line.price ? <PriceChip reading={line.price} now={now} /> : null}
      </span>
      {line.poolUsd !== null ? <span className="pl-price__pool os-t-caption os-num">{W.pool(wholeUsd(line.poolUsd))}</span> : null}
      {line.tail ? (
        <span className="pl-price__tail os-t-caption os-num" data-testid={`s23-tail-${line.symbol}`}>
          <span>
            <span className="os-muted">{W.markValue}</span> {usd(line.tail.mark, "halfEven")}
          </span>
          <span>
            <span className="os-muted">{W.liquidityValue}</span> {usd(line.tail.liquidity, "halfEven")}
          </span>
          <span className="pl-price__gap">{line.tail.gap}</span>
        </span>
      ) : null}
    </li>
  );
}

/** The attribution row, line form: directly under the block it credits; the link leaves the app. */
export function Attribution() {
  return (
    <p className="pl-attribution os-t-caption" data-testid="s23-attribution">
      <a href={ATTRIBUTION.url} target="_blank" rel="noopener noreferrer" className="pl-attribution__link">
        <span>{ATTRIBUTION.text}</span>
        <Out />
        <span className="os-sr">Opens in a new tab</span>
      </a>
    </p>
  );
}

// ---------- edit fields ----------

/** A number field with its unit after the input. */
export function NumberField({ id, label, value, unit, error, onChange, inputMode = "decimal", testId, errorId }: {
  id: string;
  label: string;
  value: string;
  unit: string;
  error?: string | undefined;
  onChange: (next: string) => void;
  inputMode?: "decimal" | "numeric";
  testId: string;
  errorId?: string;
}) {
  const note = useId();
  return (
    <span className="pl-field">
      <span className="pl-field__box">
        <input
          id={id}
          className="pl-input os-num"
          value={value}
          inputMode={inputMode}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? note : undefined}
          data-testid={testId}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="pl-field__unit os-t-caption">{unit}</span>
      </span>
      {error ? (
        <span id={note} role="alert" className="pl-field__error os-t-caption" data-testid={errorId ?? `${testId}-error`}>
          <Glyph name="x" />
          {error}
        </span>
      ) : null}
    </span>
  );
}

export function Switch({ on, label, onChange, testId }: { on: boolean; label: string; onChange: (on: boolean) => void; testId: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="pl-switch" data-testid={testId} onClick={() => onChange(!on)}>
      <span className="os-t-caption pl-switch__word">{on ? W.yes : W.no}</span>
    </button>
  );
}

// ---------- states ----------

export function SetupLink({ topic }: { topic: "rpc" | "server" }) {
  return (
    <Link className="os-btn os-btn--secondary" to={"/settings?help=" + topic} data-testid="s23-setup">
      {topic === "rpc" ? "Check providers" : "Server setup"}
    </Link>
  );
}

export function ErrorRow({ onRetry, testId = "s23-error", error, fallback = W.readError, setup }: {
  onRetry: () => void; fallback?: string; testId?: string; error?: unknown; setup?: "rpc" | "server" | undefined;
}) {
  return (
    <div className="pl-error" role="alert" data-testid={testId}>
      <Glyph name="bang" />
      <b className="os-t-label"><ReadErrorText error={error} fallback={fallback} /></b>
      <div className="pl-error__actions">
        {setup && <SetupLink topic={setup} />}
        <Button small onClick={onRetry} testId="s23-retry">
          {W.retry}
        </Button>
      </div>
    </div>
  );
}

/** The one line under a read-only head: why there is no "Edit policy". */
export function WhyNoEdit({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <p className="pl-why os-t-caption" data-testid="s23-why">
      <span>{text}</span>
      {action}
    </p>
  );
}

/** "Policy v4 signed": drawn at the foot, announced politely, gone after a few seconds. */
export function Toast({ text, onGone }: { text: string; onGone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onGone, 4000);
    return () => clearTimeout(t);
  }, [text, onGone]);
  return (
    <div className="pl-toast os-t-label" role="status" data-testid="s23-toast">
      <Glyph name="check" />
      <span>{text}</span>
    </div>
  );
}

export { shortHash };
