/**
 * S23 Policy: the rules the treasury set for itself, whether each one holds right now, and which
 * ones the chain enforces.
 *
 * Reads through the data hooks (`useSquadron`, `useRisk`, `useOverview`, `usePrices`, `usePools`) and
 * `usePolicy` (see client.ts). The rows, the summary and the version card render from the same parts
 * while loading, with their words hidden, so nothing moves when data arrives. Editing swaps each
 * value for a field in place and ends in a member's message signature (sign.tsx).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Address, Exact, Reading, SquadronOverview, UnixMs } from "@opensquadron/contracts";
import type { Policy as PolicyDoc, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { DEFAULT_STABLE_ASSETS, evaluate } from "@opensquadron/policy";
import { Button, KitStyles, clock, shortKey, sumExact } from "@opensquadron/ui-web";
import { comparePriceExpiry } from "../../data/market/prices.ts";
import { useOverview, usePools, usePrices, useRisk, useSquadron } from "../../data/api/index.ts";
import { useIdentity, useParams } from "../../app/index.ts";
import { PolicyUnavailable } from "./client.ts";
import { agentReadsKey, policyKey, useAgentReads, usePolicy, useVerified } from "./usePolicy.ts";
import { DEFAULT_POLICY, bodyOf, breachCount, deepestPoolUsd, draftFrom, exportName, exportText, isHumanMember, memberLabel, onChainRows, policyRows, tailValue, validateDraft } from "./model.ts";
import type { Draft, RuleRow } from "./model.ts";
import { Attribution, ErrorRow, Group, PriceRow, RuleRowView, Summary, Toast, VersionCard, WhyNoEdit } from "./parts.tsx";
import type { VersionModel } from "./parts.tsx";
import { EditRows } from "./EditRows.tsx";
import { SignSheet } from "./sign.tsx";
import { W } from "./words.ts";

// ---------- small hooks ----------

function useNow(stepMs: number): UnixMs {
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

/** True from the width where the rail layout starts (`layout.desktopMin`, 900). */
function useDesktop(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia("(min-width: 900px)");
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia("(min-width: 900px)").matches,
    () => true,
  );
}

/** The height of the shell's tab bar, so the phone dock sits above it. */
function useTabbarLift(): number {
  const [lift, setLift] = useState(0);
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>("main ~ nav");
    if (!bar) return undefined;
    const read = () => setLift(bar.getBoundingClientRect().height);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  return lift;
}

function openIdentity(): void {
  document.querySelector<HTMLElement>('[data-testid="identity-button"]')?.click();
}

// ---------- stand-ins for the skeleton: the same rows, their words hidden ----------

const STAND_IN_POLICY: PolicyDoc = { ...DEFAULT_POLICY, hash: "0".repeat(64), signedBy: "0".repeat(32), sig: "0".repeat(64), monthlySpendUsd: "40" };
const STAND_IN_EVALS: PolicyEvaluation[] = [
  { rule: "runway", state: "pass", current: "8.0", limit: "6", onChain: false },
  { rule: "singleAsset:SOL", state: "pass", current: "50", limit: "60", onChain: false },
  { rule: "hedgeBand:SOL", state: "pass", current: "55", limit: "50", onChain: false },
  { rule: "leverage", state: "pass", current: "1.2", limit: "2", onChain: false },
];
const STAND_IN_CHAIN: RuleRow[] = ["threshold", "timeLock", "agentPermission", "spendingLimit"].map((k, i) => ({
  key: k,
  group: k,
  name: [W.rule.threshold, W.rule.timeLock, W.rule.agentPermission, W.rule.spendingLimit][i] ?? k,
  current: ["2 of 3", "60 s", W.proposeOnly, W.none][i] ?? "",
  state: "none",
  tag: "onChain",
}));
const STAND_IN_VERSION: VersionModel = { version: 3, hash: "9f2c41ab".padEnd(64, "0"), signer: { label: "Desk wallet", full: "5Fq2".padEnd(32, "1") }, agent: null };

// ---------- prices used ----------

function AssetPrice({ symbol, mint, markUsd, price, now }: { symbol: string; mint: string; markUsd: Exact; price: Reading<Exact> | null; now: UnixMs }) {
  const pools = usePools({ mint });
  const list = pools.data ?? [];
  const stable = DEFAULT_STABLE_ASSETS.includes(symbol);
  const longTail = !stable && symbol !== "SOL";
  return <PriceRow now={Math.max(now, Date.now())} line={{ symbol, mint, price, poolUsd: deepestPoolUsd(list), tail: longTail ? tailValue(markUsd, list, mint) : null }} />;
}

interface Held {
  symbol: string;
  mint: string;
  markUsd: Exact;
  fallback: Reading<Exact> | null;
}

function heldAssets(ov: SquadronOverview | undefined, now: UnixMs): Held[] {
  if (!ov) return [];
  const by = new Map<string, { symbol: string; values: Exact[]; price: Reading<Exact> | null }>();
  const nameOf = (a: { mint: string; symbol?: string | undefined }) => a.symbol ?? shortKey(a.mint);
  for (const b of ov.balances) {
    if (b.holder !== "vault") continue;
    const e = by.get(b.asset.mint) ?? { symbol: nameOf(b.asset), values: [], price: null };
    if (b.valueUsd !== undefined) e.values.push(b.valueUsd);
    if (b.price && (!e.price || comparePriceExpiry(b.price, e.price, now) < 0)) e.price = b.price;
    by.set(b.asset.mint, e);
  }
  return [...by.entries()].map(([mint, e]) => ({ symbol: e.symbol, mint, markUsd: sumExact(e.values), fallback: e.price }));
}

function PricesUsed({ held, loading, now }: { held: Held[]; loading: boolean; now: UnixMs }) {
  const prices = usePrices({ mints: held.map((h) => h.mint) }, { enabled: held.length > 0 });
  const wait = loading || (held.length > 0 && prices.isPending);
  return (
    <div className={wait ? "pl-prices is-skel" : "pl-prices"} data-testid="s23-prices" aria-busy={wait || undefined}>
      <h3 className="os-t-placard pl-prices__head">{W.pricesUsed}</h3>
      <ul className="pl-prices__list">
        {wait
          ? [0, 1].map((i) => (
              <li className="pl-price" key={i}>
                <span className="pl-price__head">
                  <span className="os-t-label pl-sk">SOL</span>
                  <span className="os-t-body pl-sk">$000.00</span>
                  <span className="os-src pl-sk">Coingecko 12 s</span>
                </span>
                <span className="pl-price__pool os-t-caption pl-sk">Pool $4,210,000</span>
              </li>
            ))
          : held.map((h) => <AssetPrice key={h.mint} symbol={h.symbol} mint={h.mint} markUsd={h.markUsd} price={prices.data?.[h.mint] ?? h.fallback} now={now} />)}
      </ul>
    </div>
  );
}

// ---------- the screen ----------

export function Policy() {
  const { multisig = "" } = useParams();
  const { identity, canSign } = useIdentity();
  const queryClient = useQueryClient();
  const desktop = useDesktop();
  const lift = useTabbarLift();
  const now = Math.max(useNow(1000), Date.now());

  const policyQ = usePolicy(multisig);
  const squadronQ = useSquadron({ multisig });
  const riskQ = useRisk({ multisig });
  const overviewQ = useOverview({ multisig });
  const agentQ = useAgentReads(multisig);

  const policy = policyQ.data ?? undefined;
  const snapshot = squadronQ.data;
  const verdict = useVerified(multisig, policy, snapshot);

  const [mode, setMode] = useState<"view" | "edit">("view");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [signing, setSigning] = useState<ReturnType<typeof validateDraft>["body"]>(null);
  const [signOpen, setSignOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);

  const evals = useMemo<PolicyEvaluation[] | null>(() => {
    if (!policy || !snapshot || !riskQ.data || verdict !== "ok") return null;
    try {
      return evaluate(policy, { snapshot, risk: riskQ.data });
    } catch {
      return null;
    }
  }, [policy, snapshot, riskQ.data, verdict]);

  const assets = useMemo(() => {
    const out: Record<string, { symbol: string; decimals: number }> = {};
    for (const b of overviewQ.data?.balances ?? []) out[b.asset.mint] = { symbol: b.asset.symbol ?? shortKey(b.asset.mint), decimals: b.asset.decimals };
    return out;
  }, [overviewQ.data]);

  const failed = [policyQ, squadronQ, riskQ].some((q) => q.isError) || verdict === "refused";
  const retry = () => {
    for (const q of [policyQ, squadronQ, riskQ, overviewQ, agentQ]) if (q.isError) void q.refetch();
  };
  const empty = policyQ.isSuccess && policyQ.data === null;
  const loading = !empty && (!policy || !snapshot || !riskQ.data || verdict !== "ok" || !evals);
  const skeleton = loading;

  const rows = useMemo<RuleRow[]>(() => {
    if (!policy || !evals || !snapshot) return policyRows(STAND_IN_POLICY, STAND_IN_EVALS);
    return policyRows(policy, evals);
  }, [policy, evals, snapshot]);
  const chain = useMemo<RuleRow[]>(() => (snapshot && evals ? onChainRows(snapshot, evals, assets) : STAND_IN_CHAIN), [snapshot, evals, assets]);

  // A row whose state changed since the last render takes the change tint on its glyph.
  const before = useRef(new Map<string, string>());
  const changed = new Set<string>();
  if (!loading) for (const r of [...rows, ...chain]) if (before.current.has(r.key) && before.current.get(r.key) !== r.state) changed.add(r.key);
  useEffect(() => {
    if (loading) return;
    before.current = new Map([...rows, ...chain].map((r) => [r.key, r.state]));
  }, [loading, rows, chain]);

  const breaches = evals ? breachCount(evals) : 0;
  const checkedAt = riskQ.data ? clock(riskQ.data.observedAt, now) : null;
  const held = useMemo(() => heldAssets(overviewQ.data, now), [overviewQ.data, now]);

  const version = useMemo<VersionModel | null>(() => {
    if (!policy) return null;
    const reads = agentQ.data;
    const agent = reads
      ? reads.hash === policy.hash
        ? { text: W.agentReads(policy.version), old: false }
        : { text: reads.version !== undefined ? W.agentReads(reads.version) : W.agentReadsOlder, old: true }
      : null;
    return { version: policy.version, hash: policy.hash, signer: { label: memberLabel(snapshot, policy.signedBy), full: policy.signedBy }, agent };
  }, [policy, snapshot, agentQ.data]);

  const key = identity.mode === "wallet" ? identity.key : null;
  const member = isHumanMember(snapshot, key);
  const canEdit = canSign && member && (empty || (policy !== undefined && !loading && !failed));

  // ---- edit ----
  const begin = () => {
    setDraft(draftFrom(policy ? bodyOf(policy) : DEFAULT_POLICY));
    setShown(new Set());
    setMode("edit");
  };
  const cancel = () => {
    setMode("view");
    setDraft(null);
    setShown(new Set());
  };
  const verdictOf = draft ? validateDraft(draft, policy ? bodyOf(policy) : null) : null;
  const touch = (id: string) => setShown((s) => (s.has(id) ? s : new Set(s).add(id)));
  const press = () => {
    if (!draft || !verdictOf) return;
    if (!verdictOf.body) {
      setShown(new Set(Object.keys(verdictOf.errors)));
      const first = Object.keys(verdictOf.errors)[0];
      if (first) requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-testid="s23-field-${first}"]`)?.focus());
      return;
    }
    setSigning(verdictOf.body);
    setSignOpen(true);
  };
  const signed = useCallback(
    (stored: PolicyDoc) => {
      queryClient.setQueryData(policyKey(multisig), stored);
      void queryClient.invalidateQueries({ queryKey: agentReadsKey(multisig) });
      setSignOpen(false);
      setMode("view");
      setDraft(null);
      setShown(new Set());
      setToast(W.signed(stored.version));
    },
    [queryClient, multisig],
  );

  const jump = () => root.current?.querySelector<HTMLElement>('[data-state="breach"]')?.scrollIntoView({ block: "center" });
  const exportPolicy = () => {
    if (!policy) return;
    const url = URL.createObjectURL(new Blob([exportText(policy)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = exportName(policy);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const unavailable = [policyQ.error, agentQ.error].find((error) => error instanceof PolicyUnavailable);
  if (unavailable) {
    return (
      <div className="s23" data-testid="s23">
        <KitStyles />
        <header className="pl-head">
          <h1 className="os-t-title pl-title">{W.title}</h1>
        </header>
        <ErrorRow onRetry={retry} fallback={unavailable.notOffered ? W.notOffered : W.unavailable} />
      </div>
    );
  }

  // ---- the actions: in the head on desktop, in the dock on phones ----
  const editing = mode === "edit";
  const actions = editing ? (
    <>
      <Button small={desktop} onClick={cancel} testId="s23-cancel">
        {W.cancel}
      </Button>
      <Button small={desktop} tone="primary" onClick={press} testId="s23-sign">
        {W.sign}
      </Button>
    </>
  ) : empty ? (
    canEdit ? (
      <Button small={desktop} tone="primary" onClick={begin} testId="s23-edit">
        {W.create}
      </Button>
    ) : null
  ) : (
    <>
      {canEdit ? (
        <Button small={desktop} tone="primary" onClick={begin} testId="s23-edit">
          {W.edit}
        </Button>
      ) : null}
    </>
  );
  const exportButton = policy && !editing ? (
    <Button small onClick={exportPolicy} testId="s23-export" disabled={loading}>
      {W.export}
    </Button>
  ) : null;

  const why =
    !canEdit && !loading && !editing && snapshot
      ? !canSign
        ? { text: W.watchOnly, action: <Button small onClick={openIdentity} testId="s23-connect">{W.connect}</Button> }
        : !member
          ? { text: W.membersOnly }
          : null
      : null;

  const dockStyle = { "--pl-lift": `${lift}px` } as CSSProperties;
  const showDock = !desktop && actions !== null && !skeleton;

  return (
    <div className="s23" data-testid="s23" data-mode={mode} ref={root} aria-busy={skeleton || undefined}>
      <KitStyles />
      <header className="pl-head">
        <h1 className="os-t-title pl-title">{W.title}</h1>
        {policy ? (
          <span className="pl-head__version os-t-mono" data-testid="s23-version">
            {W.versionShort(policy.version)}
          </span>
        ) : skeleton ? (
          <span className="pl-head__version os-t-mono pl-sk">v0</span>
        ) : null}
        <div className="pl-head__actions">
          {exportButton}
          {desktop ? actions : null}
        </div>
      </header>

      {why ? <WhyNoEdit text={why.text} action={why.action} /> : null}
      {failed ? <ErrorRow onRetry={retry} error={[policyQ, squadronQ, riskQ].find((q) => q.isError)?.error} /> : null}

      {empty ? (
        <div className="os-card pl-empty" data-testid="s23-empty">
          <h2 className="os-t-heading">{W.emptyTitle}</h2>
          <p className="os-t-body">{W.emptyBody}</p>
        </div>
      ) : null}

      {empty && editing && draft ? (
        <div className="pl-grid">
          <div className="pl-main">
            <Group title={W.groupPolicy} testId="s23-group-policy">
              <ul className="os-card pl-rules">
                <EditRows draft={draft} onChange={setDraft} errors={verdictOf?.errors ?? {}} shown={shown} onTouch={touch} />
              </ul>
            </Group>
          </div>
        </div>
      ) : null}

      {!empty ? (
        <>
          <Summary breaches={breaches} checkedAt={skeleton ? null : checkedAt} loading={skeleton} {...(breaches > 0 && !skeleton ? { onJump: jump } : {})} />
          <div className={skeleton ? "pl-grid is-skel" : "pl-grid"}>
            <div className="pl-main">
              <Group title={W.groupPolicy} testId="s23-group-policy">
                <ul className="os-card pl-rules">
                  {editing && draft ? (
                    <EditRows draft={draft} onChange={setDraft} errors={verdictOf?.errors ?? {}} shown={shown} onTouch={touch} />
                  ) : (
                    rows.map((r) => <RuleRowView key={r.key} row={r} changed={changed.has(r.key)} />)
                  )}
                </ul>
                <PricesUsed held={held} loading={skeleton} now={now} />
                <Attribution />
              </Group>
              <Group title={W.groupOnChain} testId="s23-group-onchain">
                <ul className="os-card pl-rules">
                  {chain.map((r) => (
                    <RuleRowView key={r.key} row={r} changed={changed.has(r.key)} href={`/s/${multisig}/members`} />
                  ))}
                </ul>
              </Group>
            </div>
            <div className="pl-side">
              <div className={skeleton ? "is-skel" : undefined}>
                <VersionCard model={version ?? STAND_IN_VERSION} />
              </div>
            </div>
          </div>
        </>
      ) : null}

      {showDock ? (
        <div className="pl-dock" style={dockStyle} data-testid="s23-dock">
          {actions}
        </div>
      ) : null}

      {signing && snapshot && key && identity.mode === "wallet" ? (
        <SignSheet
          open={signOpen}
          onClose={() => setSignOpen(false)}
          multisig={multisig as Address}
          body={signing}
          snapshot={snapshot}
          previous={policy ?? null}
          signer={key}
          walletName={identity.walletName}
          onSigned={signed}
        />
      ) : null}
      {toast ? <Toast text={toast} onGone={() => setToast(null)} /> : null}
    </div>
  );
}
