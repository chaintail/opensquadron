/**
 * The page behind the sign sheet: the proposal as a flight strip and the actions open to the
 * connected key. Opening an action raises S11 over it; the proposal stays visible behind the scrim.
 * The strip and the actions read through the data hooks; the sheet reads both endpoints itself.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWallet } from "@solana/wallet-adapter-react";
import { forgetSharedReads } from "@opensquadron/solana";
import type { Address, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import {
  age, Button, CountdownChip, FlightStrip, Formation, KitStyles, SettlementChip, SourceChip, Tag, ToneTag,
} from "@opensquadron/ui-web";
import type { StripState } from "@opensquadron/ui-web";
import { errorMessage, explorerUrl, IdentityControl, navigate, useIdentity, useParams, useSettings } from "../../app/index.ts";
import { DataProviderRoot, useProposal, useSettlement, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { verifySigningNetwork } from "../../app/cluster.ts";
import { needsPriceAck } from "../intel/priceGate.ts";
import { useSigningPrice } from "./useSigningPrice.ts";
import { sameSigningRisk } from "./swapMarket.ts";
import type { SigningGate } from "./swapMarket.ts";
import { ACTION_SLUG, sameShown, needsAck, actionFromSlug, amountOf, approveRunsNow, classifySignPageReads, settlesByKeeper, summaryOf } from "./model.ts";
import type { SheetAction, SigningRead } from "./engine.ts";
import { SignStyles, Skeleton, StatusBlock } from "./parts.tsx";
import { SignSheet } from "./SignSheet.tsx";
import { loadSignStack } from "./stack.ts";
import type { SignStack } from "./stack.ts";
import { useSignFlow } from "./useSignFlow.ts";
import type { SignTransaction } from "./useSignFlow.ts";

/** Read-path data older than this shows its age in the review colour. */
const FRESH_MS = 60_000;
/** A paused price refresh must never carry a hold across a delayed reconnect. */
const PRICE_REVIEW_MS = 15_000;

export function basePath(multisig: string, index: string): string {
  return `/s/${multisig}/proposals/${index}/sign`;
}

function useStack(): { stack: SignStack | null; error: string | null; retry: () => void } {
  const { pair } = useSettings();
  const ends = pair.ok ? pair.pair : null;
  const key = ends ? `${ends[0]}|${ends[1]}` : "";
  const [state, setState] = useState<{ key: string; stack: SignStack | null; error: string | null }>({ key: "", stack: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    loadSignStack(ends).then(
      (stack) => alive && setState({ key, stack, error: null }),
      (e: unknown) => alive && setState({ key, stack: null, error: errorMessage(e) }),
    );
    return () => {
      alive = false;
    };
    // `ends` is read through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  return { stack: state.key === key ? state.stack : null, error: state.key === key ? state.error : null, retry: () => setAttempt((n) => n + 1) };
}

export function SignScreen() {
  const params = useParams();
  const multisig = params.multisig ?? "";
  const index = params.index ?? "";
  const { stack, error, retry } = useStack();
  const relocated = stack?.relocate && stack.relocate.from === multisig ? stack.relocate.to : null;
  useEffect(() => {
    if (relocated) navigate(`${basePath(relocated, index)}${params.verb ? `/${params.verb}` : ""}`, { replace: true });
  }, [relocated, index, params.verb]);

  let content: React.ReactNode;
  if (error) {
    content = (
      <div className="sg-page" data-testid="sign-page">
        <div className="sg-error">
          <StatusBlock glyph="bang" wrap>
            {error}
          </StatusBlock>
          <Button tone="secondary" wide onClick={retry}>
            Try again
          </Button>
        </div>
      </div>
    );
  } else if (!stack || relocated) {
    content = <PageSkeleton />;
  } else {
    const body = <SignBody stack={stack} multisig={multisig} index={index} action={actionFromSlug(params.verb)} />;
    content = stack.provider ? <DataProviderRoot provider={stack.provider}>{body}</DataProviderRoot> : body;
  }
  return (
    <>
      <KitStyles />
      <SignStyles />
      {content}
    </>
  );
}

function PageSkeleton() {
  return (
    <div className="sg-page" data-testid="sign-page" aria-busy="true">
      <Skeleton kind="strip" />
      <div className="sg-dock">
        <Skeleton kind="block" />
      </div>
    </div>
  );
}

function kindWord(p: ProposalView): string {
  if (p.kind === "config") return "Settings change";
  const kinds = new Set(p.actions.map((a) => a.kind));
  if (kinds.has("perp.close")) return "Close";
  if (kinds.has("perp.open") || kinds.has("perp.collateral")) return "Hedge";
  if (kinds.has("swap")) return "Swap";
  if (kinds.has("transfer")) return "Send";
  return "Proposal";
}

function stripState(p: ProposalView, key: Address | null, now: number): StripState {
  if (p.status === "executed") return "executed";
  if (p.status === "rejected" || p.status === "cancelled") return "rejected";
  if (p.flags.some((f) => f.severity === "danger") || p.simulation?.verdict === "contradicted") return "flagged";
  if (p.status === "approved") return p.executableAt !== undefined && now >= p.executableAt ? "ready" : "waiting";
  if (key && !p.approved.includes(key) && !p.rejected.includes(key)) return "you";
  return "waiting";
}

function Strip({ p, squadron, keyAddr, now, settlement }: { p: ProposalView; squadron?: SquadronSnapshot; keyAddr: Address | null; now: number; settlement?: ReturnType<typeof useSettlement>["data"] }) {
  const voters = squadron ? squadron.members.filter((m) => m.vote).length : p.threshold + p.rejectCutoff - 1;
  const agent = squadron?.members.find((m) => m.key === p.creator && m.kind === "agent");
  const amount = amountOf(p.actions);
  let end: React.ReactNode;
  if (p.status === "executed") end = settlement ? <SettlementChip settlement={settlement} /> : <ToneTag tone="pass">Executed</ToneTag>;
  else if (p.status === "rejected") end = <Formation voters={voters} threshold={p.threshold} approved={p.approved.length} rejected={p.rejected.length} isRejected />;
  else if (p.status === "cancelled") end = <ToneTag tone="muted" glyph={null}>Cancelled</ToneTag>;
  else if (p.status === "approved" && p.executableAt !== undefined) end = <CountdownChip executableAt={p.executableAt} testId="sign-countdown" />;
  else end = <Formation voters={voters} threshold={p.threshold} approved={p.approved.length} rejected={p.rejected.length} yourTurn={!!keyAddr && !p.approved.includes(keyAddr) && !p.rejected.includes(keyAddr) && p.status === "active"} />;
  return (
    <FlightStrip
      state={stripState(p, keyAddr, now)}
      index={`#${p.index}`}
      kind={kindWord(p)}
      vault={p.vaultIndex !== undefined ? `Vault ${p.vaultIndex}` : undefined}
      agent={agent ? (agent.label ?? "Agent") : undefined}
      age={age(Math.max(0, now - p.statusAt))}
      title={summaryOf(p.actions)}
      amount={amount ?? undefined}
      checks={p.stale ? [<Tag key="stale" id="stale" />] : undefined}
      end={end}
      testId="sign-strip"
    />
  );
}

function Dock({ p, squadron, keyAddr, open, now }: { p: ProposalView; squadron?: SquadronSnapshot; keyAddr: Address | null; open: (a: SheetAction) => void; now: number }) {
  const { identity } = useIdentity();
  if (identity.mode !== "wallet" || !keyAddr) {
    return (
      <div className="sg-dock" data-testid="sign-dock">
        <StatusBlock>Connect a wallet to vote</StatusBlock>
        <IdentityControl />
      </div>
    );
  }
  const member = squadron?.members.find((m) => m.key === keyAddr);
  const voter = member?.vote ?? false;
  const executor = member?.execute ?? false;
  const go = (a: SheetAction) => () => open(a);
  if (p.status === "active") {
    if (!voter) return <StatusBlock wrap>Your key cannot vote on this squadron. Nothing to sign.</StatusBlock>;
    if (p.approved.includes(keyAddr)) {
      const more = Math.max(0, p.threshold - p.approved.length);
      return <StatusBlock wrap>{`You approved. Waiting on ${more} more.`}</StatusBlock>;
    }
    const runNow = squadron ? approveRunsNow({ timeLockSec: squadron.timeLockSec, approved: p.approved, threshold: p.threshold, executors: squadron.members.filter((m) => m.execute).map((m) => m.key) }, keyAddr) : false;
    return (
      <div className="sg-dock" data-testid="sign-dock">
        <div className="sg-dock__row">
          <Button tone="secondary" onClick={go("reject")} testId="sign-reject">
            Reject
          </Button>
          {runNow ? (
            <Button tone="primary" onClick={go("approveAndExecute")} testId="sign-approve-execute">
              Approve and execute
            </Button>
          ) : (
            <Button tone="primary" onClick={go("approve")} testId="sign-approve">
              Approve
            </Button>
          )}
        </div>
      </div>
    );
  }
  if (p.status === "approved") {
    const locked = p.executableAt !== undefined && now < p.executableAt;
    return (
      <div className="sg-dock" data-testid="sign-dock">
        {locked ? (
          <StatusBlock>
            <CountdownChip executableAt={p.executableAt!} testId="sign-dock-countdown" />
          </StatusBlock>
        ) : executor ? (
          <Button tone="pass" wide onClick={go("execute")} testId="sign-execute">
            Execute
          </Button>
        ) : null}
        {voter ? (
          <Button tone="secondary" wide onClick={go("cancel")} testId="sign-cancel">
            Cancel
          </Button>
        ) : null}
      </div>
    );
  }
  if (p.status === "rejected" || p.status === "cancelled") return <StatusBlock>Rejected. Nothing moved.</StatusBlock>;
  return null;
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function SignBody({ stack, multisig, index, action }: { stack: SignStack; multisig: string; index: string; action: SheetAction | null }) {
  const now = useNow();
  const { identity } = useIdentity();
  const keyAddr = identity.mode === "wallet" ? identity.key : null;
  const squadron = useSquadron({ multisig });
  const proposal = useProposal({ multisig, index });
  const p = proposal.data;
  const keeper = !!p && p.status === "executed" && settlesByKeeper(p.actions);
  const settlement = useSettlement({ multisig, index }, { enabled: keeper });
  const s = settlement.data;
  const settling = keeper && (!s || s.state === "pending" || s.state === "refundPending");
  const { refetch: refetchSettlement } = settlement;
  const { refetch: refetchProposal } = proposal;
  const { refetch: refetchSquadron } = squadron;
  const readState = classifySignPageReads({
    hasProposal: Boolean(p),
    hasSquadron: Boolean(squadron.data),
    proposalError: proposal.isError ? proposal.error : null,
    squadronError: squadron.isError ? squadron.error : null,
  });
  const recheckBehind = useCallback(async () => {
    await Promise.all([
      readState.proposalBehind ? refetchProposal() : Promise.resolve(),
      readState.squadronBehind ? refetchSquadron() : Promise.resolve(),
    ]);
  }, [readState.proposalBehind, readState.squadronBehind, refetchProposal, refetchSquadron]);
  useBehindRecheck(readState.autoRecheck, recheckBehind);
  // The strip and the actions follow the chain while the page is open.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refetchProposal();
    }, 15_000);
    return () => clearInterval(t);
  }, [refetchProposal]);
  useEffect(() => {
    if (!settling) return;
    // Every poll reads the chain, never the previous poll's kept answer.
    const t = setInterval(() => { forgetSharedReads(); void refetchSettlement(); }, 2000);
    return () => clearInterval(t);
  }, [settling, refetchSettlement]);

  const base = basePath(multisig, index);
  const open = useCallback((a: SheetAction) => navigate(`${base}/${ACTION_SLUG[a]}`), [base]);
  const close = useCallback(() => navigate(base, { replace: true }), [base]);

  if (proposal.isPending || squadron.isPending || readState.kind === "loading") return <PageSkeleton />;
  if (readState.kind === "notFound" || readState.kind === "error") {
    const err = (proposal.isError && !readState.proposalBehind ? proposal.error : squadron.error) as Error & { code?: string };
    if (readState.kind === "notFound") {
      return (
        <div className="sg-page" data-testid="sign-page">
          <div className="sg-error" data-testid="sign-empty">
            <p className="sg-note os-t-body">{`No proposal #${index} in this squadron.`}</p>
            <p className="sg-note os-t-caption">Proposals appear here once a member proposes one.</p>
            <Button tone="secondary" wide onClick={() => void proposal.refetch()}>
              Try again
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="sg-page" data-testid="sign-page">
        <div className="sg-error" data-testid="sign-error">
          <StatusBlock glyph="bang" wrap>
            {err.message}
          </StatusBlock>
          <Button tone="secondary" wide onClick={() => void Promise.all([proposal.refetch(), squadron.refetch()])}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  const view = p!;
  const behind = readState.kind === "stale";
  const old = behind || now - proposal.dataUpdatedAt > FRESH_MS;
  return (
    <div className="sg-page" data-testid="sign-page">
      {old ? (
        <div className="sg-dock__meta">
          <SourceChip reading={{ source: "chain", observedAt: proposal.dataUpdatedAt, stale: behind }} now={now} freshMs={FRESH_MS} testId="sign-age" />
        </div>
      ) : null}
      <Strip p={view} squadron={squadron.data} keyAddr={keyAddr} now={now} settlement={s} />
      <Dock p={view} squadron={squadron.data} keyAddr={keyAddr} open={open} now={now} />
      <SheetHost stack={stack} multisig={multisig} index={index} action={action} projection={view} settlement={s} onClose={close} />
    </div>
  );
}

function SheetHost({ stack, multisig, index, action, projection, settlement, onClose }: {
  stack: SignStack; multisig: string; index: string; action: SheetAction | null; projection: ProposalView;
  settlement: ReturnType<typeof useSettlement>["data"]; onClose: () => void;
}) {
  // Keep the last action while the sheet animates out.
  const [last, setLast] = useState<SheetAction | null>(action);
  useEffect(() => {
    if (action) setLast(action);
  }, [action]);
  const shown = action ?? last;
  if (!shown) return null;
  return <SheetFlow key={`${shown}:${action ? "open" : "closed"}`} stack={stack} multisig={multisig} index={index} action={shown} open={!!action} projection={projection} settlement={settlement} onClose={onClose} />;
}

function SheetFlow({ stack, multisig, index, action, open, projection, settlement, onClose }: {
  stack: SignStack; multisig: string; index: string; action: SheetAction; open: boolean; projection: ProposalView;
  settlement: ReturnType<typeof useSettlement>["data"]; onClose: () => void;
}) {
  const { identity } = useIdentity();
  const { signTransaction, wallet } = useWallet();
  const { settings } = useSettings();
  const queries = useQueryClient();
  const signer = identity.mode === "wallet" ? { key: identity.key, wallet: identity.walletName } : null;
  const adapter = wallet?.adapter;
  const hasSignOnly = Boolean(
    signTransaction && (!adapter || ("signTransaction" in adapter && typeof adapter.signTransaction === "function")),
  );
  const sign = useMemo<SignTransaction | undefined>(
    () =>
      hasSignOnly && signTransaction
        ? (tx) => {
            if (adapter && !("signTransaction" in adapter && typeof adapter.signTransaction === "function")) {
              return Promise.reject(new Error("This wallet cannot sign without sending."));
            }
            return signTransaction(tx);
          }
        : undefined,
    [hasSignOnly, signTransaction, adapter],
  );
  const guard = useRef<((read: SigningRead) => boolean) | null>(null);
  const swapGuard = useRef<((read: SigningRead) => Promise<boolean>) | null>(null);
  const { phase, confirm, retry, continueMemoryOnly } = useSignFlow({
    engine: open ? stack.engine : null,
    multisig,
    index,
    action,
    signer: signer?.key ?? null,
    signTransaction: sign,
    beforeWallet: read => guard.current?.(read) ?? false,
    validateSwap: read => swapGuard.current?.(read) ?? Promise.resolve(false),
    onSettled: () => { forgetSharedReads(); void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] }); },
  });
  // Only a signing read may supply the trade being reviewed. Reject and cancel stay available.
  const positiveAction = action !== "reject" && action !== "cancel";
  const reviewRead = open && (phase.p === "ready" || phase.p === "wallet" && positiveAction && phase.read.swap) ? phase.read : null;
  const prices = useSigningPrice(multisig, positiveAction && reviewRead ? reviewRead.actions : [], positiveAction ? reviewRead?.swap : undefined);
  const [checkingPrice, setCheckingPrice] = useState(false);
  const [priceIssue, setPriceIssue] = useState<"expired" | "changed" | null>(null);
  const inProgress = useRef(false);
  const accepted = useRef<{ read: SigningRead; gate: SigningGate; acknowledged: boolean; scope: object; until: number } | null>(null);
  const warnings = JSON.stringify([projection.flags, projection.simulation?.verdict]);
  const scope = useMemo(() => ({}), [stack.engine, multisig, index, action, signer?.key, settings, sign, open, warnings]);
  const active = useRef<{ scope: object; read: SigningRead | null } | null>(null);
  useLayoutEffect(() => {
    active.current = { scope, read: reviewRead };
    swapGuard.current = async (read) => {
      const permit = accepted.current;
      if (!permit || !reviewRead?.swap || !read.swap || permit.scope !== scope ||
          !sameShown(action, permit.read, read) || !signer || adapter?.publicKey?.toBase58() !== signer.key) return false;
      const [updated] = await Promise.all([prices.refresh(read.swap), verifySigningNetwork(settings)]);
      return active.current?.scope === scope && accepted.current === permit &&
        adapter.publicKey?.toBase58() === signer.key && sameSigningRisk(permit.gate, updated);
    };
    guard.current = (read) => {
      const permit = accepted.current;
      if (!permit || permit.scope !== scope || !reviewRead || !sameShown(action, permit.read, read)) return false;
      if (permit.read !== reviewRead && !(reviewRead.swap && sameShown(action, permit.read, reviewRead))) return false;
      if (Date.now() >= permit.until && phase.p !== "wallet") return false;
      if (read.swap && positiveAction && (!signer || adapter?.publicKey?.toBase58() !== signer.key)) return false;
      const latest = prices.current();
      if (!sameSigningRisk(permit.gate, latest)) return false;
      return permit.acknowledged || (!needsPriceAck(latest) && !needsAck(action, read, projection));
    };
    return () => { active.current = null; guard.current = null; swapGuard.current = null; };
  });
  useEffect(() => { setPriceIssue(null); }, [reviewRead, scope]);

  async function confirmReviewed(acknowledged: boolean) {
    if (!reviewRead || phase.p !== "ready" || inProgress.current || prices.gate.state === "pending" || prices.gate.blocked) return;
    if ((needsPriceAck(prices.gate) || needsAck(action, reviewRead, projection)) && !acknowledged) return;
    inProgress.current = true;
    const until = prices.gate.state === "none" ? Infinity : Date.now() + PRICE_REVIEW_MS;
    try {
      if (prices.gate.state !== "none" && !reviewRead.swap) {
        setPriceIssue(null);
        setCheckingPrice(true);
        // The query is shared with other readers. Expire this hold without cancelling their request.
        let timer: number | undefined;
        const expired = new Promise<null>(resolve => {
          timer = window.setTimeout(() => resolve(null), PRICE_REVIEW_MS);
        });
        const refreshed = await Promise.race([prices.refresh(), expired]).catch(() => null)
          .finally(() => window.clearTimeout(timer));
        if (active.current?.scope !== scope || active.current.read !== reviewRead) return;
        if (!refreshed || Date.now() >= until) {
          setPriceIssue("expired");
          return;
        }
        if (!sameSigningRisk(prices.gate, refreshed)) {
          setPriceIssue("changed");
          return;
        }
      }
      if (reviewRead.swap && positiveAction) setCheckingPrice(true);
      accepted.current = { read: reviewRead, gate: prices.gate, acknowledged, scope, until };
      await confirm();
    } finally {
      accepted.current = null;
      inProgress.current = false;
      if (active.current) setCheckingPrice(false);
    }
  }

  return (
    <SignSheet
      open={open}
      action={action}
      index={index}
      phase={phase}
      projection={projection}
      signer={signer}
      settlement={settlement}
      explorer={(kind, value) => explorerUrl(settings, kind, value)}
      price={prices.gate}
      onRecheckPrice={() => { void prices.refresh().catch(() => undefined); }}
      checkingPrice={checkingPrice}
      priceIssue={priceIssue ?? (phase.p === "ready" && phase.priceChanged ? "changed" : null)}
      onConfirm={(acknowledged) => void confirmReviewed(acknowledged)}
      onRetry={retry}
      onContinueMemoryOnly={continueMemoryOnly}
      onClose={onClose}
      connect={<IdentityControl />}
    />
  );
}
