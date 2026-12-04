/**
 * The parts of S05: hero, metric grid, "Needs you", positions summary, vault sheet and error row.
 * Every part renders the same boxes for its skeleton as for its data, so nothing moves on arrival.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import type { Exact, Reading, UnixMs } from "@opensquadron/contracts";
import {
  AllocationBar,
  Button,
  CheckChip,
  CountdownChip,
  FlightStrip,
  Formation,
  Glyph,
  LiveValue,
  MoneyDisplay,
  SectionHead,
  SettlementChip,
  Sheet,
  SourceChip,
  compareExact,
  usd,
} from "@opensquadron/ui-web";
import { Link, navigate } from "../../app/index.ts";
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
    <Link to={to} className="s05-link" data-testid={testId}>
      {children}
      <Glyph name="right" />
    </Link>
  );
}

// ---- hero ----

/**
 * Shrinks a one-line figure until it fits its box: the NAV at 320 px, a long metric value. The box
 * keeps its height, so a fit never moves what sits below it.
 */
export function useFit(target: RefObject<HTMLElement | null>, selector: string, key: string) {
  useLayoutEffect(() => {
    const box = target.current;
    const el = box?.querySelector<HTMLElement>(selector);
    if (!box || !el) return;
    const fit = () => {
      el.style.removeProperty("font-size");
      const cs = getComputedStyle(box);
      const avail = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (avail <= 0) return;
      // Glyph advances do not scale exactly with the size, so step down until the line fits.
      for (let i = 0; i < 6 && el.scrollWidth > avail; i++) {
        const size = parseFloat(getComputedStyle(el).fontSize);
        el.style.fontSize = `${Math.floor((size * avail * 99) / el.scrollWidth) / 100}px`;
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
      ro.disconnect();
    };
  }, [target, selector, key]);
}

/** A changed figure takes the up or down colour with a wash that fades; nothing on first render. */
function Tint({ value, children }: { value: Exact; children: ReactNode }) {
  const prev = useRef(value);
  const [tint, setTint] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  useEffect(() => {
    const c = compareExact(value, prev.current);
    prev.current = value;
    if (c !== 0) setTint((t) => ({ dir: c > 0 ? "up" : "down", n: (t?.n ?? 0) + 1 }));
  }, [value]);
  return (
    <span key={tint?.n ?? 0} className={tint ? `s05-tint os-live os-live--${tint.dir}` : "s05-tint"}>
      {children}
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
    <section className={skeleton ? "s05-hero is-skel" : "s05-hero"} aria-label="Net asset value" aria-busy={skeleton || undefined}>
      <span className="s05-reg s05-reg--tl" aria-hidden="true" />
      <span className="s05-reg s05-reg--tr" aria-hidden="true" />
      <span className="s05-reg s05-reg--bl" aria-hidden="true" />
      <span className="s05-reg s05-reg--br" aria-hidden="true" />
      <div className="s05-hero__head">
        <span className="os-t-placard s05-sk">Net asset value</span>
        <button type="button" className="s05-select" onClick={onVault} disabled={skeleton} data-testid="s05-vault-select" aria-haspopup="dialog">
          <span className="s05-sk">{vaultLabel}</span>
          <Glyph name="right" className="s05-chev" />
        </button>
      </div>
      <div className="s05-nav" ref={nav}>
        <Tint value={model.navUsd}>
          <MoneyDisplay value={model.navUsd} rounding={ROUND} testId="s05-nav" />
        </Tint>
      </div>
      <div className="s05-day" data-testid="s05-day-change">
        {model.day ? (
          <span className="s05-day__line">
            <b className={`s05-day__pct s05-sk ${model.day.dir > 0 ? "os-money--up" : model.day.dir < 0 ? "os-money--down" : ""}`}>
              <Glyph name={model.day.dir >= 0 ? "up" : "down"} />
              {model.day.pct}
            </b>
            <span className="s05-day__usd s05-sk">{model.day.usd}</span>
          </span>
        ) : null}
        <span className="s05-day__line">
          {model.solPrice ? <span className="s05-day__usd s05-sk">{model.solPrice}</span> : null}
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

function MetricCell({ id, label, metric }: { id: string; label: string; metric: Metric }) {
  const cell = useRef<HTMLDivElement>(null);
  useFit(cell, ".s05-metric__value", metric.value);
  return (
    <div className="s05-metric" data-testid={`s05-metric-${id}`} ref={cell}>
      <span className="os-t-placard s05-sk">{label}</span>
      {metric.href ? (
        <Link to={metric.href} className="s05-metric__value s05-metric__value--act s05-sk">
          {metric.value}
        </Link>
      ) : (
        <b className="s05-metric__value s05-sk">{metric.exact !== undefined ? <LiveValue value={metric.exact}>{metric.value}</LiveValue> : metric.value}</b>
      )}
      <small className="s05-metric__cap s05-sk">{metric.caption}</small>
    </div>
  );
}

export function Metrics({ model, skeleton }: { model: MetricsModel; skeleton?: boolean }) {
  return (
    <div className={skeleton ? "s05-metrics is-skel" : "s05-metrics"} aria-busy={skeleton || undefined}>
      <MetricCell id="reserves" label="Liquid reserves" metric={model.reserves} />
      <MetricCell id="runway" label="Runway" metric={model.runway} />
      <MetricCell id="net-sol" label="Net SOL exposure" metric={model.netSol} />
      <MetricCell id="threshold" label="Threshold" metric={model.threshold} />
    </div>
  );
}

// ---- needs you ----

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
      checks={s.checks.map((c) => (
        <CheckChip key={c.text} tone={c.tone}>
          {c.text}
        </CheckChip>
      ))}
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
    <section className="s05-needs" data-testid="s05-needs" aria-busy={skeleton || undefined} aria-labelledby="s05-needs-title">
      <SectionHead title={watch ? "Waiting for votes" : "Needs you"} action={action} id="s05-needs-title" />
      {watch ? (
        <div className="s05-connect">
          <span>Connect a wallet to vote</span>
          <button type="button" className="s05-link s05-link--button" onClick={onConnect}>
            Connect
            <Glyph name="right" />
          </button>
        </div>
      ) : null}
      {error}
      {skeleton ? (
        <div className="os-strips is-skel" aria-hidden="true">
          <Strip s={STAND_IN} testId="s05-needs-skeleton-0" />
          <Strip s={STAND_IN} testId="s05-needs-skeleton-1" />
        </div>
      ) : strips.length === 0 && !error ? (
        <div className="s05-empty" data-testid="s05-empty">
          <b>Nothing needs you</b>
          <span>New proposals and health flags show here.</span>
          <TextLink to={proposalsHref} testId="s05-all-proposals">
            All proposals
          </TextLink>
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
    </section>
  );
}

// ---- positions (desktop) ----

export function Positions({ rows, href, skeleton, error }: { rows: PositionRow[] | null; href: string; skeleton?: boolean; error?: ReactNode }) {
  return (
    <section className="s05-positions" data-testid="s05-positions" aria-busy={skeleton || undefined}>
      <SectionHead title="Positions" action={<TextLink to={href}>Positions</TextLink>} />
      {error ??
        (skeleton || rows === null ? (
          <div className="s05-card s05-rows is-skel" aria-hidden="true">
            <div className="s05-pos">
              <span className="os-t-placard s05-sk">Jupiter Perps</span>
              <span className="s05-pos__size s05-sk">Short 0.00 SOL</span>
              <span className="s05-pos__usd s05-sk">$0.00</span>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <div className="s05-card s05-empty s05-empty--card">
            <b>No open positions</b>
            <span>Hedges you open from the planner show here.</span>
          </div>
        ) : (
          <div className="s05-card s05-rows">
            {rows.map((r) => (
              <div className="s05-pos" key={r.key}>
                <span className="os-t-placard">{r.venue}</span>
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

export function ErrorRow({ at, onRetry, testId = "s05-error" }: { at: string | null; onRetry: () => void; testId?: string }) {
  return (
    <div className="s05-error" role="alert" data-testid={testId}>
      <Glyph name="bang" className="s05-error__icon" />
      <div className="s05-error__text">
        <b>Could not read the squadron from either endpoint.</b>
        {at ? <span>{`Showing values from ${at}.`}</span> : null}
      </div>
      <Button small onClick={onRetry}>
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
