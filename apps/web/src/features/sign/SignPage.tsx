/**
 * The page behind the sign sheet: the proposal as a flight strip and the actions open to the
 * connected key. Opening an action raises S11 over it; the proposal stays visible behind the scrim.
 * The strip and the actions read through the data hooks; the sheet reads both endpoints itself.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { captureReviewSigner } from "../../app/reviewSigner.ts";
import { useWallet } from "@solana/wallet-adapter-react";
import { isConfigRecord } from "@opensquadron/decode";
import { useReadRetry } from "../proposals/hooks.ts";
import { forgetSharedReads } from "@opensquadron/solana";
import type { Address, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import {
  age, Button, CountdownChip, FlightStrip, Formation, KitStyles, SettlementChip, SourceChip, Tag, ToneTag,
} from "@opensquadron/ui-web";
import { chainLocked, executionBlock, needsYou, stripState } from "../proposals/model.ts";
import { previousAgents } from "../../data/live/agentAuthority.ts";
import { errorMessage, explorerUrl, IdentityControl, navigate, useIdentity, useParams, useSettings } from "../../app/index.ts";
import { DataProviderRoot, useProposal, useSettlement, useSquadron } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { verifySigningNetwork } from "../../app/cluster.ts";
import { needsPriceAck } from "../intel/priceGate.ts";
import type { GrantReview } from "./authority.ts";
import { useAuthorityReview } from "./useAuthorityReview.tsx";
import { useSigningPrice } from "./useSigningPrice.ts";
import { sameSigningRisk } from "./swapMarket.ts";
import type { SigningGate } from "./swapMarket.ts";
import { unlockTime } from "../proposals/timing.ts";
import { hasUnknownInstruction, ACTION_SLUG, sameShown, needsAck, actionFromSlug, approveRunsNow, classifySignPageReads, reviewTerms, settlesByKeeper, severalOrders } from "./model.ts";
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
      <div className="sg-page" data-testid="sign-page" role="region" aria-label="Signing review">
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

function PageSkeleton({ paused = false }: { paused?: boolean }) {
  return (
    <>
      {!paused && <span className="os-sr" role="status">Loading signing review…</span>}
      <div className="sg-page" data-testid="sign-page" role="region" aria-label="Signing review" aria-busy={!paused || undefined}>
        {paused ? <StatusBlock wrap>Offline. Reconnect to load the signing review.</StatusBlock> : (
          <>
            <Skeleton kind="strip" />
            <div className="sg-dock">
              <Skeleton kind="block" />
            </div>
          </>
        )}
      </div>
    </>
  );
}

function kindWord(p: ProposalView): string {
  if (p.kind === "batch") return "Batch";
  if (p.kind === "config") return "Settings change";
  const kinds = new Set(p.actions.map((a) => a.kind));
  if (kinds.has("perp.close")) return "Close";
  if (kinds.has("perp.open") || kinds.has("perp.collateral")) return "Hedge";
  if (kinds.has("swap")) return "Swap";
  if (kinds.has("transfer")) return "Send";
  return "Proposal";
}

export function SigningStrip({ p, squadron, keyAddr, now, settlement }: { p: ProposalView; squadron?: SquadronSnapshot; keyAddr: Address | null; now: number; settlement?: ReturnType<typeof useSettlement>["data"] }) {
  const voters = squadron ? squadron.members.filter((m) => m.vote).length : p.threshold + p.rejectCutoff - 1;
  const agent = !isConfigRecord(p) && squadron?.members.find((m) => m.key === p.creator && m.kind === "agent");
  const terms = p.kind === "batch" ? null : reviewTerms(p.actions);
  const at = squadron ? unlockTime(p, squadron) : undefined;
  const personal = !!squadron && needsYou(p, squadron, { key: keyAddr, canSign: !!keyAddr }, now);
  const block = p.status === "approved" && squadron ? executionBlock(p, squadron) : undefined;
  let end: React.ReactNode;
  if (p.status === "executed") end = settlement && !severalOrders(p.actions) ? <SettlementChip settlement={settlement} /> : <ToneTag tone="pass">Executed</ToneTag>;
  else if (p.status === "rejected") end = <ToneTag tone="muted" glyph={null}>Rejected</ToneTag>;
  else if (p.status === "cancelled") end = <ToneTag tone="muted" glyph={null}>Cancelled</ToneTag>;
  else if (p.status === "draft") end = <ToneTag tone="muted" glyph={null}>Draft</ToneTag>;
  else if (block) end = <ToneTag tone="muted" glyph={null}>{block}</ToneTag>;
  else if (p.status === "approved" && at !== undefined && now < at) end = <CountdownChip executableAt={at} now={now} testId="sign-countdown" />;
  else if (p.status === "approved") end = <ToneTag tone="ink" glyph={null}>{at === undefined ? "Approved" : chainLocked(p) ? "Check unlock" : "Unlocked"}</ToneTag>;
  else end = <Formation voters={voters} threshold={p.threshold} approved={p.approved.length} rejected={p.rejected.length} yourTurn={personal && !hasUnknownInstruction(p)} />;
  return (
    <FlightStrip
      state={stripState(p, personal, now, squadron)}
      index={`#${p.index}`}
      kind={terms?.multiple ? "Multiple" : kindWord(p)}
      vault={p.vaultIndex !== undefined ? `Vault ${p.vaultIndex}` : undefined}
      agent={agent ? (agent.label ?? "Agent") : undefined}
      age={age(Math.max(0, now - p.statusAt))}
      title={terms?.title ?? "Review batch items"}
      amount={terms?.rows.length ? terms.rows.map(([label, value]) => (
        <span key={label} className="sg-term"><span className="os-t-caption">{label}</span> {value}</span>
      )) : undefined}
      checks={p.stale ? [<Tag key="stale" id="stale" />] : undefined}
      end={end}
      testId="sign-strip"
    />
  );
}

function Dock({ p, squadron, keyAddr, open, now }: { p: ProposalView; squadron?: SquadronSnapshot; keyAddr: Address | null; open: (a: SheetAction) => void; now: number }) {
  const { identity } = useIdentity();
  const { settings } = useSettings();
  if (identity.mode !== "wallet" || !keyAddr) {
    return (
      <div className="sg-dock" data-testid="sign-dock">
        <StatusBlock>Connect a wallet to vote</StatusBlock>
        <IdentityControl />
      </div>
    );
  }
  if (!p.read.match) return <StatusBlock wrap>Endpoints disagree. Nothing to sign.</StatusBlock>;
  const member = squadron?.members.find((m) => m.key === keyAddr);
  const voter = member?.vote ?? false;
  const executor = member?.execute ?? false;
  const go = (a: SheetAction) => () => open(a);
  if (p.kind === "batch") {
    if (p.status === "cancelled") return <StatusBlock wrap>Batch cancelled. Earlier items may have executed.</StatusBlock>;
    if (p.status === "executed") return <StatusBlock wrap>All batch items executed.</StatusBlock>;
    if (p.status === "rejected") return <StatusBlock wrap>Batch rejected.</StatusBlock>;
    if (p.status !== "active" && p.status !== "approved") return <StatusBlock wrap>Voting is closed.</StatusBlock>;
    if (!voter || member?.kind !== "human" ||
        previousAgents({ multisig: p.multisig, network: settings.network }).includes(keyAddr)) {
      return <StatusBlock wrap>Only a human voting member can reject or cancel this batch.</StatusBlock>;
    }
    if (p.status === "active" && p.stale) return <StatusBlock wrap>Settings changed. Voting is closed.</StatusBlock>;
    const cancel = p.status === "approved";
    if ((cancel ? p.cancelled : p.rejected).includes(keyAddr)) return <StatusBlock wrap>You already voted to {cancel ? "cancel" : "reject"}.</StatusBlock>;
    return <div className="sg-dock" data-testid="sign-dock">
      <Button tone="secondary" wide onClick={go(cancel ? "cancel" : "reject")} testId={cancel ? "sign-cancel" : "sign-reject"}>
        {cancel ? "Vote to cancel" : "Reject batch"}
      </Button>
    </div>;
  }
  if (p.status === "active") {
    if (p.stale) return <StatusBlock wrap>Settings changed. Voting is closed.</StatusBlock>;
    if (p.rejected.includes(keyAddr)) return <StatusBlock wrap>You voted to reject.</StatusBlock>;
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
          {hasUnknownInstruction(p) ? <StatusBlock wrap>Unknown instruction. Approval blocked.</StatusBlock> : runNow ? (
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
    const at = squadron ? unlockTime(p, squadron) : undefined;
    const blocked = p.stale && p.kind === "config" ? "Stale settings cannot execute."
      : hasUnknownInstruction(p) ? "Unknown instruction. Execution blocked."
      : at === undefined ? "Unlock time unverified." : null;
    return (
      <div className="sg-dock" data-testid="sign-dock">
        {blocked ? <StatusBlock wrap>{blocked}</StatusBlock> : at !== undefined && now < at ? (
          <StatusBlock>
            <CountdownChip executableAt={at} now={now} testId="sign-dock-countdown" />
          </StatusBlock>
        ) : executor && (chainLocked(p) || (squadron && executionBlock(p, squadron))) ? (
          <Button tone="secondary" wide onClick={go("execute")} testId="sign-recheck-execution">
            {chainLocked(p) ? "Check unlock" : "Check execution"}
          </Button>
        ) : executor ? (
          <Button tone="pass" wide onClick={go("execute")} testId="sign-execute">
            Execute
          </Button>
        ) : <StatusBlock wrap>Your key cannot execute.</StatusBlock>}
        {p.cancelled.includes(keyAddr) ? <StatusBlock wrap>You voted to cancel.</StatusBlock> : voter ? (
          <Button tone="secondary" wide onClick={go("cancel")} testId="sign-cancel">
            Vote to cancel
          </Button>
        ) : null}
      </div>
    );
  }
  if (p.status === "cancelled") return <StatusBlock>Cancelled. Nothing moved.</StatusBlock>;
  if (p.status === "rejected") return <StatusBlock>Rejected. Nothing moved.</StatusBlock>;
  return null;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function SignSummary({ view, squadron, keyAddr, behind, paused, updatedAt, settlement, open }: {
  view: ProposalView; squadron: SquadronSnapshot | undefined; keyAddr: Address | null; behind: boolean; paused: boolean;
  updatedAt: number; settlement: ReturnType<typeof useSettlement>["data"]; open: (a: SheetAction) => void;
}) {
  const at = squadron ? unlockTime(view, squadron) : undefined;
  const countingDown = view.status === "approved" && at !== undefined && Date.now() < at;
  const now = useNow(countingDown ? 1000 : 15_000);
  const old = behind || paused || now - updatedAt > FRESH_MS;
  return (
    <>
      {old ? (
        <div className="sg-dock__meta">
          <SourceChip reading={{ source: "chain", observedAt: updatedAt, stale: behind }} now={now} freshMs={FRESH_MS} testId="sign-age" />
        </div>
      ) : null}
      <SigningStrip p={view} squadron={squadron} keyAddr={keyAddr} now={now} settlement={settlement} />
      <Dock p={view} squadron={squadron} keyAddr={keyAddr} open={open} now={now} />
    </>
  );
}

function SignBody({ stack, multisig, index, action }: { stack: SignStack; multisig: string; index: string; action: SheetAction | null }) {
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
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    const schedule = () => {
      if (!alive || document.visibilityState !== "visible") return;
      clearTimeout(timer);
      timer = setTimeout(poll, 2000);
    };
    const poll = () => {
      if (!alive || inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      // Every poll reads the chain, never the previous poll's kept answer.
      forgetSharedReads();
      void Promise.resolve(refetchSettlement()).finally(() => {
        inFlight = false;
        schedule();
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") poll();
      else clearTimeout(timer);
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [settling, refetchSettlement]);

  const [agedOut, setAgedOut] = useState(() => Date.now() - proposal.dataUpdatedAt > FRESH_MS);
  useEffect(() => {
    const remaining = FRESH_MS - (Date.now() - proposal.dataUpdatedAt);
    if (remaining <= 0) {
      setAgedOut(true);
      return;
    }
    setAgedOut(false);
    const t = setTimeout(() => setAgedOut(true), remaining + 50);
    return () => clearTimeout(t);
  }, [proposal.dataUpdatedAt]);

  const base = basePath(multisig, index);
  const open = useCallback((a: SheetAction) => navigate(`${base}/${ACTION_SLUG[a]}`), [base]);
  const close = useCallback(() => navigate(base, { replace: true }), [base]);

  const paused = proposal.isPaused || squadron.isPaused;
  const retryFocus = useReadRetry(proposal.isFetching || squadron.isFetching || readState.kind === "loading");
  if (readState.kind === "notFound" || readState.kind === "error") {
    const err = (proposal.isError && !readState.proposalBehind ? proposal.error : squadron.error) as Error & { code?: string };
    if (readState.kind === "notFound") {
      return (
        <div className="sg-page" data-testid="sign-page" role="region" aria-label="Signing review" tabIndex={-1} ref={retryFocus.root}>
          <div className="sg-error" data-testid="sign-empty">
            <p className="sg-note os-t-body" role="status">{`No proposal #${index} in this squadron.`}</p>
            <p className="sg-note os-t-caption">Proposals appear here once a member proposes one.</p>
            <Button tone="secondary" wide onClick={() => { retryFocus.remember(); void proposal.refetch(); }}>
              Try again
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="sg-page" data-testid="sign-page" role="region" aria-label="Signing review" tabIndex={-1} ref={retryFocus.root}>
        <div className="sg-error" data-testid="sign-error">
          <StatusBlock glyph="bang" wrap>
            {err.message}
          </StatusBlock>
          <Button tone="secondary" wide onClick={() => { retryFocus.remember(); void Promise.all([proposal.refetch(), squadron.refetch()]); }}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  if (proposal.isPending || squadron.isPending || readState.kind === "loading") return <PageSkeleton paused={paused} />;
  const view = p!;
  const behind = readState.kind === "stale";
  const old = behind || paused || agedOut;
  return (
    <div className="sg-page" data-testid="sign-page" role="region" aria-label="Signing review" tabIndex={-1} ref={retryFocus.root}>
      {paused && <StatusBlock wrap>Offline. Showing the last signing review.</StatusBlock>}
      <SignSummary view={view} squadron={squadron.data} keyAddr={keyAddr} behind={behind} paused={paused} updatedAt={proposal.dataUpdatedAt} settlement={s} open={open} />
      <SheetHost stack={stack} multisig={multisig} index={index} action={action} projection={view} snapshot={squadron.data} earlier={old || proposal.isStale} settlement={s} onClose={close} />
    </div>
  );
}

function SheetHost({ stack, multisig, index, action, projection, snapshot, earlier, settlement, onClose }: {
  stack: SignStack; multisig: string; index: string; action: SheetAction | null; projection: ProposalView; snapshot: SquadronSnapshot | undefined; earlier: boolean;
  settlement: ReturnType<typeof useSettlement>["data"]; onClose: () => void;
}) {
  // Keep the last action while the sheet animates out.
  const [last, setLast] = useState<SheetAction | null>(action);
  useEffect(() => {
    if (action) setLast(action);
  }, [action]);
  const shown = action ?? last;
  if (!shown) return null;
  return <SheetFlow key={`${multisig}:${index}:${shown}:${action ? "open" : "closed"}`} stack={stack} multisig={multisig} index={index} action={shown} open={!!action} projection={projection} snapshot={snapshot} earlier={earlier} settlement={settlement} onClose={onClose} />;
}

// A deep link can open before the wallet connects. Bind the first connected
// session to this one action and keep its public key for checking receipts.
function useSheetSigner(open: boolean) {
  const { identity } = useIdentity();
  const { wallet, signTransaction } = useWallet();
  const mounted = useRef(false);
  const [review, setReview] = useState<{
    signer: { key: string; wallet: string };
    adapter: NonNullable<typeof wallet>["adapter"] | undefined;
    signing: ReturnType<typeof captureReviewSigner>;
  }>();
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (!open || review || identity.mode !== "wallet") return;
    setReview({
      signer: { key: identity.key, wallet: identity.walletName },
      adapter: wallet?.adapter,
      signing: captureReviewSigner(signTransaction, () => mounted.current),
    });
  }, [open, review, identity, wallet, signTransaction]);

  const adapter = review?.adapter;
  const signing = review?.signing;
  const ended = !!signing?.signTransaction && !signing.current();
  const sign = useMemo<SignTransaction | undefined>(() => {
    const request = signing?.signTransaction;
    if (!request || ended || (adapter && !("signTransaction" in adapter && typeof adapter.signTransaction === "function"))) return;
    return tx => {
      if (adapter && !("signTransaction" in adapter && typeof adapter.signTransaction === "function")) {
        return Promise.reject(new Error("This wallet cannot sign without sending."));
      }
      return request(tx);
    };
  }, [adapter, ended, signing]);
  return { signer: review?.signer ?? null, adapter, sign, ended, current: signing?.current };
}

function SheetFlow({ stack, multisig, index, action, open, projection, snapshot, earlier, settlement, onClose }: {
  stack: SignStack; multisig: string; index: string; action: SheetAction; open: boolean; projection: ProposalView; snapshot: SquadronSnapshot | undefined; earlier: boolean;
  settlement: ReturnType<typeof useSettlement>["data"]; onClose: () => void;
}) {
  const { settings, connection } = useSettings();
  const queries = useQueryClient();
  const { signer, adapter, sign, ended, current } = useSheetSigner(open);
  const guard = useRef<((read: SigningRead) => boolean) | null>(null);
  const grantGuard = useRef<GrantReview | null>(null);
  const swapGuard = useRef<((read: SigningRead) => Promise<boolean>) | null>(null);
  const recovery = useMemo(() => ({
    network: connection.network,
    verify: () => verifySigningNetwork(connection),
  }), [connection]);
  const { phase, confirm, retry, continueMemoryOnly } = useSignFlow({
    engine: open ? stack.engine : null,
    recovery,
    multisig,
    index,
    action,
    signer: signer?.key ?? null,
    signTransaction: sign,
    ...(current && { reviewCurrent: current }),
    beforeWallet: read => guard.current?.(read) ?? false,
    grantReview: read => grantGuard.current?.(read) ?? null,
    validateSwap: read => swapGuard.current?.(read) ?? Promise.resolve(false),
    onSettled: () => { forgetSharedReads(); void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] }); },
  });
  // Only a signing read may supply the trade being reviewed. Reject and cancel stay available.
  const positiveAction = action !== "reject" && action !== "cancel";
  const reviewRead = open && (phase.p === "ready" || phase.p === "wallet") ? phase.read : null;
  const authority = useAuthorityReview(multisig, action, reviewRead, snapshot, signer?.key ?? null, phase.p === "ready");
  const prices = useSigningPrice(multisig, positiveAction && reviewRead ? reviewRead.actions : [], positiveAction ? reviewRead?.swap : undefined);
  const [checkingPrice, setCheckingPrice] = useState(false);
  const [priceIssue, setPriceIssue] = useState<"expired" | "changed" | null>(null);
  const inProgress = useRef(false);
  const accepted = useRef<{ read: SigningRead; gate: SigningGate; acknowledged: boolean; scope: object; until: number } | null>(null);
  const warnings = JSON.stringify([projection.flags, projection.simulation?.verdict]);
  const scope = useMemo(() => ({}), [stack.engine, multisig, index, action, signer?.key, connection, sign, open, warnings, authority?.stamp]);
  const active = useRef<{ scope: object; read: SigningRead | null } | null>(null);
  useLayoutEffect(() => {
    active.current = { scope, read: reviewRead };
    grantGuard.current = (read) => {
      if (read.txKind === "batch") {
        return { known: (snapshot?.members ?? []).filter(m => m.kind === "agent").map(m => m.key), reviewed: false };
      }
      if (!authority) return null;
      const permit = accepted.current;
      return {
        known: authority.known,
        reviewed: !authority.problem && !!permit && permit.scope === scope && !!reviewRead &&
          sameShown(action, permit.read, read) && sameShown(action, permit.read, reviewRead) &&
          !!signer && adapter?.publicKey?.toBase58() === signer.key,
      };
    };
    swapGuard.current = async (read) => {
      const permit = accepted.current;
      if (!permit || !reviewRead?.swap || !read.swap || permit.scope !== scope ||
          !sameShown(action, permit.read, read) || !signer || adapter?.publicKey?.toBase58() !== signer.key) return false;
      const [updated] = await Promise.all([prices.refresh(read.swap), verifySigningNetwork(connection)]);
      return current?.() === true && active.current?.scope === scope && accepted.current === permit &&
        adapter.publicKey?.toBase58() === signer.key && sameSigningRisk(permit.gate, updated);
    };
    guard.current = (read) => {
      const permit = accepted.current;
      if (!current?.() || !permit || permit.scope !== scope || !reviewRead || !sameShown(action, permit.read, read)) return false;
      if (permit.read !== reviewRead && !sameShown(action, permit.read, reviewRead)) return false;
      if (Date.now() >= permit.until && phase.p !== "wallet") return false;
      if (!signer || adapter?.publicKey?.toBase58() !== signer.key) return false;
      const latest = prices.current();
      if (!sameSigningRisk(permit.gate, latest)) return false;
      return permit.acknowledged || (!needsPriceAck(latest) && !needsAck(action, read, projection));
    };
    return () => { active.current = null; guard.current = null; grantGuard.current = null; swapGuard.current = null; };
  });
  useEffect(() => { setPriceIssue(null); }, [reviewRead, scope]);

  async function confirmReviewed(acknowledged: boolean) {
    if (!current?.() || !reviewRead || phase.p !== "ready" || inProgress.current || authority?.problem || prices.gate.state === "pending" || prices.gate.blocked) return;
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
        if (!current?.() || active.current?.scope !== scope || active.current.read !== reviewRead) return;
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
      earlier={earlier}
      signer={signer}
      sessionEnded={ended}
      settlement={settlement}
      explorer={(kind, value) => explorerUrl(settings, kind, value)}
      authority={authority}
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
