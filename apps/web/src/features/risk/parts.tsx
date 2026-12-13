/**
 * The parts of S21: metric row, exposure rows with their bars, concentration, margin, stress and the
 * monthly spend editor. Every part renders the same boxes for its skeleton as for its data, so
 * nothing moves when the read arrives.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode, RefObject } from "react";
import type { Exact, UnixMs } from "@opensquadron/contracts";
import {
  Button,
  DESKTOP,
  Gauge,
  Glyph,
  IconButton,
  LiveValue,
  MeterRows,
  SectionHead,
  Table,
  ToneTag,
  age,
  percent,
} from "@opensquadron/ui-web";
import type { Column, GaugeTick } from "@opensquadron/ui-web";
import { Link, ReadErrorText } from "../../app/index.ts";
import { ROUND, assetName, parseSpend } from "./model.ts";
import type { ConcentrationRow, ExposureRow, Metric, MetricsModel, StressLine } from "./model.ts";
import { W } from "./words.ts";

// ---- time ----

/** The current time, ticking on whole steps of a shared clock. */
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

/** True from the desktop breakpoint (layout.desktopMin) up; the stress table gains its SOL move column. */
export function useDesktop(): boolean {
  const query = DESKTOP;
  const [on, setOn] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const sync = () => setOn(m.matches);
    sync();
    m.addEventListener("change", sync);
    return () => m.removeEventListener("change", sync);
  }, []);
  return on;
}

/** Shrinks a one-line figure until it fits its box (a long NAV at 320 px). The line box keeps its height. */
function useFit(target: RefObject<HTMLElement | null>, selector: string, key: string) {
  useLayoutEffect(() => {
    const box = target.current;
    const el = box?.querySelector<HTMLElement>(selector);
    if (!box || !el) return;
    const fit = () => {
      el.style.removeProperty("font-size");
      const cs = getComputedStyle(box);
      const avail = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (avail <= 0) return;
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
    void document.fonts?.ready.then(later);
    document.fonts?.addEventListener("loadingdone", later);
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

/** A part drawn as its skeleton holds stand-in figures: inert and hidden from assistive technology, so nothing reads or copies them as data. */
function skel(on: boolean | undefined, className: string) {
  return on ? { className: `${className} is-skel`, "aria-busy": true, "aria-hidden": true, inert: true } : { className };
}

// ---- metric row ----

function Value({ metric }: { metric: Metric }) {
  return metric.exact !== undefined ? <LiveValue value={metric.exact}>{metric.value}</LiveValue> : <>{metric.value}</>;
}

function MetricCell({ id, label, metric, children }: { id: string; label: string; metric: Metric; children?: ReactNode }) {
  const cell = useRef<HTMLDivElement>(null);
  useFit(cell, ".s21-metric__value", metric.value);
  return (
    <div className="s21-metric" ref={cell}>
      <span className="s21-metric__label s21-sk">{label}</span>
      <b className="s21-metric__value s21-sk" data-testid={`s21-${id}`}>
        <Value metric={metric} />
      </b>
      {children ?? (metric.caption ? <small className="s21-metric__cap s21-sk">{metric.caption}</small> : null)}
    </div>
  );
}

export interface SpendApi {
  /** Saves a spend; null clears it. */
  save: (value: Exact | null) => void;
}

/** The runway cell: value and caption, with "Edit" (or "Set spend") turning the spend into an input. */
function RunwayCell({ metric, skeleton, spend }: { metric: MetricsModel["runway"]; skeleton?: boolean; spend: SpendApi }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const cell = useRef<HTMLDivElement>(null);
  const parsed = parseSpend(text);
  const invalid = text.trim() !== "" && parsed === null;
  useFit(cell, ".s21-metric__value", metric.value);
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  const open = () => {
    setText(metric.spend === undefined ? "" : metric.spend);
    setEditing(true);
  };
  const close = () => setEditing(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === "") {
      spend.save(null);
      close();
    } else if (parsed !== null) {
      spend.save(parsed);
      close();
    }
  };

  if (editing && !skeleton) {
    return (
      <div className="s21-metric s21-metric--wide s21-metric--edit" ref={cell} data-testid="s21-runway">
        <form className="s21-spend" onSubmit={submit} noValidate>
          <label className="os-t-placard" htmlFor="s21-spend-input">
            {W.spend}
          </label>
          <div className="s21-spend__row">
            <span className={invalid ? "s21-field is-invalid" : "s21-field"}>
              <span className="s21-field__cur" aria-hidden="true">
                $
              </span>
              <input
                id="s21-spend-input"
                ref={input}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                enterKeyHint="done"
                value={text}
                aria-invalid={invalid || undefined}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") close();
                }}
                data-testid="s21-spend-input"
              />
            </span>
            <Button type="submit" tone="primary" small disabled={invalid} testId="s21-spend-save">
              {W.save}
            </Button>
            <IconButton glyph="close" label={W.cancel} onClick={close} data-testid="s21-spend-cancel" />
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="s21-metric" ref={cell} data-testid="s21-runway">
      <div className="s21-metric__top">
        <span className="s21-metric__label s21-sk">{W.runway}</span>
        <button type="button" className="s21-link s21-sk" onClick={open} disabled={skeleton} data-testid="s21-spend-edit">
          {metric.set ? W.edit : W.setSpend}
        </button>
      </div>
      <b className="s21-metric__value s21-sk" data-testid="s21-runway-value">
        <Value metric={metric} />
      </b>
      <small className="s21-metric__cap s21-metric__cap--keep s21-sk">{metric.caption}</small>
    </div>
  );
}

/** P05: flat four-stat summary (Onyx .stats); Leverage sits in the Margin card beside Margin use. */
export function Metrics({ model, skeleton, spend }: { model: MetricsModel; skeleton?: boolean; spend: SpendApi }) {
  return (
    <section {...skel(skeleton, "s21-metrics")} aria-label={W.title}>
      <MetricCell id="nav" label={W.nav} metric={model.nav} />
      <MetricCell id="reserves" label={W.reserves} metric={model.reserves} />
      <RunwayCell metric={model.runway} skeleton={skeleton} spend={spend} />
      <MetricCell id="venues-held" label={W.venues} metric={model.venues} />
    </section>
  );
}

// ---- exposure ----

/** Graduated scale for net exposure as a share of NAV (Onyx .gauge .scale, H06 / P05). */
const EXPOSURE_SCALE: GaugeTick[] = [
  { at: "0", label: "0%" },
  { at: "10" },
  { at: "20", label: "20%" },
  { at: "30" },
  { at: "40", label: "40%" },
  { at: "50" },
  { at: "60", label: "60%" },
  { at: "70" },
  { at: "80", label: "80%" },
  { at: "90" },
  { at: "100", label: "100%" },
];

const MARGIN_SCALE: GaugeTick[] = [
  { at: "0", label: "0%" },
  { at: "25" },
  { at: "50", label: "50%" },
  { at: "75" },
  { at: "100", label: "100%" },
];

/** Graduated kit Gauge showing net exposure as a share of NAV against spot before hedging. */
function ExposureGauge({ row }: { row: ExposureRow }) {
  return (
    <div className="s21-exp__gauge">
      <Gauge
        value={row.netSharePct}
        before={row.spotSharePct}
        tone={row.gaugeTone}
        scale={EXPOSURE_SCALE}
        label={row.label}
        testId={`s21-exposure-${row.asset}-bar`}
      />
    </div>
  );
}

function ExposureItem({ row, hedgeHref, wait }: { row: ExposureRow; hedgeHref: string; wait?: boolean }) {
  return (
    <li className="s21-exp" data-testid={`s21-exposure-${row.asset}`}>
      <div className="s21-exp__head">
        <b className="s21-exp__asset s21-sk">{assetName(row.asset, new Map())}</b>
        <span className="s21-exp__net">
          <span className="s21-exp__netlabel s21-sk">{W.net}</span>
          <b className="s21-sk" data-testid={`s21-exposure-${row.asset}-net`}>
            <LiveValue value={row.netExact}>{row.net}</LiveValue>
          </b>
          {row.units ? (
            <span className="s21-exp__units s21-sk" data-testid={`s21-exposure-${row.asset}-units`}>
              {row.units}
            </span>
          ) : null}
        </span>
      </div>
      <div className="s21-exp__sub">
        <span className="s21-sk" data-testid={`s21-exposure-${row.asset}-gross`}>
          {W.gross} {row.gross}
        </span>
        <span className="s21-sk">
          {row.share} {W.ofNav}
        </span>
      </div>
      <ExposureGauge row={row} />
      <div className="s21-exp__legs">
        <span className="s21-leg s21-sk">
          <span className="os-sw s21-sw--net" aria-hidden="true" />
          {W.spot} {row.spot}
        </span>
        <span className="s21-leg s21-sk">
          <span className="os-sw s21-sw--hedge" aria-hidden="true" />
          {W.perp} {row.perp}
        </span>
        <span className="s21-exp__plan">
          {row.canHedge && !wait ? (
            <Link to={hedgeHref} className="s21-link" data-testid={`s21-plan-${row.asset}`}>
              {W.planHedge}
              <Glyph name="right" />
            </Link>
          ) : null}
        </span>
      </div>
    </li>
  );
}

export function Exposure({ rows, hedgeHref, skeleton, review }: { rows: ExposureRow[]; hedgeHref: (asset: string) => string; skeleton?: boolean; review?: ReactNode }) {
  return (
    <section {...skel(skeleton, "s21-block")} aria-labelledby="s21-exposure-head">
      <SectionHead variant="list" title={W.exposure} id="s21-exposure-head" />
      {rows.length > 0 ? (
        <ul className="s21-exps" data-testid="s21-exposure">
          {rows.map((r) => (
            <ExposureItem key={r.asset} row={r} hedgeHref={hedgeHref(r.asset)} wait={skeleton} />
          ))}
        </ul>
      ) : (
        <div className="s21-empty" data-testid="s21-exposure-empty">
          <b>{W.emptyExposure}</b>
          <span>{W.emptyHow}</span>
        </div>
      )}
      {review}
    </section>
  );
}

// ---- concentration ----

export function Concentration({ rows, skeleton, review }: { rows: ConcentrationRow[]; skeleton?: boolean; review?: string[] }) {
  return (
    <section {...skel(skeleton, "s21-block")} aria-labelledby="s21-concentration-head" data-testid="s21-concentration">
      <SectionHead variant="list" title={W.concentration} id="s21-concentration-head" />
      <div className="s21-conc">
        <MeterRows rows={rows.map((r) => ({ key: r.key, label: r.label, fill: r.share, value: r.text, pattern: "solid" }))} />
      </div>
      {review && review.length > 0 ? (
        <p className="s21-review" data-testid="s21-concentration-review">
          <ToneTag tone="review" glyph="bang">
            {W.highConcentration}
          </ToneTag>
          <span>{review.join(", ")}</span>
        </p>
      ) : null}
    </section>
  );
}

// ---- margin ----

export function Margin({ leverage, marginUsePct, skeleton }: { leverage: Metric; marginUsePct: Exact; skeleton?: boolean }) {
  return (
    <section {...skel(skeleton, "s21-block")} aria-labelledby="s21-margin-head">
      <SectionHead variant="list" title={W.margin} id="s21-margin-head" />
      <div className="s21-card s21-margin-card">
        <div className="s21-kv">
          <span className="s21-kv__label s21-sk">{W.leverage}</span>
          <b className="s21-kv__value s21-sk" data-testid="s21-leverage">
            <Value metric={leverage} />
          </b>
        </div>
        <div className="s21-margin">
          <span className="s21-margin__label s21-sk">{W.marginUse}</span>
          <span className="s21-margin__gauge" data-testid="s21-margin-use">
            <Gauge value={marginUsePct} scale={MARGIN_SCALE} text={percent(marginUsePct, 0, ROUND)} label={`${W.marginUse} ${percent(marginUsePct, 0, ROUND)}`} />
          </span>
        </div>
      </div>
    </section>
  );
}

// ---- stress ----

export function Stress({ rows, desktop, skeleton }: { rows: StressLine[]; desktop: boolean; skeleton?: boolean }) {
  const columns: Column<StressLine>[] = [
    {
      key: "scenario",
      head: W.scenario,
      cell: (r) => (
        <span className="s21-sk" data-testid={`s21-stress-${r.id}`}>
          {r.label}
        </span>
      ),
    },
    ...(desktop
      ? [
          {
            key: "move",
            head: W.solMove,
            align: "end" as const,
            cell: (r: StressLine) => <span className="s21-sk" data-testid={`s21-stress-${r.id}-move`}>{r.solMove}</span>,
          },
        ]
      : []),
    {
      key: "nav",
      head: W.navAfter,
      align: "end",
      cell: (r) => (
        <span className="s21-sk" data-testid={`s21-stress-${r.id}-nav`}>
          {r.navAfter}
        </span>
      ),
    },
    {
      key: "change",
      head: W.change,
      align: "end",
      cell: (r) => (
        <span className={`s21-sk ${tone(r.changeUsd)}`} data-testid={`s21-stress-${r.id}-change`}>
          {r.change}
        </span>
      ),
      sub: (r) => (
        <span className={`s21-sk ${tone(r.changeUsd)}`} data-testid={`s21-stress-${r.id}-pct`}>
          {r.changePct}
        </span>
      ),
    },
  ];
  return (
    <section {...skel(skeleton, "s21-block")} aria-labelledby="s21-stress-head">
      <SectionHead variant="list" title={W.stress} id="s21-stress-head" />
      <div className="s21-card s21-stress" data-testid="s21-stress">
        <Table columns={columns} rows={rows} rowKey={(r) => r.key} caption={W.stress} />
      </div>
    </section>
  );
}

function tone(change: Exact): string {
  return change.startsWith("-") ? "os-money--down" : change === "0" || /^0(\.0+)?$/.test(change) ? "" : "os-money--up";
}

// ---- notices ----

export function ErrorRow({ at, onRetry, error }: { at: string | null; onRetry: () => void; error?: unknown }) {
  return (
    <div className="s21-error" role="alert" data-testid="s21-error">
      <Glyph name="bang" className="s21-error__icon" />
      <div className="s21-error__text">
        <b><ReadErrorText error={error} fallback={W.error} /></b>
        {at ? (
          <span>
            {W.showing} {at}.
          </span>
        ) : null}
      </div>
      <Button small onClick={onRetry} testId="s21-retry">
        {W.retry}
      </Button>
    </div>
  );
}

/** The read is old: "3 min old", in the review colour. */
export function OldTag({ observedAt, now }: { observedAt: UnixMs; now: UnixMs }) {
  return (
    <ToneTag tone="review" glyph="clock" testId="s21-old">
      {observedAt > now ? "Report time invalid" : age(now - observedAt) + " " + W.old}
    </ToneTag>
  );
}
