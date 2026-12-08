/**
 * S12 changes: propose a change to who holds power in a squadron. The person picks what to change,
 * fills the form, reads each action with its before and after (and, for a removal, the spending
 * limits that name the key and the approved proposals that stay), then holds to create the proposal.
 *
 * Reads through the data hooks for names and proposals, and through the device's two endpoints for
 * the squadron and its spending limits, which is what the proposal is built from (engine.ts).
 */
import { useEffect, useMemo, useState } from "react";
import { describeConfigActions, configProposalFlags } from "@opensquadron/decode";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import { Button, IconButton, KitStyles, NBSP, shortKey } from "@opensquadron/ui-web";
import { Glyph } from "@opensquadron/ui-web";
import { useProposals, useSquadron } from "../../data/api/index.ts";
import { navigate, ReadErrorText, readFailure, useIdentity, useParams } from "../../app/index.ts";
import { ErrorRow } from "../members/shared.tsx";
import { W } from "../members/words.ts";
import { BeforeAfter, RemoveChecks, Skel } from "./Checks.tsx";
import { CreateSheet } from "./CreateSheet.tsx";
import { useDevice, useDeviceRead } from "./device.ts";
import type { Known, PendingConfig } from "./engine.ts";
import { AddForm, KindPicker, RemoveForm, RentForm, ThresholdForm, TimeLockForm } from "./Forms.tsx";
import { approvedStaying, buildActions, emptyDraft, labeller, limitsNaming, makesStale, openCount, withCleanup } from "./model.ts";
import type { Draft, Kind } from "./model.ts";
import { C } from "./words.ts";
import "./members-change.css";

export function Change() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const key = identity.mode === "wallet" ? identity.key : null;
  const squadron = useSquadron({ multisig });
  const proposals = useProposals({ multisig });
  const hook = squadron.data;

  const known = useMemo<Known>(
    () => ({ agentKeys: hook?.members.filter((m) => m.kind === "agent").map((m) => m.key) ?? [], vaultIndexes: hook?.vaults.map((v) => v.index) ?? [0] }),
    [hook],
  );
  const deviceState = useDevice({ multisig, snapshot: hook, key });
  const device = deviceState.status === "ready" ? deviceState.device : null;
  const chain = useDeviceRead(device, known);
  // The chain's own reading wins over the read path whenever the device has it.
  const read = chain.state.status === "ready";
  const snapshot: SquadronSnapshot | undefined = read && chain.state.status === "ready" ? chain.state.snapshot : hook;

  const labels = useMemo(() => new Map<Address, string>((hook?.members ?? []).flatMap((m) => (m.label ? [[m.key, m.label] as const] : []))), [hook]);
  const nameOf = useMemo(() => labeller(labels), [labels]);

  const [draft, setDraft] = useState<Draft>(() => emptyDraft());
  const patch = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const [signing, setSigning] = useState<null | { approve: boolean }>(null);
  const [pending, setPending] = useState<PendingConfig | null>(null);
  useEffect(() => {
    setPending(null);
  }, [multisig, key]);

  const built = snapshot ? buildActions(draft, snapshot) : ({ ok: false, message: null } as const);
  const entered = built.ok ? built.actions : [];
  const shown = snapshot && built.ok ? withCleanup(entered, snapshot) : [];
  const described = snapshot && shown.length > 0 ? describeConfigActions(shown, snapshot) : [];
  const message = built.ok ? null : built.message;

  const me = snapshot?.members.find((m) => m.key === key);
  const loading = squadron.isPending;
  const failure = readFailure(squadron);
  const failed = failure.failed && !hook;
  const leaving: Address | null = draft.kind === "remove" ? draft.removeKey : null;
  const flags = key && snapshot && shown.length > 0 ? configProposalFlags(key, snapshot) : [];

  const stop: string | null =
    identity.mode === "watch" ? C.watchOnly
    : identity.mode === "none" ? C.walletNeeded
    : snapshot && me?.initiate !== true ? C.cannotPropose
    : (snapshot?.configAuthority ?? hook?.configAuthority ?? null) !== null ? C.authoritySet
    : deviceState.status === "needsPair" ? C.needPair
    : chain.state.status === "mismatch" ? C.endpointsDisagree
    : chain.state.status === "error" ? C.loadFailed
    : null;

  const ready = built.ok && shown.length > 0 && read && stop === null && device !== null && key !== null;
  const open = proposals.data ? openCount(proposals.data) : 0;
  const disabled = loading || failed || !snapshot;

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
          <h1 className="os-t-title wc-title">{C.title}</h1>
          <p className={loading ? "os-t-caption wc-line wc-sk" : "os-t-caption wc-line"} data-testid="wc-slot">
            {snapshot ? W.readAt(snapshot.slot) : W.readAt(0)}
          </p>
        </div>
      </header>

      {failed ? <ErrorRow message={W.readError} error={failure.error} retrying={failure.retrying} onRetry={retry} testId="wc-error" /> : null}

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
          {snapshot && leaving ? (
            <RemoveChecks limits={limitsNaming(snapshot, leaving)} approved={approvedStaying(proposals.data ?? [], leaving)} proposals={proposals.data ?? []} nameOf={nameOf} leaving={leaving} />
          ) : null}
          {shown.length > 0 && makesStale(shown) ? (
            <p className="wc-note wc-note--review os-t-caption" data-testid="wc-stale">
              <Glyph name="clock" />
              {C.stale(open)}
            </p>
          ) : null}
          {flags.length > 0 ? (
            <p className="wc-note wc-note--stop os-t-caption" role="alert" data-testid="wc-agent-flag">
              <Glyph name="bang" />
              {C.agentFlag}
            </p>
          ) : null}
          <div className="wc-actions-bar">
            {stop !== null ? (
              <div className="os-block wc-stop" role="status" data-testid="wc-stop">
                {chain.state.status === "error" ? <ReadErrorText error={chain.state.error} fallback={stop} /> : stop}
                {chain.state.status === "error" ? (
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

      {signing && device && key && snapshot && read ? (
        <CreateSheet
          open
          onClose={() => {
            setSigning(null);
            chain.again();
          }}
          device={device}
          known={known}
          input={{ creator: key, entered, shown, alsoApprove: signing.approve }}
          pending={pending}
          onPendingChange={setPending}
          snapshot={snapshot}
          nameOf={nameOf}
          routeMultisig={multisig}
        />
      ) : null}
    </div>
  );
}
