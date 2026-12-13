/**
 * S23 Policy: the rules the treasury set for itself, whether each one holds right now, and which
 * ones the chain enforces.
 *
 * Reads through the data hooks (`useSquadron`, `useRisk`, `useOverview`, `usePrices`, `usePools`) and
 * `usePolicyState` (see protocol.ts). The rows, the summary and the version card render from the same parts
 * while loading, with their words hidden, so nothing moves when data arrives. Editing swaps each
 * value for a field in place and ends in a member's message signature (sign.tsx).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { UnixMs } from "@opensquadron/contracts";
import type { Policy as PolicyDoc, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { evaluate } from "@opensquadron/policy";
import { Button, KitStyles, clock } from "@opensquadron/ui-web";
import { useOverview, usePools, usePrices, useRisk, useSquadron } from "../../data/api/index.ts";
import { useIdentity, useParams } from "../../app/index.ts";
import { memberUnavailable, useMemberSession } from "../connect/MemberSessionProvider.tsx";
import { PolicyProblem, PolicyUnavailable } from "./client.ts";
import { displayAssets, heldAssets, priceLine } from "./assets.ts";
import type { Held } from "./assets.ts";
import { PendingCard, RuleComparison } from "./Agreement.tsx";
import { canReview, membership, reviewBinding } from "./authorize.ts";
import type { Grant, PolicyIntent, PolicyResult } from "./authorize.ts";
import { voter } from "./protocol.ts";
import { policyKey, usePolicyState, useRunHash, useService } from "./usePolicy.ts";
import type { Service } from "./usePolicy.ts";
import { DEFAULT_POLICY, bodyOf, breachCount, draftFrom, exportName, exportText, memberLabel, onChainRows, policyRows, validateDraft } from "./model.ts";
import type { Draft, RuleRow } from "./model.ts";
import { Attribution, ErrorRow, SetupLink, Group, PriceRow, RuleRowView, Summary, Toast, VersionCard, WhyNoEdit } from "./parts.tsx";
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

function AssetPrice({ held, price, now }: { held: Held; price: unknown; now: UnixMs }) {
  const pools = usePools({ mint: held.mint });
  const at = Math.max(now, Date.now());
  return <PriceRow now={at} line={priceLine(held, price, pools.isError ? [] : pools.data ?? [], at)} />;
}

function PricesUsed({ held, loading, pending, failed, now }: {
  held: Held[]; loading: boolean; pending: boolean; failed: boolean; now: UnixMs;
}) {
  const prices = usePrices({ mints: held.map((h) => h.mint) }, { enabled: held.length > 0 });
  const paused = held.length > 0 && prices.fetchStatus === "paused";
  const wait = loading || pending || (held.length > 0 && prices.isPending && !paused);
  return (
    <div className={wait ? "pl-prices is-skel" : "pl-prices"} data-testid="s23-prices">
      <h3 className="os-t-placard pl-prices__head">{W.pricesUsed}</h3>
      {wait && !loading ? <span className="os-sr" role="status">{W.loadingPrices}</span> : null}
      {(failed || paused) && !wait ? <p className="os-t-caption">{W.holdingsUnavailable}</p> : null}
      <ul className="pl-prices__list" aria-label={W.pricesUsed} aria-busy={(wait && !loading) || undefined}>
        {wait
          ? [0, 1].map((i) => (
              <li className="pl-price" key={i} aria-hidden="true">
                <span className="pl-price__head">
                  <span className="os-t-label pl-sk">&nbsp;</span>
                  <span className="os-t-body pl-sk">&nbsp;</span>
                  <span className="os-src pl-sk">&nbsp;</span>
                </span>
                <span className="pl-price__pool os-t-caption pl-sk">&nbsp;</span>
              </li>
            ))
          : held.map((h) => <AssetPrice key={h.mint} held={h} now={now}
              price={prices.data && Object.hasOwn(prices.data, h.mint) ? prices.data[h.mint] : h.fallback} />)}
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
  const paused = squadronQ.fetchStatus === "paused" || policyQ.fetchStatus === "paused" ||
    (!!policyQ.data?.active && riskQ.fetchStatus === "paused");
  const state = policyQ.isSuccess && !squadronQ.isError && !paused ? policyQ.data : undefined;
  const policy = state?.active ?? undefined;
  const pending = state?.pending;
  const key = identity.mode === "wallet" ? identity.key : null;
  const member = !!key && !!snapshot && voter(snapshot, key, state?.agent?.key);
  const grant: Grant | undefined = key && session.state === "active" && session.wallet === key &&
    session.expiresAt && session.expiresAt > now && session.fetcher
    ? { wallet: key, expiresAt: session.expiresAt, fetcher: session.fetcher } : undefined;
  const canReadRun = state?.agent?.key !== key && snapshot?.members.some(m => m.key === key && m.kind === "human");
  const run = useRunHash(service, multisig, state?.agent?.lastRunId, canReadRun ? grant : undefined);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [review, setReview] = useState<{ intent: PolicyIntent; grant: Grant } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // The clock updates every second. It must not restart the notice timer.
  const hideToast = useCallback(() => setToast(null), []);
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
  const failed = paused || policyQ.isError || squadronQ.isError || (!!policy && !evals && !riskQ.isPending);
  const loading = !failed && (!state || (!empty && !evals));
  const skeleton = loading;
  const retry = () => {
    // Retry replaces its button. Move focus before that change, never after an async read.
    if (failed) root.current?.querySelector("h1")?.focus();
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
  const held = useMemo(() => heldAssets(overviewQ.data?.balances ?? [], now), [overviewQ.data, now]);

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

  // Keep the status outside the busy region and the heading mounted through retries.
  const screen = (body: ReactNode, controls?: ReactNode) => <>
    {skeleton ? <span role="status" className="os-sr">{W.loading}</span> : null}
    <div className="s23" data-testid="s23" role="region" aria-label={W.title}
      data-mode={editing ? "edit" : "view"} ref={root} aria-busy={skeleton || undefined}>
      <KitStyles />
      <header className="pl-head">
        <h1 className="os-t-title pl-title" tabIndex={-1}>{W.title}</h1>
        {!failed && policy ? (
          <span className="pl-head__version os-t-mono" data-testid="s23-version">
            {W.versionShort(policy.version)}
          </span>
        ) : skeleton ? (
          <span className="pl-head__version os-t-mono pl-sk" aria-hidden="true">&nbsp;&nbsp;</span>
        ) : null}
        {controls}
      </header>
      {body}
    </div>
  </>;

  if (failed) {
    const problem = policyQ.error;
    const fallback = paused ? W.offline : problem instanceof PolicyUnavailable ? (problem.notOffered ? W.notOffered : W.unavailable)
      : problem instanceof PolicyProblem ? problem.message : W.readError;
    const setup = squadronQ.isError && !service.pair.ok ? "rpc"
      : policyQ.isError && !service.configured ? "server" : undefined;
    return screen(<>
      <ErrorRow onRetry={retry} fallback={fallback} setup={setup} />
      {!state && policyQ.data?.active && riskQ.data && snapshot ? (
        <Group title={"Last verified rules · v" + policyQ.data.active.version} testId="s23-previous">
          <ul className="os-card pl-rules">{policyRows(policyQ.data.active, []).map(row =>
            <RuleRowView key={row.key} row={{ ...row, state: "none" }} />)}</ul>
        </Group>
      ) : null}
      {state && pending ? <PendingCard pending={pending} active={state.active} now={now} wallet={key} suspended={suspended} /> : null}
      {policy && version ? <><VersionCard model={version} /><RuleComparison body={policy} previous={null} /></> : null}
    </>);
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
    : session.state === "off" ? { text: memberUnavailable(session.reason), action: <SetupLink topic="server" /> }
    : session.state === "unsupported" ? { text: W.noMessageSigning }
    : !service.pair.ok ? { text: "Choose two independent RPC providers in Settings to sign a policy.", action: <SetupLink topic="rpc" /> }
    : null;

  const dockStyle = { "--pl-lift": `${lift}px` } as CSSProperties;
  const showDock = !desktop && actions !== null && !skeleton;
  const notice = toast ? <Toast text={toast} onGone={hideToast} /> : null;

  return screen(<>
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
          <div className={skeleton ? "pl-grid is-skel" : "pl-grid"} aria-hidden={skeleton || undefined} inert={skeleton}>
            <div className="pl-main">
              <Group title={W.groupPolicy} testId="s23-group-policy">
                <ul className="os-card pl-rules">
                  {editing && draft ? (
                    <EditRows draft={draft} onChange={setDraft} errors={verdictOf?.errors ?? {}} shown={shown} onTouch={touch} />
                  ) : (
                    rows.map((r) => <RuleRowView key={r.key} row={r} changed={changed.has(r.key)} />)
                  )}
                </ul>
                <PricesUsed held={held} loading={skeleton} pending={overviewQ.isPending && overviewQ.fetchStatus !== "paused"}
                  failed={overviewQ.isError || overviewQ.fetchStatus === "paused"} now={now} />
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
          {notice}
        </div>
      ) : notice}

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
  </>, <div className="pl-head__actions">
    {exportButton}
    {desktop ? actions : null}
  </div>);
}
