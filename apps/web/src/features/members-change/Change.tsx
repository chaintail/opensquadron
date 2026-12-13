/**
 * S12 changes: propose a change to who holds power in a squadron. The person picks what to change,
 * fills the form, reads each action with its before and after (and, for a removal, the spending
 * limits that name the key and the approved proposals that stay), then holds to create the proposal.
 *
 * Reads through the data hooks for names and proposals, and through the device's two endpoints for
 * the squadron and its spending limits, which is what the proposal is built from (engine.ts).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { describeConfigActions, configProposalFlags } from "@opensquadron/decode";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import { Button, IconButton, KitStyles, NBSP, shortKey } from "@opensquadron/ui-web";
import { Glyph } from "@opensquadron/ui-web";
import { useDecisionProposals, useProposals, useSquadron } from "../../data/api/index.ts";
import { useAgentRoles } from "../../data/live/useAgentRoles.ts";
import { useGrantReview } from "./GrantReview.tsx";
import { authorityKeys } from "../../data/live/agentAuthority.ts";
import { navigate, ReadErrorText, readWait, useIdentity, useLocation, useParams, useSettings } from "../../app/index.ts";
import { ErrorRow, oldRead, useNow } from "../members/shared.tsx";
import { W } from "../members/words.ts";
import { BeforeAfter, RemoveChecks, Skel } from "./Checks.tsx";
import { CreateSheet } from "./CreateSheet.tsx";
import { ImpactPanel } from "./ImpactPanel.tsx";
import { impactOf, ruleOf } from "./impact.ts";
import { useDevice, useDeviceRead } from "./device.ts";
import type { Known } from "./engine.ts";
import { readSubmission } from "../send/receipt.ts";
import { configReceiptKey, ReceiptStatus } from "./ReceiptStatus.tsx";
import { AddForm, KindPicker, RemoveForm, RentForm, ThresholdForm, TimeLockForm } from "./Forms.tsx";
import { KINDS, approvedStaying, buildActions, emptyDraft, labeller, limitsNaming, makesStale, openCount, withCleanup } from "./model.ts";
import type { Draft, Kind } from "./model.ts";
import { C } from "./words.ts";
import "./members-change.css";

export function Change() {
  const { multisig = "" } = useParams();
  const { search } = useLocation();
  const kind = KINDS.find((k) => k === new URLSearchParams(search).get("edit")) ?? "add";
  const { identity } = useIdentity();
  const { settings } = useSettings();
  return <ChangeForm key={JSON.stringify([multisig, kind, settings.network, identity.mode, identity.mode === "wallet" ? identity.key : null])} multisig={multisig} kind={kind} />;
}

function ChangeForm({ multisig, kind }: { multisig: string; kind: Kind }) {
  const { identity } = useIdentity();
  const key = identity.mode === "wallet" ? identity.key : null;
  const squadron = useSquadron({ multisig });
  // Impact estimates compare the number of checked indexes with the full sequence.
  const needsSequence = kind === "timelock" || kind === "threshold";
  const decisions = useDecisionProposals({ multisig }, { enabled: !needsSequence });
  const sequence = useProposals({ multisig }, { enabled: needsSequence });
  const proposals = needsSequence ? sequence : decisions;
  const now = Math.max(useNow(5_000), Date.now());
  const roles = useAgentRoles(multisig, squadron.data);
  const hook = roles.snapshot;

  const known = useMemo<Known>(
    () => ({ agentKeys: roles.known, vaultIndexes: hook?.vaults.map((v) => v.index) ?? [0] }),
    [hook, roles.known],
  );
  const deviceState = useDevice({ multisig, snapshot: hook, key });
  const device = deviceState.status === "ready" ? deviceState.device : null;
  const chain = useDeviceRead(device, known);
  // The chain's own reading wins over the read path whenever the device has it.
  const read = chain.state.status === "ready";
  const snapshot: SquadronSnapshot | undefined = read && chain.state.status === "ready" ? chain.state.snapshot : hook;

  const labels = useMemo(() => new Map<Address, string>((hook?.members ?? []).flatMap((m) => (m.label ? [[m.key, m.label] as const] : []))), [hook]);
  const nameOf = useMemo(() => labeller(labels), [labels]);

  const [draft, setDraft] = useState<Draft>(() => emptyDraft(kind));
  const patch = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const [signing, setSigning] = useState<null | { approve: boolean }>(null);
  const { settings } = useSettings();
  const receiptKey = key ? configReceiptKey(settings.network, multisig, key) : null;
  const [recovery, setRecovery] = useState(() => receiptKey ? readSubmission(receiptKey) : null);
  const [lastFailed, setLastFailed] = useState(false);
  const refresh = useCallback(() => {
    setRecovery(receiptKey ? readSubmission(receiptKey) : null);
    setLastFailed(false);
  }, [receiptKey]);
  useLayoutEffect(() => { setSigning(null); }, [settings.rpcPrimary, settings.rpcSecondary, settings.serverUrl]);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === receiptKey || event.key === null) {
        setSigning(null);
        refresh();
      }
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [refresh, receiptKey]);

  const built = snapshot ? buildActions(draft, snapshot) : ({ ok: false, message: null } as const);
  const entered = built.ok ? built.actions : [];
  const shown = snapshot && built.ok ? withCleanup(entered, snapshot) : [];
  const described = snapshot && shown.length > 0 ? describeConfigActions(shown, snapshot) : [];
  const message = built.ok ? null : built.message;

  const me = snapshot?.members.find((m) => m.key === key);
  const loading = squadron.isPending;
  const readProblem = readWait(squadron);
  const proposalProblem = readWait(proposals);
  const failure = readProblem.failed ? readProblem : proposalProblem;
  const disagree = !!proposals.data?.some((p) => !p.read.match);
  const failed = disagree || failure.failed || (squadron.data !== undefined && !hook) || !!proposals.data?.some((p) => p.multisig !== multisig);
  const old = !!hook && !!proposals.data && [squadron.dataUpdatedAt, proposals.dataUpdatedAt]
    .some((at) => !Number.isSafeInteger(at) || at > now || oldRead(at, now));
  const complete = !failed && !old && !!hook && !!proposals.data;
  const leaving: Address | null = draft.kind === "remove" ? draft.removeKey : null;
  const flags = key && snapshot && shown.length > 0 ? configProposalFlags(key, snapshot) : [];

  const grants = useGrantReview(roles, authorityKeys(shown), key);
  const stop: string | null =
    identity.mode === "watch" ? C.watchOnly
    : identity.mode === "none" ? C.walletNeeded
    : snapshot && (me?.initiate !== true || me.kind !== "human") ? C.cannotPropose
    : (snapshot?.configAuthority ?? hook?.configAuthority ?? null) !== null ? C.authoritySet
    : deviceState.status === "needsPair" ? C.needPair
    : disagree || chain.state.status === "mismatch" ? C.endpointsDisagree
    : chain.state.status === "error" ? C.loadFailed
    : grants.problem;

  const ready = complete && built.ok && shown.length > 0 && read && stop === null && device !== null && key !== null;
  const disabled = loading || failed || !snapshot;
  const rule = ruleOf(shown);
  // Advisory only. The proposal builder and the independent signing checks never consume these estimates.
  const evidence = complete && chain.state.status !== "error" && chain.state.status !== "mismatch";
  const impact = rule && snapshot ? impactOf(rule, snapshot, evidence ? hook : undefined, proposals.data, now) : null;

  const retry = () => {
    void squadron.refetch();
    void proposals.refetch();
    chain.again();
  };
  const back = () => navigate(`/s/${encodeURIComponent(multisig)}/members`);
  const walletName = identity.mode === "wallet" ? identity.walletName : "";

  return (
    <div className="wc" data-testid="wc" data-state={failed ? "error" : loading ? "loading" : "ready"}>
      <KitStyles />
      <header className="wc-head">
        <IconButton glyph="back" label={C.back} onClick={back} className="wc-back" />
        <div className="wc-head__text">
          <h1 className="os-t-heading wc-title">Members and settings</h1>
          <p className={loading ? "os-t-caption wc-line wc-sk" : "os-t-caption wc-line"} data-testid="wc-slot">
            {snapshot ? W.readAt(snapshot.slot) : loading ? "Reading settings…" : "Settings unavailable"}
          </p>
        </div>
      </header>

      {failed || old ? (
        <ErrorRow message={disagree ? C.endpointsDisagree : old && !failed ? "Refresh members and proposals to confirm the effects." : "Could not refresh members and proposals."}
          error={failure.error} retrying={failure.retrying} onRetry={retry} testId="wc-error" />
      ) : null}

      <div className="wc-cols">
        <section className="wc-form os-card" aria-label={C.title} aria-busy={loading}>
          <KindPicker value={draft.kind} onChange={(k: Kind) => patch({ kind: k })} />
          {snapshot ? (
            <>
              {draft.kind === "add" ? <AddForm draft={draft} patch={patch} message={message} disabled={disabled} /> : null}
              {draft.kind === "remove" ? <RemoveForm draft={draft} patch={patch} snapshot={snapshot} nameOf={nameOf} message={message} disabled={disabled} /> : null}
              {draft.kind === "threshold" ? <ThresholdForm draft={draft} patch={patch} snapshot={snapshot} message={message} disabled={disabled} /> : null}
              {draft.kind === "timelock" ? <TimeLockForm draft={draft} patch={patch} snapshot={snapshot} message={message} disabled={disabled} /> : null}
              {draft.kind === "rent" ? <RentForm draft={draft} patch={patch} snapshot={snapshot} message={message} disabled={disabled} /> : null}
            </>
          ) : (
            <div className="wc-field" aria-hidden>
              <Skel wide />
              <Skel wide />
            </div>
          )}
        </section>

        <div className="wc-side">
          <BeforeAfter actions={described} nameOf={nameOf} loading={loading} />
          {snapshot && rule && impact ? (
            <ImpactPanel rule={rule} snapshot={snapshot} impact={impact} route={multisig}
              refresh={evidence && !proposals.isFetching && !squadron.isFetching ? retry : undefined} />
          ) : null}
          {snapshot && leaving && complete && proposals.data ? (
            <RemoveChecks limits={limitsNaming(snapshot, leaving)} approved={approvedStaying(proposals.data, leaving)} proposals={proposals.data} nameOf={nameOf} leaving={leaving} />
          ) : null}
          {shown.length > 0 && makesStale(shown) && complete && proposals.data ? (
            <p className="wc-note wc-note--review os-t-caption" data-testid="wc-stale">
              <Glyph name="clock" />
              {C.stale(openCount(proposals.data))}
            </p>
          ) : null}
          {flags.length > 0 ? (
            <p className="wc-note wc-note--stop os-t-caption" role="alert" data-testid="wc-agent-flag">
              <Glyph name="bang" />
              {C.agentFlag}
            </p>
          ) : null}
          <div className="wc-actions-bar">
            {lastFailed ? <p role="status">The previous change failed or expired. Review the current settings before trying again.</p> : null}
            {recovery?.kind === "pending" && key && receiptKey ? (
              <ReceiptStatus key={JSON.stringify(recovery.receipt)} receipt={recovery.receipt} receiptKey={receiptKey}
                device={device} creator={key} multisig={multisig} refresh={refresh}
                failed={() => { refresh(); setLastFailed(true); retry(); }} />
            ) : recovery?.kind === "invalid" || recovery?.kind === "unavailable" ? (
              <div className="os-block wc-stop" role="alert">
                {recovery.kind === "invalid" ? "The saved receipt is unreadable. Check your proposals before clearing site data."
                  : "Allow site storage to keep a receipt for this proposal."}
                <Button small onClick={refresh}>{C.readAgain}</Button>
              </div>
            ) : stop !== null ? (
              <div className="os-block wc-stop" role="status" data-testid="wc-stop">
                {chain.state.status === "error" ? <ReadErrorText error={chain.state.error} fallback={stop} /> : stop}
                {stop === grants.problem && grants.controls}
                {chain.state.status === "error" || chain.state.status === "mismatch" ? (
                  <Button small onClick={chain.again} testId="wc-read-again">
                    {C.readAgain}
                  </Button>
                ) : null}
              </div>
            ) : (
              <>
                <Button tone="primary" wide disabled={!ready} onClick={() => setSigning({ approve: false })} testId="wc-create">
                  {C.create}
                </Button>
                {me?.vote === true ? (
                  <Button wide disabled={!ready} onClick={() => setSigning({ approve: true })} testId="wc-create-approve">
                    {C.createApprove}
                  </Button>
                ) : null}
              </>
            )}
          </div>
          <p className="wc-keyline os-t-mono-small" data-testid="wc-keyline">
            {identity.mode === "wallet" ? C.signsWith(walletName, shortKey(identity.key)) : NBSP}
          </p>
        </div>
      </div>

      {signing && device && key && receiptKey && snapshot && read ? (
        <CreateSheet
          open
          blocked={!complete || stop !== null}
          onClose={() => {
            setSigning(null);
            chain.again();
          }}
          device={device}
          known={known}
          input={{ creator: key, entered, shown, alsoApprove: signing.approve }}
          onPendingChange={refresh}
          snapshot={snapshot}
          nameOf={nameOf}
          routeMultisig={multisig}
        />
      ) : null}
    </div>
  );
}
