/**
 * S12 Members: who can propose, vote and execute, and the squadron's governance settings, all read
 * from chain. In Cut 1 there is no primary action; each key has copy and explorer.
 *
 * Reads only through the data hooks. The skeleton is the real rows with their words hidden, so
 * nothing moves when the read lands. A failed refresh keeps the values already read and says when.
 */
import { useMemo } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Glyph, KeyText, KitStyles, MemberVic, SectionHead, Tag, ToneTag, clock } from "@opensquadron/ui-web";
import { useSquadron } from "../../data/api/index.ts";
import { useIdentity, useParams, useSettings, explorerUrl, readFailure } from "../../app/index.ts";
import { ErrorRow, PageHead } from "./shared.tsx";
import { limitRows, memberRows, settings, vicCaption, vicMembers } from "./model.ts";
import type { LimitRow, MemberRow, Setting } from "./model.ts";
import { W } from "./words.ts";
import "./members.css";

/** Stand-in rows for the skeleton: two humans, the four settings. */
const STAND_IN: SquadronSnapshot = {
  multisig: "11111111111111111111111111111111",
  createKey: "11111111111111111111111111111111",
  configAuthority: null,
  threshold: 2,
  timeLockSec: 60,
  transactionIndex: "0",
  staleTransactionIndex: "0",
  rentCollector: null,
  members: [
    { key: "1111111111111111111111111111111A", initiate: true, vote: true, execute: true, label: "Member one", kind: "human" },
    { key: "1111111111111111111111111111111B", initiate: true, vote: true, execute: true, label: "Member two", kind: "human" },
  ],
  vaults: [],
  spendingLimits: [],
  slot: 0,
};

function Avatar({ row }: { row: MemberRow }) {
  if (row.kind === "agent") {
    return (
      <span className="s12-avatar s12-avatar--agent" aria-hidden="true">
        <Glyph name="dart" />
      </span>
    );
  }
  return (
    <span className={row.you ? "s12-avatar s12-avatar--you" : "s12-avatar"} aria-hidden="true">
      <span className="s12-sk">{row.initials}</span>
    </span>
  );
}

function Permission({ row, chip }: { row: MemberRow; chip: MemberRow["chips"][number] }) {
  return (
    <li className={chip.on ? "s12-chip is-on os-t-mono-small" : "s12-chip is-off os-t-mono-small"} data-on={chip.on} data-testid={`s12-member-${row.key}-${chip.id}`}>
      {chip.on ? null : <i className="os-p-hatch s12-chip__hatch" aria-hidden="true" />}
      {chip.on ? <Glyph name="check" /> : null}
      <span className="s12-chip__word">{chip.word}</span>
      <span className="os-sr">{chip.on ? ", yes" : ", no"}</span>
    </li>
  );
}

function MemberItem({ row, href }: { row: MemberRow; href: string }) {
  return (
    <li className="s12-member" data-testid={`s12-member-${row.key}`} data-kind={row.kind}>
      <Avatar row={row} />
      <div className="s12-who">
        <div className="s12-name">
          <span className={row.labelled ? "os-t-label s12-label s12-sk" : "os-t-label s12-label s12-label--none s12-sk"} title={row.label}>
            {row.label}
          </span>
          {row.you ? <ToneTag tone="you" glyph={null} testId={`s12-member-${row.key}-you`}>{W.you}</ToneTag> : null}
          {row.kind === "agent" ? <Tag id="agent" testId={`s12-member-${row.key}-agent`} /> : null}
        </div>
        <div className="s12-keyline">
          <KeyText value={row.key} />
          <a className="s12-link os-t-caption" href={href} target="_blank" rel="noopener noreferrer" data-testid={`s12-member-${row.key}-explorer`}>
            {W.explorer}
            <Glyph name="right" />
          </a>
        </div>
      </div>
      <ul className="s12-chips" aria-label="Permissions">
        {row.chips.map((c) => (
          <Permission key={c.id} row={row} chip={c} />
        ))}
      </ul>
      {row.agentLine ? (
        <p className="s12-agentline os-t-caption" data-testid={`s12-member-${row.key}-agent-line`}>
          {W.agentLine}
        </p>
      ) : null}
    </li>
  );
}

function SettingRow({ s }: { s: Setting }) {
  return (
    <div className="s12-setting" data-testid={`s12-${s.id}`}>
      <dt className="os-t-body s12-setting__label">{s.label}</dt>
      <dd className="s12-setting__value">{s.key ? <KeyText value={s.key} /> : <span className="os-t-body s12-sk">{s.value}</span>}</dd>
      {s.review ? (
        <p className="s12-review os-t-caption" data-testid={`s12-${s.id}-review`}>
          <Glyph name="bang" />
          {s.review}
        </p>
      ) : null}
    </div>
  );
}

function LimitItem({ l, n }: { l: LimitRow; n: number }) {
  return (
    <li className="s12-limit" data-testid={`s12-limit-${n}`}>
      <div className="s12-limit__top">
        <span className="os-t-label s12-limit__amount">{l.amount}</span>
        <span className="os-t-caption s12-limit__period">{l.period}</span>
      </div>
      <div className="s12-limit__line">
        <Glyph name="dartOpen" />
        <span className="os-t-caption">{l.members.map((m) => m.label).join(" ")}</span>
      </div>
      <div className="s12-limit__line">
        <Glyph name="right" />
        {l.destinations.length === 0 ? (
          <span className="os-t-caption s12-limit__any">{W.anyAddress}</span>
        ) : (
          l.destinations.map((d) => <KeyText key={d} value={d} />)
        )}
      </div>
    </li>
  );
}

export function Members() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const { settings: app } = useSettings();
  const q = useSquadron({ multisig });
  const snapshot = q.data;
  const viewerKey = identity.mode === "none" ? null : identity.key;

  const view = useMemo(() => {
    const s = snapshot ?? STAND_IN;
    return {
      rows: memberRows(s, viewerKey),
      vic: vicMembers(s, viewerKey),
      threshold: s.threshold,
      caption: vicCaption(s.timeLockSec),
      settings: settings(s),
      limits: limitRows(s),
      slot: s.slot,
    };
  }, [snapshot, viewerKey]);

  const failure = readFailure(q);
  const skeleton = !snapshot && !failure.failed;
  const failed = failure.failed;
  const retry = () => void q.refetch();
  const at = snapshot && q.dataUpdatedAt ? clock(q.dataUpdatedAt, Date.now()) : null;
  const line = snapshot || skeleton ? W.readAt(view.slot) : "";

  return (
    <div className="sx-page s12" data-testid="s12">
      <KitStyles />
      <PageHead title={W.squadron} line={line} skeleton={skeleton} testId="s12-slot" />
      {failed ? <ErrorRow message={W.readError} error={failure.error} retrying={failure.retrying} showingFrom={at ? W.showingFrom(at) : null} onRetry={retry} testId="s12-error" /> : null}
      {snapshot || skeleton ? (
        <div className={skeleton ? "s12-grid is-skel" : "s12-grid"} aria-busy={skeleton || undefined}>
          {view.vic.length > 0 ? (
            <div className="s12-formation" aria-hidden={skeleton || undefined}>
              <MemberVic members={view.vic} approve={view.threshold} caption={view.caption} testId="s12-formation" />
            </div>
          ) : null}
          <section className="os-card s12-settings" data-testid="s12-settings" aria-labelledby="s12-settings-title">
            <div className="s12-cardhead">
              <h2 className="os-t-placard s12-sk" id="s12-settings-title">
                {W.settings}
              </h2>
              <Tag id="onChain" testId="s12-on-chain" />
            </div>
            <dl className="s12-settings__rows">
              {view.settings.map((s) => (
                <SettingRow key={s.id} s={s} />
              ))}
            </dl>
          </section>
          <div className="s12-section">
            <SectionHead variant="list" title={W.title} count={view.rows.length} id="s12-members-title" testId="s12-members-head" />
            <section className="os-card s12-members" aria-label={W.title}>
              <ul className="s12-list">
                {view.rows.map((row) => (
                  <MemberItem key={row.key} row={row} href={explorerUrl(app, "address", row.key)} />
                ))}
              </ul>
            </section>
          </div>
          {!skeleton && view.limits.length > 0 ? (
            <div className="s12-section" data-testid="s12-spending-limits">
              <SectionHead variant="list" title={W.spendingLimits} count={view.limits.length} id="s12-limits-title" />
              <section className="os-card s12-limits" aria-labelledby="s12-limits-title">
                <ul className="s12-limits__list">
                  {view.limits.map((l, i) => (
                    <LimitItem key={l.address} l={l} n={i} />
                  ))}
                </ul>
              </section>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
