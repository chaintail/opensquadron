/**
 * S23 Policy: the rules the treasury set for itself, whether each one holds right now, and which
 * ones the chain enforces.
 *
 * Reads through the data hooks (`useSquadron`, `useRisk`, `useOverview`, `usePrices`, `usePools`) and
 * `usePolicyState` (see protocol.ts). The rows, the summary and the version card render from the same parts
 * while loading, with their words hidden, so nothing moves when data arrives. Editing swaps each
 * value for a field in place and ends in a member's message signature (sign.tsx).
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Exact, Reading, SquadronOverview, UnixMs } from "@opensquadron/contracts";
import type { Policy as PolicyDoc, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { DEFAULT_STABLE_ASSETS, evaluate } from "@opensquadron/policy";
import { Button, KitStyles, clock, shortKey, sumExact } from "@opensquadron/ui-web";
import { comparePriceExpiry, outdated } from "../../data/market/prices.ts";
import { useOverview, usePools, usePrices, useRisk, useSquadron } from "../../data/api/index.ts";
import { useIdentity, useParams } from "../../app/index.ts";
import { memberUnavailable, useMemberSession } from "../connect/MemberSessionProvider.tsx";
import { PolicyProblem, PolicyUnavailable } from "./client.ts";
import { displayAssets } from "./assets.ts";
import { PendingCard, RuleComparison } from "./Agreement.tsx";
import { canReview, membership, reviewBinding } from "./authorize.ts";
import type { Grant, PolicyIntent, PolicyResult } from "./authorize.ts";
import { voter } from "./protocol.ts";
import { policyKey, usePolicyState, useRunHash, useService } from "./usePolicy.ts";
import type { Service } from "./usePolicy.ts";
import { DEFAULT_POLICY, bodyOf, breachCount, deepestPoolUsd, draftFrom, exportName, exportText, memberLabel, onChainRows, policyRows, tailValue, validateDraft } from "./model.ts";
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
  const list = (pools.data ?? []).filter(p => (p.baseMint === mint || p.quoteMint === mint) &&
    !outdated({ ...p, stale: false }, now));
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
  const labels = displayAssets(ov.balances);
  for (const b of ov.balances) {
    if (b.holder !== "vault") continue;
    const e = by.get(b.asset.mint) ?? { symbol: labels.get(b.asset.mint)?.symbol ?? shortKey(b.asset.mint), values: [], price: null };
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
  const service = useService();
  const { identity } = useIdentity();
  const account = identity.mode === "wallet" ? identity.key : identity.mode;
  return <PolicyView key={service.scope + ":" + multisig + ":" + account} multisig={multisig} service={service} />;
}

function PolicyView({ multisig, service }: { multisig: string; service: Service }) {
  const { identity, canSign } = useIdentity();
  const session = useMemberSession();
  const queryClient = useQueryClient();
  const desktop = useDesktop();
  const lift = useTabbarLift();
  const now = Math.max(useNow(1000), Date.now());
  const squadronQ = useSquadron({ multisig });
  const riskQ = useRisk({ multisig });
  const overviewQ = useOverview({ multisig });
  const snapshot = squadronQ.data;
  const policyQ = usePolicyState(service, multisig, snapshot);
  const state = policyQ.isSuccess && !squadronQ.isError ? policyQ.data : undefined;
  const policy = state?.active ?? undefined;
  const pending = state?.pending;
  const key = identity.mode === "wallet" ? identity.key : null;
  const member = !!key && !!snapshot && voter(snapshot, key, state?.agent?.key);
  const grant: Grant | undefined = key && session.state === "active" && session.wallet === key &&
    session.expiresAt && session.expiresAt > now && session.fetcher
    ? { wallet: key, expiresAt: session.expiresAt, fetcher: session.fetcher } : undefined;
  const run = useRunHash(service, multisig, state?.agent?.lastRunId, grant);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [review, setReview] = useState<{ intent: PolicyIntent; grant: Grant } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const versionAtEdit = useRef("");
  const binding = useMemo(() => state && snapshot ? membership(snapshot) + reviewBinding(state) : "", [state, snapshot]);

  const evals = useMemo<PolicyEvaluation[] | null>(() => {
    if (!policy || !snapshot || !riskQ.data || riskQ.isError) return null;
    try {
      return evaluate(policy, { snapshot, risk: riskQ.data });
    } catch {
      return null;
    }
  }, [policy, snapshot, riskQ.data, riskQ.isError]);

  const labels = useMemo(() => displayAssets(overviewQ.data?.balances ?? []), [overviewQ.data]);
  const assets = useMemo(() => Object.fromEntries([...labels].filter(([, a]) => a.decimals >= 0)), [labels]);
  const empty = state?.active === null;
  const failed = policyQ.isError || squadronQ.isError || (!!policy && !evals && !riskQ.isPending);
  const loading = !failed && (!state || (!empty && !evals));
  const skeleton = loading;
  const retry = () => {
    if (snapshot) void policyQ.refetch();
    for (const q of [squadronQ, riskQ, overviewQ]) if (q.isError) void q.refetch();
  };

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

  const status = state?.agent?.approval;
  const suspended = !!policy && !!status && status.state !== "approved";
  const version = useMemo<VersionModel | null>(() => {
    if (!policy) return null;
    const agent = run.isSuccess
      ? run.data === policy.hash ? { text: W.agentReads(policy.version), old: false } : { text: W.agentReadsOlder, old: true }
      : run.isError ? { text: "Last agent run unavailable", old: true } : null;
    const approval = status && "signers" in status
      ? "Server reports " + status.validSignatures + " of " + status.threshold + " signatures"
      : "Primary signature verified. Threshold status unavailable.";
    return { version: policy.version, hash: policy.hash, signer: { label: memberLabel(snapshot, policy.signedBy), full: policy.signedBy }, agent, approval };
  }, [policy, snapshot, run.data, run.isSuccess, run.isError, status]);

  const available = canSign && member && session.wallet === key && session.state !== "off" &&
    session.state !== "unsupported" && session.state !== "disconnected" && service.pair.ok;
  const eligible = !!state && !!key && available && !failed && !loading && canReview(state, key, now);
  const canEdit = eligible && !pending;
  const editing = !!draft && canEdit && versionAtEdit.current === binding;
  const cancel = () => {
    setReview(null);
    setDraft(null);
    setShown(new Set());
  };
  useEffect(() => {
    if (draft && !editing || review && (!eligible || binding !== versionAtEdit.current)) {
      cancel();
      setToast("The policy, membership or connection changed. Review the latest version.");
    } else if (review && review.grant.fetcher !== grant?.fetcher) {
      setReview(null);
      setToast("Your sign-in ended. Sign in again to review this policy.");
    }
  }, [draft, editing, review, eligible, binding, grant?.fetcher]);
  const begin = () => {
    if (!canEdit) return;
    versionAtEdit.current = binding;
    setDraft(draftFrom(policy ? bodyOf(policy) : DEFAULT_POLICY));
    setShown(new Set());
  };
  const verdictOf = editing ? validateDraft(draft, policy ? bodyOf(policy) : null) : null;
  const touch = (id: string) => setShown(s => s.has(id) ? s : new Set(s).add(id));
  const press = () => {
    if (!state || !snapshot || !eligible) return;
    const body = pending ? bodyOf(pending.policy) : verdictOf?.body;
    if (!body) {
      const fields = Object.keys(verdictOf?.errors ?? {});
      setShown(new Set(fields));
      const first = fields[0];
      if (first) requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[data-testid="s23-field-' + first + '"]')?.focus());
      return;
    }
    if (!grant) {
      if (session.state === "idle") session.requestSignIn();
      return;
    }
    versionAtEdit.current = binding;
    setReview({ intent: { kind: pending ? "cosign" : "create", body, state, snapshot }, grant });
  };
  const signed = (result: PolicyResult) => {
    cancel();
    void queryClient.cancelQueries({ queryKey: policyQ.key });
    queryClient.setQueryData(policyQ.key, result.state);
    void queryClient.invalidateQueries({ queryKey: policyKey(multisig), refetchType: "none" });
    setToast("Policy v" + result.version + (result.active ? " is active" : " awaiting signatures"));
  };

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

  if (failed) {
    const problem = policyQ.error;
    const fallback = problem instanceof PolicyUnavailable ? (problem.notOffered ? W.notOffered : W.unavailable)
      : problem instanceof PolicyProblem ? problem.message : W.readError;
    return <div className="s23" data-testid="s23">
      <KitStyles />
      <header className="pl-head"><h1 className="os-t-title pl-title">{W.title}</h1></header>
      <ErrorRow onRetry={retry} fallback={fallback} />
      {!state && policyQ.data?.active && riskQ.data && snapshot ? (
        <Group title={"Last verified rules · v" + policyQ.data.active.version} testId="s23-previous">
          <ul className="os-card pl-rules">{policyRows(policyQ.data.active, []).map(row =>
            <RuleRowView key={row.key} row={{ ...row, state: "none" }} />)}</ul>
        </Group>
      ) : null}
      {state && pending ? <PendingCard pending={pending} active={state.active} now={now} wallet={key} suspended={suspended} /> : null}
      {policy && version ? <><VersionCard model={version} /><RuleComparison body={policy} previous={null} /></> : null}
    </div>;
  }

  const reviewButton = eligible ? (
    <Button small={desktop} tone="primary" onClick={press} testId="s23-sign" disabled={session.state !== "idle" && !grant}>
      {grant ? pending ? "Review v" + pending.policy.version : "Review policy" : "Sign in to review"}
    </Button>
  ) : null;
  const actions = editing ? (
    <>
      <Button small={desktop} onClick={cancel} testId="s23-cancel">{W.cancel}</Button>
      {reviewButton}
    </>
  ) : pending ? reviewButton : canEdit ? (
    <Button small={desktop} tone="primary" onClick={begin} testId="s23-edit">{empty ? W.create : W.edit}</Button>
  ) : null;
  const exportButton = policy && !editing ? (
    <Button small onClick={exportPolicy} testId="s23-export" disabled={loading}>{W.export}</Button>
  ) : null;
  const why = loading || editing || !snapshot ? null
    : !canSign ? { text: W.watchOnly, action: <Button small onClick={openIdentity} testId="s23-connect">{W.connect}</Button> }
    : !member ? { text: W.membersOnly }
    : session.state === "off" ? { text: memberUnavailable(session.reason) }
    : session.state === "unsupported" ? { text: W.noMessageSigning }
    : !service.pair.ok ? { text: "Choose two independent RPC providers in Settings to sign a policy." }
    : null;

  const dockStyle = { "--pl-lift": `${lift}px` } as CSSProperties;
  const showDock = !desktop && actions !== null && !skeleton;

  return (
    <div className="s23" data-testid="s23" data-mode={editing ? "edit" : "view"} ref={root} aria-busy={skeleton || undefined}>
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
      {suspended ? <ErrorRow onRetry={retry} fallback={status?.state === "waitingForSignatures"
        ? "This version is suspended. The current threshold requires a new policy."
        : "The server couldn’t confirm approval for this version. Refresh before signing."} /> : null}
      {state && pending ? <PendingCard pending={pending} active={state.active} now={now} wallet={key} suspended={suspended} /> : null}
      {pending ? <div className="pl-refresh">
        <Button small onClick={retry} testId="s23-refresh" disabled={policyQ.isFetching}>Refresh signatures</Button>
      </div> : null}
      {empty && !pending && !editing ? (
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

      {review && grant && grant.fetcher === review.grant.fetcher && identity.mode === "wallet" &&
        eligible && versionAtEdit.current === binding ? (
        <SignSheet
          intent={review.intent}
          grant={review.grant}
          host={service.host}
          walletName={identity.walletName}
          onClose={() => setReview(null)}
          onRefresh={() => { cancel(); retry(); }}
          onSigned={signed}
        />
      ) : null}
      {toast ? <Toast text={toast} onGone={() => setToast(null)} /> : null}
    </div>
  );
}
