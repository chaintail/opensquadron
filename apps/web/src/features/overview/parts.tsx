/**
 * The parts of S05: hero, metric grid, "Needs you", positions summary, vault sheet and error row.
 * Every part renders the same boxes for its skeleton as for its data, so nothing moves on arrival.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import type { Exact, Reading, UnixMs } from "@opensquadron/contracts";
import {
  AllocationBar,
  Arrows,
  Button,
  CheckChip,
  CountdownChip,
  EmptyState,
  FlightStrip,
  Formation,
  Glyph,
  LiveValue,
  MoneyDisplay,
  NBSP,
  SectionHead,
  SettlementChip,
  Sheet,
  SourceChip,
  Tag,
  compareExact,
  usd,
} from "@opensquadron/ui-web";
import type { TagId } from "@opensquadron/ui-web";
import { Link, ReadErrorText, navigate } from "../../app/index.ts";
import { ROUND, freshMs } from "./model.ts";
import type { HeroModel, Metric, MetricsModel, NeedsModel, PositionRow, StripModel, VaultRow } from "./model.ts";

// ---- time ----

/** The current time, ticking on whole seconds of a shared clock so every chip changes together. */
export function useNow(stepMs: number): UnixMs {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      timer = setTimeout(tick, stepMs - (t % stepMs));
    };
    timer = setTimeout(tick, stepMs - (Date.now() % stepMs));
    return () => clearTimeout(timer);
  }, [stepMs]);
  return now;
}

/** "Pyth 4 s", turning to "Pyth 3 min old" in the review colour past the source's freshness limit. */
export function AgeChip({ reading, testId }: { reading: Reading<unknown>; testId?: string }) {
  const now = useNow(1000);
  return <SourceChip reading={reading} now={now} freshMs={freshMs(reading.source)} testId={testId} />;
}

// ---- links ----

/** Same-origin anchors inside open without a reload; modified clicks behave as plain links. */
export function RouterArea({ children, className }: { children: ReactNode; className?: string }) {
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey) return;
    const a = (e.target as HTMLElement).closest("a");
    if (!a || !e.currentTarget.contains(a) || (a.target && a.target !== "_self")) return;
    const url = new URL(a.href, window.location.href);
    if (url.origin !== window.location.origin) return;
    e.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  };
  return (
    <div className={className} onClick={onClick}>
      {children}
    </div>
  );
}

export function TextLink({ to, children, testId }: { to: string; children: ReactNode; testId?: string }) {
  return (
    <Link to={to} className="os-link s05-link" data-testid={testId}>
      {children}
      <Glyph name="right" />
    </Link>
  );
}

// ---- hero ----

/**
 * Shrinks a one-line figure until it fits its box: the NAV at 320 px, a long metric value. The box
 * keeps its height, so a fit never moves what sits below it. Re-queries the target on every pass so
 * a remounted child (such as `Tint`) is always refitted.
 */
export function useFit(target: RefObject<HTMLElement | null>, selector: string, key: string) {
  useLayoutEffect(() => {
    const box = target.current;
    if (!box) return;
    const fit = () => {
      const el = box.querySelector<HTMLElement>(selector);
      if (!el) return;
      el.style.removeProperty("font-size");
      const cs = getComputedStyle(box);
      const avail = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (avail <= 0) return;
      const fits = () => {
        if (el.scrollWidth > avail) return false;
        const br = box.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        const zoom = box.clientWidth > 0 ? br.width / box.clientWidth : 1;
        return er.width <= avail * zoom + 0.25;
      };
      // Glyph advances do not scale linearly with size, so step down until the line fits.
      for (let i = 0; i < 8 && !fits(); i++) {
        const size = parseFloat(getComputedStyle(el).fontSize);
        const br = box.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        const zoom = box.clientWidth > 0 ? br.width / box.clientWidth : 1;
        const measured = Math.max(el.scrollWidth, zoom > 0 ? er.width / zoom : 0);
        const scaled = Math.floor((size * avail * 98) / measured) / 100;
        const next = scaled < size ? scaled : size - 0.5;
        if (next < 10) {
          el.style.fontSize = "10px";
          break;
        }
        el.style.fontSize = `${next}px`;
      }
    };
    fit();
    let width = box.clientWidth;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    // A web font that lands after the first fit changes every width.
    void document.fonts?.ready.then(later);
    document.fonts?.addEventListener("loadingdone", later);
    // Refit whenever a descendant remounts (e.g. a live-value tint restarting its animation).
    const mo = new MutationObserver(fit);
    mo.observe(box, { childList: true, subtree: true });
    // Only a change of width can change the fit; a height change is the fit's own doing.
    const ro = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      later();
    });
    ro.observe(box);
    return () => {
      cancelAnimationFrame(frame);
      document.fonts?.removeEventListener("loadingdone", later);
      mo.disconnect();
      ro.disconnect();
    };
  }, [target, selector, key]);
}

/** A changed figure takes the up or down colour with a wash that fades; nothing on first render. */
function Tint({ value, skeleton, children }: { value: Exact; skeleton?: boolean; children: ReactNode }) {
  const prev = useRef<Exact | null>(skeleton ? null : value);
  const [tint, setTint] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  useEffect(() => {
    if (skeleton) {
      prev.current = null;
      return;
    }
    const last = prev.current;
    prev.current = value;
    if (last === null) return;
    const c = compareExact(value, last);
    if (c !== 0) setTint((t) => ({ dir: c > 0 ? "up" : "down", n: (t?.n ?? 0) + 1 }));
  }, [value, skeleton]);
  return (
    <span key={tint?.n ?? 0} className={tint ? `s05-tint os-live os-live--${tint.dir}` : "s05-tint"}>
      {children}
    </span>
  );
}

/** Splits "SOL $138.20" into secondary symbol and ink price, matching Onyx's hero line. */
function SolPrice({ text }: { text: string }) {
  const i = text.indexOf(" ");
  if (i === -1) return <span className="s05-day__sol s05-sk">{text}</span>;
  return (
    <span className="s05-day__sol s05-sk">
      {text.slice(0, i + 1)}
      <b>{text.slice(i + 1)}</b>
    </span>
  );
}

export function Hero({
  model,
  vaultLabel,
  onVault,
  skeleton,
  children,
}: {
  model: HeroModel;
  vaultLabel: string;
  onVault?: () => void;
  skeleton?: boolean;
  children?: ReactNode;
}) {
  const nav = useRef<HTMLDivElement>(null);
  useFit(nav, ".os-display", model.navUsd);
  return (
    <section className={skeleton ? "s05-hero is-skel" : "s05-hero"} aria-label="Net asset value" aria-busy={skeleton || undefined} aria-hidden={skeleton || undefined} inert={skeleton || undefined}>
      <div className="s05-hero__head">
        <span className="os-t-placard s05-sk">Net asset value</span>
        <button type="button" className="os-link s05-select" onClick={onVault} disabled={skeleton} data-testid="s05-vault-select" aria-haspopup="dialog">
          <span className="s05-sk">{vaultLabel}</span>
          <Glyph name="caret" />
        </button>
      </div>
      <div className="s05-nav" ref={nav}>
        <Tint value={model.navUsd} skeleton={skeleton}>
          <MoneyDisplay value={model.navUsd} rounding={ROUND} testId="s05-nav" />
        </Tint>
      </div>
      <div className="s05-day" data-testid="s05-day-change">
        {model.day ? (
          <span className="s05-day__line">
            <span className={`os-chg s05-sk ${model.day.dir > 0 ? "os-chg--up" : model.day.dir < 0 ? "os-chg--down" : ""}`}>
              <Glyph name={model.day.dir >= 0 ? "up" : "down"} />
              <span>{model.day.pct}</span>
            </span>
            <span className="s05-day__usd s05-sk">{model.day.usd}</span>
          </span>
        ) : null}
        <span className="s05-day__line">
          {model.solPrice ? <SolPrice text={model.solPrice} /> : null}
          {model.priceReading ? <AgeChip reading={model.priceReading} testId="s05-source" /> : skeleton ? <span className="os-src">Pyth 0 s</span> : null}
        </span>
      </div>
      <div className="s05-alloc">
        <AllocationBar
          testId="s05-alloc"
          label={model.allocationLabel}
          segments={model.allocation.map((a) => ({ key: a.key, label: a.label, value: a.valueUsd, share: a.share, pattern: a.pattern }))}
        />
      </div>
      {children}
    </section>
  );
}

// ---- metrics ----

function MetricValue({ metric, skeleton }: { metric: Metric; skeleton?: boolean }) {
  const i = metric.value.indexOf(NBSP);
  const num = i === -1 ? metric.value : metric.value.slice(0, i);
  const unit = i === -1 ? null : metric.value.slice(i + 1);
  const main = !skeleton && metric.exact !== undefined ? <LiveValue value={metric.exact}>{num}</LiveValue> : num;
  return (
    <>
      {main}
      {unit ? <small className="s05-metric__unit">{`${NBSP}${unit}`}</small> : null}
    </>
  );
}

function MetricCell({ id, label, metric, skeleton }: { id: string; label: string; metric: Metric; skeleton?: boolean }) {
  const cell = useRef<HTMLDivElement>(null);
  useFit(cell, ".s05-metric__value", metric.value);
  return (
    <div className="s05-metric" data-testid={`s05-metric-${id}`} ref={cell}>
      <span className="s05-metric__label s05-sk">{label}</span>
      {metric.href ? (
        <Link to={metric.href} className="s05-metric__value s05-metric__value--act s05-sk">
          <span>{metric.value}</span>
        </Link>
      ) : (
        <b className="s05-metric__value s05-sk">
          <MetricValue metric={metric} skeleton={skeleton} />
        </b>
      )}
      <small className="s05-metric__cap s05-sk">{metric.caption}</small>
    </div>
  );
}

export function Metrics({ model, skeleton }: { model: MetricsModel; skeleton?: boolean }) {
  return (
    <div className={skeleton ? "s05-metrics is-skel" : "s05-metrics"} aria-busy={skeleton || undefined} aria-hidden={skeleton || undefined} inert={skeleton || undefined}>
      <MetricCell id="reserves" label="Liquid reserves" metric={model.reserves} skeleton={skeleton} />
      <MetricCell id="runway" label="Runway" metric={model.runway} skeleton={skeleton} />
      <MetricCell id="net-sol" label="Net SOL exposure" metric={model.netSol} skeleton={skeleton} />
      <MetricCell id="threshold" label="Threshold" metric={model.threshold} skeleton={skeleton} />
    </div>
  );
}

// ---- needs you ----

const CHECK_TAG_ID: Partial<Record<string, TagId>> = {
  "Simulated as vault": "simulatedAsVault",
  "Not simulated": "notSimulated",
  Contradicted: "contradicted",
  "Request simulated": "requestSimulated",
  "Fill by keeper": "fillByKeeper",
  Stale: "stale",
};

function Strip({ s, testId }: { s: StripModel; testId: string }) {
  const end =
    s.end?.type === "formation" ? (
      <Formation {...s.end.formation} />
    ) : s.end?.type === "countdown" ? (
      <CountdownChip executableAt={s.end.executableAt} />
    ) : s.end?.type === "text" ? (
      <CheckChip tone="pass">{s.end.text}</CheckChip>
    ) : undefined;
  return (
    <FlightStrip
      state={s.state}
      index={s.index}
      kind={s.kind}
      vault={s.vault}
      agent={s.agent}
      age={s.age}
      title={s.title}
      amount={s.amount}
      checks={s.checks.map((c) => {
        const tagId = CHECK_TAG_ID[c.text];
        return tagId ? (
          <Tag key={c.text} id={tagId} />
        ) : (
          <CheckChip key={c.text} tone={c.tone}>
            {c.text}
          </CheckChip>
        );
      })}
      end={end}
      href={s.href}
      testId={testId}
    />
  );
}

/** Stand-in strips for the skeleton: the real strip with its words hidden. */
const STAND_IN: StripModel = {
  key: "stand-in",
  state: "waiting",
  index: "#0",
  kind: "Hedge",
  vault: "Vault 0",
  age: "0 min",
  title: "Open a short SOL-PERP position on Jupiter",
  amount: "0.00 SOL",
  checks: [{ tone: "none", text: "Simulated as vault" }],
  end: { type: "formation", formation: { voters: 2, threshold: 2, approved: 0, rejected: 0 } },
  href: "#",
  label: "",
};

export function NeedsYou({
  model,
  proposalsHref,
  skeleton,
  onConnect,
  error,
}: {
  model: NeedsModel | null;
  proposalsHref: string;
  skeleton?: boolean;
  onConnect: () => void;
  error?: ReactNode;
}) {
  const watch = model?.mode === "watch";
  const count = model?.proposalCount ?? 0;
  const strips = model?.strips ?? [];
  const action = count > 0 && !skeleton ? <TextLink to={proposalsHref}>{`${count} in proposals`}</TextLink> : undefined;
  return (
    <aside className="s05-needs" data-testid="s05-needs" aria-busy={skeleton || undefined} aria-labelledby="s05-needs-title">
      <SectionHead
        variant="list"
        title={watch ? "Waiting for votes" : "Needs you"}
        count={!skeleton && strips.length > 0 ? strips.length : undefined}
        countTone={!watch ? "you" : undefined}
        action={action}
        id="s05-needs-title"
      />
      {watch ? (
        <div className="s05-connect">
          <span>Connect a wallet to vote</span>
          <button type="button" className="os-link s05-link" onClick={onConnect}>
            Connect
            <Glyph name="right" />
          </button>
        </div>
      ) : null}
      {error}
      {skeleton ? (
        <div className="os-strips os-skeleton is-skel" aria-hidden="true">
          <Strip s={STAND_IN} testId="s05-needs-skeleton-0" />
          <Strip s={STAND_IN} testId="s05-needs-skeleton-1" />
        </div>
      ) : model && strips.length === 0 && !error ? (
        <div className="os-card" data-testid="s05-empty">
          <EmptyState
            title="Nothing needs you"
            action={
              <TextLink to={proposalsHref} testId="s05-all-proposals">
                All proposals
              </TextLink>
            }
          >
            New proposals and health flags show here.
          </EmptyState>
        </div>
      ) : (
        <RouterArea className="os-strips s05-strips">
          {strips.slice(0, 4).map((s, i) => (
            <Strip key={s.key} s={s} testId={`s05-needs-row-${i}`} />
          ))}
        </RouterArea>
      )}
      {!skeleton && strips.length > 0 ? (
        <div className="s05-more">
          <TextLink to={proposalsHref} testId="s05-all-proposals">
            All proposals
          </TextLink>
        </div>
      ) : null}
    </aside>
  );
}

// ---- positions (desktop) ----

export function Positions({
  rows,
  voters = 2,
  href,
  skeleton,
  error,
}: {
  rows: PositionRow[] | null;
  voters?: number;
  href: string;
  skeleton?: boolean;
  error?: ReactNode;
}) {
  return (
    <section className="s05-positions" data-testid="s05-positions" aria-busy={skeleton || undefined}>
      <SectionHead variant="list" title="Positions" action={<TextLink to={href}>Positions</TextLink>} />
      {error ??
        (skeleton || rows === null ? (
          <div className="os-card s05-rows is-skel" aria-hidden="true">
            <div className="s05-pos">
              <span className="s05-pos__venue s05-sk">Jupiter Perps</span>
              <span className="s05-pos__size s05-sk">Short 0.00 SOL</span>
              <span className="s05-pos__usd s05-sk">$0.00</span>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <div className="os-card">
            <EmptyState art={<Arrows n={voters} size={56} />} title="No open positions">
              Hedges you open from the planner show here.
            </EmptyState>
          </div>
        ) : (
          <div className="os-card s05-rows">
            {rows.map((r) => (
              <div className="s05-pos" key={r.key}>
                <span className="s05-pos__venue">{r.venue}</span>
                <span className="s05-pos__size">{r.size}</span>
                <span className="s05-pos__usd">{r.notional}</span>
                <span className="s05-pos__chip">{r.settlement ? <SettlementChip settlement={r.settlement} /> : null}</span>
              </div>
            ))}
          </div>
        ))}
    </section>
  );
}

// ---- error ----

export function ErrorRow({ at, onRetry, testId = "s05-error", error, retrying = false }: { at: string | null; onRetry: () => void; testId?: string; error?: unknown; retrying?: boolean }) {
  return (
    <div className="s05-error os-banner os-banner--stop" role="alert" data-testid={testId}>
      <Glyph name="bang" />
      <div className="s05-error__text">
        <p className="os-banner__title"><ReadErrorText error={error} retrying={retrying} fallback="Could not read the squadron from either endpoint." /></p>
        {at ? <p className="os-banner__text">{`Showing values from ${at}.`}</p> : null}
      </div>
      <Button small tone="line" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

// ---- vault sheet ----

export function VaultSheet({ open, onClose, vaults, total, selected, onSelect }: { open: boolean; onClose: () => void; vaults: VaultRow[]; total: Exact; selected: number | null; onSelect: (v: number | null) => void }) {
  const rows: { key: string; index: number | null; label: string; name?: string; valueUsd: Exact }[] = [
    { key: "all", index: null, label: "All vaults", valueUsd: total },
    ...vaults.map((v) => ({ key: String(v.index), index: v.index, label: v.label, name: v.name, valueUsd: v.valueUsd })),
  ];
  return (
    <Sheet open={open} onClose={onClose} label="Choose vault" title="Choose vault" testId="s05-vault-sheet">
      <div className="s05-vaults" role="listbox" aria-label="Choose vault">
        {rows.map((r) => (
          <button
            key={r.key}
            type="button"
            role="option"
            aria-selected={selected === r.index}
            className="s05-vault"
            onClick={() => {
              onSelect(r.index);
              onClose();
            }}
          >
            <span className="s05-vault__check">{selected === r.index ? <Glyph name="check" /> : null}</span>
            <span className="s05-vault__name">
              <b>{r.label}</b>
              {r.name ? <small>{r.name}</small> : null}
            </span>
            <span className="s05-vault__usd">{usd(r.valueUsd, ROUND)}</span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}
