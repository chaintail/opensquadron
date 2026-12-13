/**
 * The parts of S05: hero, metric grid, "Needs you", positions summary, vault sheet and error row.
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
  NBSP,
  SectionHead,
  SettlementChip,
  Sheet,
  SourceChip,
  Tag,
  compareExact,
  shortKey,
  usd,
} from "@opensquadron/ui-web";
import type { TagId } from "@opensquadron/ui-web";
import { Link, ReadErrorText, navigate } from "../../app/index.ts";
import { PRICE_FRESH_MS as FRESH_MS, outdated as isOld } from "../../data/market/prices.ts";
import type { VaultOption } from "../assets/model.ts";
import { ROUND, STRIPS_DESKTOP, blockedReasons, links } from "./model.ts";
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
  return Math.max(now, Date.now());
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
function Tint({ value, children }: { value: Exact; children: ReactNode }) {
  const prev = useRef<Exact>(value);
  const [tint, setTint] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  useEffect(() => {
    const last = prev.current;
    prev.current = value;
    const c = compareExact(value, last);
    if (c !== 0) setTint((t) => ({ dir: c > 0 ? "up" : "down", n: (t?.n ?? 0) + 1 }));
  }, [value]);
  return (
    <span key={tint?.n ?? 0} className={tint ? `s05-tint os-live os-live--${tint.dir}` : "s05-tint"}>
      {children}
    </span>
  );
}

/** Use a real status and inert blocks while the first read is in flight. */
export function HeroSkeleton() {
  return (
    <section className="s05-hero os-card is-skel" aria-busy="true" aria-label="Balance">
      <div className="s05-hero__head"><span role="status">Loading balances…</span></div>
      <div className="s05-nav"><span className="s05-bone" /></div>
      <div className="s05-day"><span className="s05-bone" /></div>
      <div className="s05-alloc"><span className="s05-bone" /></div>
      <div className="s05-actions"><span className="s05-bone" /></div>
    </section>
  );
}

/** The arrow direction and the verb both distinguish incoming and outgoing transfers. */
function TransferIcon({ action }: { action: "send" | "receive" | "swap" }) {
  return (
    <svg className="os-glyph" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      {action === "swap" ? <path d="M4 8h16l-4-4M20 16H4l4 4" /> : (
        <path d="M5 19 19 5M6 5h13v13" transform={action === "receive" ? "rotate(180 12 12)" : undefined} />
      )}
    </svg>
  );
}

function Sources({ readings }: { readings: Reading<unknown>[] }) {
  const now = useNow(1000);
  return (
    <div className="s05-day">
      {readings.map((r) => <SourceChip reading={r} now={now} freshMs={FRESH_MS[r.source]} key={r.source} />)}
    </div>
  );
}

function Valuation({ model, priceNotice, refresh, fetching }: { model: HeroModel; priceNotice: ReactNode; refresh?: () => void; fetching: boolean }) {
  const nav = useRef<HTMLDivElement>(null);
  useFit(nav, ".os-display", `${model.navUsd}:${model.priced}`);
  const now = useNow(1000);
  const old = model.readings.some((r) => isOld(r, now));
  const unknown = model.unpriced > 0 && !model.priced;
  const venue = compareExact(model.venueUsd, "0") !== 0;
  return (
    <>
      {unknown ? <p className="os-t-heading">Value unavailable</p> : (
        <div className="s05-nav" ref={nav}>
          <Tint value={model.navUsd}>
            <MoneyDisplay value={model.navUsd} rounding={ROUND} testId="s05-nav" />
          </Tint>
        </div>
      )}
      {model.empty ? <p className="s05-note" data-testid="s05-unfunded">Receive SOL or tokens to fund this vault.</p> : null}
      {model.unpriced > 0 ? (
        <p className="s05-warning os-t-body-small" data-testid="s05-unpriced">
          {unknown ? "No prices available for these holdings." : `${model.unpriced} unpriced ${model.unpriced === 1 ? "asset" : "assets"} excluded.`}
        </p>
      ) : null}
      {!model.empty && !unknown ? (
        <div className="s05-day" data-testid="s05-day-change">
          {model.day ? (
            <span className="s05-day__line">
              <span className={`os-chg ${model.day.dir > 0 ? "os-chg--up" : model.day.dir < 0 ? "os-chg--down" : ""}`}>
                {model.day.dir !== 0 ? <Glyph name={model.day.dir > 0 ? "up" : "down"} /> : null}
                {model.day.pct}
              </span>
              {model.day.usd}
            </span>
          ) : null}
          {model.readings.map((r, i) => (
            <SourceChip reading={r} now={now} freshMs={FRESH_MS[r.source]} testId={i === 0 ? "s05-source" : undefined} key={r.source} />
          ))}
          {model.missingSource || !model.readings.length ? <span className="s05-warning">Price source unavailable</span> : null}
          {old && refresh ? (
            <button type="button" className="os-link s05-refresh" disabled={fetching} onClick={refresh}>
              {fetching ? "Refreshing…" : "Refresh"}
            </button>
          ) : null}
        </div>
      ) : null}
      {priceNotice}
      {model.allocation.length > 0 || venue ? (
        <div className="s05-alloc">
          {model.allocation.length > 0 ? (
            <AllocationBar
              testId="s05-alloc"
              label={model.allocationLabel}
              segments={model.allocation.map((a) => ({ key: a.key, label: a.label, value: a.valueUsd, share: a.share, pattern: a.pattern }))}
            />
          ) : null}
          {venue ? <span className="s05-venue-value">{usd(model.venueUsd, ROUND)} at venues</span> : null}
        </div>
      ) : null}
    </>
  );
}

export function Hero({
  model, multisig, vault, scope, invalid, statusView, source, swapRegistered, onVault, onReceive, priceNotice, refresh, fetching,
}: {
  model: HeroModel | null;
  priceNotice: ReactNode;
  multisig: string;
  vault?: VaultOption;
  scope: string;
  invalid: boolean;
  statusView: ReactNode;
  source?: number;
  swapRegistered: boolean;
  onVault?: () => void;
  onReceive?: () => void;
  refresh?: () => void;
  fetching: boolean;
}) {
  const index = vault?.index ?? null;
  const label = vault ? (
    <span className="s05-vault-label">
      <span>{vault.label}</span>
      <span className="os-t-caption" title={vault.address}>
        {vault.label !== `Vault${NBSP}${vault.index}` ? `Vault ${vault.index} · ` : ""}{shortKey(vault.address)}
      </span>
    </span>
  ) : invalid ? "Choose vault" : scope;
  const from = source === 0 && index === null ? null : source ?? null;
  return (
    <section className="s05-hero os-card" aria-label="Net asset value">
      <div className="s05-hero__head">
        {onVault ? (
          <button type="button" className="s05-select" onClick={onVault} data-testid="s05-vault-select" aria-haspopup="dialog">
            {label}<Glyph name="caret" />
          </button>
        ) : <span className="s05-identity">{label}</span>}
        <div className="s05-links">
          <Link to={links.findVault(multisig)} data-testid="s05-find" className="os-link s05-link">Find vault</Link>
          <TextLink to={links.assets(multisig, index)} testId="s05-assets">Assets</TextLink>
        </div>
      </div>
      {model ? <Valuation key={index ?? "all"} model={model} priceNotice={priceNotice} refresh={refresh} fetching={fetching} /> : statusView}
      <nav className="s05-actions" aria-label="Vault actions">
        {source !== undefined ? (
          <Link to={links.transfer(multisig, from)} data-testid="s05-send" className="s05-action os-press">
            <TransferIcon action="send" />Send
          </Link>
        ) : null}
        {onReceive ? (
          <button type="button" aria-haspopup="dialog" onClick={onReceive} data-testid="s05-receive" className="s05-action os-press">
            <TransferIcon action="receive" />Receive
          </button>
        ) : null}
        {source !== undefined && swapRegistered ? (
          <Link to={links.swap(multisig, from)} data-testid="s05-swap" className="s05-action os-press">
            <TransferIcon action="swap" />Swap
          </Link>
        ) : null}
        <Link to={links.members(multisig)} data-testid="s05-members" className="s05-action os-press">
          <Glyph name="members" />Members
        </Link>
      </nav>
    </section>
  );
}

// ---- metrics ----

function MetricValue({ metric }: { metric: Metric }) {
  const i = metric.value.indexOf(NBSP);
  const num = i === -1 ? metric.value : metric.value.slice(0, i);
  const unit = i === -1 ? null : metric.value.slice(i + 1);
  const main = metric.exact !== undefined ? <LiveValue value={metric.exact}>{num}</LiveValue> : num;
  return (
    <>
      {main}
      {unit ? <small className="s05-metric__unit">{`${NBSP}${unit}`}</small> : null}
    </>
  );
}

function MetricCell({ id, label, metric }: { id: string; label: string; metric: Metric }) {
  const cell = useRef<HTMLDivElement>(null);
  useFit(cell, ".s05-metric__value", metric.value);
  return (
    <div className="s05-metric" data-testid={`s05-metric-${id}`} ref={cell}>
      <span className="s05-metric__label">{label}</span>
      {metric.href ? (
        <Link to={metric.href} className="s05-metric__value s05-metric__value--act">
          <span>{metric.value}</span>
        </Link>
      ) : (
        <b className="s05-metric__value">
          <MetricValue metric={metric} />
        </b>
      )}
      {metric.caption ? <small className="s05-metric__cap">{metric.caption}</small> : null}
    </div>
  );
}

export function Metrics({ model, riskHref, scope, hasExposure, priced, readings }: {
  model: MetricsModel;
  riskHref: string;
  scope?: string;
  hasExposure: boolean;
  priced: boolean;
  readings: Reading<unknown>[];
}) {
  if (!priced) return (
    <div className="s05-overview os-card s05-quiet" data-testid="s05-metric-threshold">
      <Glyph name="members" />
      {model.threshold.value} votes required · {model.threshold.caption}
    </div>
  );
  return (
    <section className="s05-overview" aria-labelledby="s05-metrics-title">
      <SectionHead
        id="s05-metrics-title"
        variant="list"
        title={scope ? `Across ${scope.toLowerCase()}` : "Treasury"}
        action={<TextLink to={riskHref}>Risk</TextLink>}
      />
      <div className="s05-metrics os-card">
        <MetricCell id="reserves" label="Liquid reserves" metric={model.reserves} />
        <MetricCell id="runway" label="Runway" metric={model.runway} />
        <MetricCell id="threshold" label="Approvals required" metric={model.threshold} />
        {hasExposure ? <MetricCell id="net-sol" label="Net SOL exposure" metric={model.netSol} /> : null}
      </div>
      {scope && readings.length ? <Sources readings={readings} /> : null}
    </section>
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

function stripChecks(s: StripModel, reasons: string | undefined) {
  if (reasons === "") return [];
  if (reasons !== undefined) return [
    <span key="reasons" className="s05-blocked os-t-caption" data-testid="s05-blocked-reasons">{reasons}</span>,
  ];
  return s.checks.map(c => {
    const tag = CHECK_TAG_ID[c.text];
    return tag ? <Tag key={c.text} id={tag} /> : <CheckChip key={c.text} tone={c.tone}>{c.text}</CheckChip>;
  });
}

function Strip({ s, testId }: { s: StripModel; testId: string }) {
  const reasons = blockedReasons(s);
  const end =
    s.end?.type === "formation" ? (
      <Formation {...s.end.formation} />
    ) : s.end?.type === "countdown" ? (
      <CountdownChip executableAt={s.end.executableAt} />
    ) : s.end?.type === "text" ? (
      <CheckChip tone={s.end.tone}>{s.end.text}</CheckChip>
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
      checks={stripChecks(s, reasons)}
      end={
        <>
          {end}
          <span className="s05-open">
            {s.action ?? (reasons !== undefined ? "Details" : undefined)}
            <Glyph name="right" />
          </span>
        </>
      }
      href={s.href}
      testId={testId}
    />
  );
}

export function NeedsYou({
  model, multisig, skeleton, connected, onConnect, uncertain, cached, incomplete,
}: {
  model: NeedsModel | null;
  multisig: string;
  skeleton: boolean;
  connected: boolean;
  onConnect: () => void;
  uncertain: boolean;
  cached: boolean;
  incomplete: boolean;
}) {
  const watch = model?.mode === "watch";
  const strips = model?.strips ?? [];
  const flags = model && strips.length > model.proposalCount;
  const pending = !cached && !watch && model?.actionableCount;
  const title = cached ? "Saved proposals" : skeleton || !strips.length ? "Proposals"
    : pending ? "Needs you" : watch && !flags ? "Open proposals" : "For review";
  const unknown = uncertain || cached;
  const history = model?.openCount === 0 && !unknown && !skeleton && !incomplete;
  return (
    <aside className="s05-needs" data-testid="s05-needs" aria-busy={skeleton || undefined} aria-labelledby="s05-needs-title">
      <SectionHead
        variant="list"
        title={title}
        count={!skeleton && !incomplete && !cached && strips.length > 0 ? pending || strips.length : undefined}
        countTone={pending ? "you" : undefined}
        action={
          <TextLink to={history ? links.history(multisig) : links.proposals(multisig)} testId="s05-all-proposals">
            {history ? "View history" : incomplete ? "View proposals" : "All proposals"}
          </TextLink>
        }
        id="s05-needs-title"
      />
      {watch && !skeleton ? (
        <div className="s05-connect">
          <span>{connected ? model.isMember ? "No voting or execution rights" : "This wallet isn’t a member" : "Watching only"}</span>
          <button type="button" className="os-link s05-link" onClick={onConnect}>
            {connected ? "Switch wallet" : "Connect wallet"}
            <Glyph name="right" />
          </button>
        </div>
      ) : null}
      {!skeleton && incomplete ? (
        <p role="status" className={strips.length ? "s05-connect" : "os-card s05-quiet"} data-testid="s05-open-incomplete">
          Older proposals may still need a vote or execution.
        </p>
      ) : null}
      {skeleton ? (
        <div className="s05-loading os-card" data-testid="s05-needs-skeleton-0">
          <span role="status">Loading proposals…</span>
          <span className="s05-bone" />
        </div>
      ) : strips.length ? (
        <RouterArea className="os-strips s05-strips">
          {strips.slice(0, STRIPS_DESKTOP).map((s, i) => (
            <Strip
              key={s.key}
              s={cached && s.kind !== "Health" ? {
                ...s, state: s.state === "flagged" ? "flagged" : "waiting", action: "Review", end: undefined,
                checks: s.checks.map((c) => c.tone === "pass" ? { tone: "review", text: "Earlier simulation" } : c),
              } : s}
              testId={`s05-needs-row-${i}`}
            />
          ))}
        </RouterArea>
      ) : incomplete ? null : (
        <div className="os-card s05-quiet" data-testid={unknown ? "s05-incomplete" : "s05-empty"}>
          <Glyph name={unknown ? "clock" : "check"} />
          {unknown ? "Some checks are incomplete." : model?.openCount ? "No proposals need your vote or execution." : "No open proposals."}
        </div>
      )}
    </aside>
  );
}

export function Positions({ rows, href }: { rows: PositionRow[]; href: string }) {
  return (
    <section className="s05-positions" data-testid="s05-positions" aria-labelledby="s05-positions-title">
      <SectionHead id="s05-positions-title" variant="list" title="Open positions" count={rows.length} action={<TextLink to={href}>View all</TextLink>} />
      <div className="os-card s05-rows">
        {rows.slice(0, 3).map((r) => (
          <div className="s05-pos" key={r.key}>
            <span className="s05-pos__venue">{r.venue}</span>
            <span className="s05-pos__size">{r.size}</span>
            {r.settlement ? <SettlementChip settlement={r.settlement} /> : null}
            <span className="s05-pos__detail os-t-caption">
              <span>{r.notional} notional</span>
              <span>{r.collateral} collateral</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

// ---- error ----

/** One retry for all failed reads. Never call a healthy result empty because a sibling failed. */
export function ErrorRow({
  names, stale, at, onRetry, error, retrying, paused,
}: {
  names: string[];
  stale: boolean;
  at: string | null;
  onRetry?: () => void;
  error: unknown;
  retrying: boolean;
  paused: boolean;
}) {
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const errorCode = error && typeof error === "object" && "code" in error ? error.code : null;
  const detail = errorCode === "ENDPOINT_MISMATCH" ? "The two endpoints disagree."
    : errorCode === "NOT_FOUND" && names.includes("members") ? "Squadron not found on this network."
    : paused ? "Offline. Reads will resume when you reconnect."
    : retrying ? "Retrying automatically." : null;
  return (
    <div className="s05-cover__error s05-error os-banner os-banner--stop" role="alert" data-testid="s05-error">
      <Glyph name="bang" />
      <div className="s05-error__text">
        <p className="os-banner__title">Couldn’t {stale ? "refresh" : "load"} {names.length === 5 ? "this squadron" : list}.</p>
        <p className="os-banner__text"><ReadErrorText error={error} retrying={retrying} fallback={detail} /></p>
        {stale ? <p className="os-banner__text">{at ? `Showing saved balances from ${at}.` : "Saved data may be out of date."}</p> : null}
      </div>
      {onRetry ? <Button small tone="line" onClick={onRetry}>Try again</Button> : null}
    </div>
  );
}

// ---- vault sheet ----

export function VaultSheet({ open, onClose, vaults, total, selected, onSelect, readings }: {
  open: boolean;
  onClose: () => void;
  vaults: VaultRow[];
  total?: Exact;
  selected: number | null | undefined;
  onSelect: (v: number | null) => void;
  readings: Reading<unknown>[];
}) {
  const unpriced = vaults.reduce((n, v) => n + v.unpriced, 0);
  const rows = [
    { key: "all", index: null, label: "Tracked vaults", valueUsd: total, name: "", address: "", unpriced, priced: vaults.some((v) => v.priced) },
    ...vaults.map((v) => ({ key: String(v.index), ...v })),
  ];
  return (
    <Sheet open={open} onClose={onClose} label="Choose vault" title="Choose vault" testId="s05-vault-sheet">
      {open && readings.length ? <Sources readings={readings} /> : null}
      <div className="s05-vaults" role="listbox" aria-label="Choose vault">
        {rows.map((r, i) => (
          <button
            key={r.key}
            type="button"
            role="option"
            aria-selected={selected === r.index}
            tabIndex={selected === r.index || (selected === undefined && i === 0) ? 0 : -1}
            onKeyDown={(e) => {
              const next = e.key === "ArrowDown" ? Math.min(i + 1, rows.length - 1)
                : e.key === "ArrowUp" ? Math.max(i - 1, 0)
                : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : null;
              if (next === null) return;
              e.preventDefault();
              e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
            }}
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
              {r.address ? <small title={r.address}>{shortKey(r.address)}</small> : null}
            </span>
            <span className="s05-vault__usd">
              {r.valueUsd === undefined ? "—" : r.unpriced && !r.priced ? "Unpriced" : usd(r.valueUsd, ROUND)}
              {r.unpriced > 0 && r.priced ? <small>Partial</small> : null}
            </span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}
