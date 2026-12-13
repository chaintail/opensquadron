/** One squadron as a row: initials tile, name, threshold and NAV, pending count, health dot. */
import { useEffect } from "react";
import { ToneTag, usd } from "@opensquadron/ui-web";
import type { SquadronListItem } from "@opensquadron/contracts";
import { Link, readFailure } from "../../app/index.ts";
import { shortAddress } from "../../app/address.ts";
import { useHealth, useOverview } from "../../data/api/index.ts";
import { isEndpointBehindError } from "../../data/live/errors.ts";
import { useBehindRecheck } from "../../data/live/useBehindRecheck.ts";
import { Chevron, Dots, HealthDot, MoreButton } from "../connect/bridge/ui.tsx";
import type { PendingCreated } from "./book.ts";
import { recentPendingSummary } from "./pendingSummary.ts";
import { classifyExtraRow } from "./state.ts";
import "./squadrons.css";

export function initials(name: string | undefined, multisig: string): string {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  const one = words[0] ?? multisig;
  return one.slice(0, 2).toUpperCase();
}

export interface RowModel {
  multisig: string;
  /** The name given on this device, else the squadron's own. */
  name: string | undefined;
  threshold: number;
  navUsd: string | undefined;
  pendingCount: number;
  recentPending: string | undefined;
  health: "ok" | "warn" | "danger" | "idle";
  healthIssue?: string | undefined;
  stale?: boolean;
}

export function toRowModel(item: SquadronListItem, given: string | undefined, stale: boolean): RowModel {
  return {
    multisig: item.multisig,
    name: given ?? item.name,
    threshold: item.threshold,
    navUsd: item.navUsd,
    pendingCount: item.pendingCount,
    recentPending: recentPendingSummary(item),
    health: item.health === "info" ? "idle" : item.health,
    stale,
  };
}

export function RowBody({ row, current }: { row: RowModel; current: boolean }) {
  const unnamed = row.name === undefined;
  // A known warning is useful even on a partial read. A clean bill of health requires all checks.
  const health = row.health === "ok" && (row.stale || row.healthIssue || row.recentPending) ? "idle" : row.health;
  return (
    <>
      <span className="ob-tile os-t-mono-small" aria-hidden="true">{initials(row.name, row.multisig)}</span>
      <span className="ob-row__main">
        <span className="ob-name">
          <span className={unnamed ? "os-t-mono ob-row__name" : "os-t-label ob-row__name"} data-testid={`s03-row-${row.multisig}-name`}>
            {row.name ?? shortAddress(row.multisig)}
          </span>
          {current ? <ToneTag tone="ink" testId={`s03-row-${row.multisig}-current`}>Current</ToneTag> : null}
        </span>
        {!unnamed ? <bdi dir="ltr" className="os-t-mono-small os-muted">{shortAddress(row.multisig)}</bdi> : null}
        <span className="ob-row__facts os-t-caption">
          <span>{`${row.threshold} approval${row.threshold === 1 ? "" : "s"}`}</span>
          {row.stale ? <span>Stale</span> : null}
          {row.navUsd !== undefined ? <span>{usd(row.navUsd, "halfEven")}</span> : null}
        </span>
        {row.recentPending && !row.stale ? (
          <span className="os-t-caption os-muted" data-testid={`s03-row-${row.multisig}-scope`}>{row.recentPending}</span>
        ) : null}
        {row.healthIssue ? <span className="os-t-caption os-muted">{row.healthIssue}</span> : null}
      </span>
      <span className="ob-end">
        {!row.stale && !row.recentPending && row.pendingCount > 0 ? (
          <span className="ob-badge os-t-mono-small" aria-label={`${row.pendingCount} pending`} data-testid={`s03-row-${row.multisig}-pending`}>
            {row.pendingCount}
            <span className="ob-badge__word">{"\u00a0pending"}</span>
          </span>
        ) : null}
        <HealthDot health={health} testId={`s03-row-${row.multisig}-health`} />
        <Chevron />
      </span>
    </>
  );
}

export function Row({ row, current, archived, onOpen, onMenu }: { row: RowModel; current: boolean; archived?: boolean; onOpen: (multisig: string) => void; onMenu?: (multisig: string) => void }) {
  return (
    <li className="ob-item s03-item" data-testid={`s03-row-${row.multisig}`} data-archived={archived ? "" : undefined}>
      <Link to={`/s/${row.multisig}`} className="ob-row ob-row--roster" onClick={() => onOpen(row.multisig)}>
        <RowBody row={row} current={current} />
      </Link>
      {onMenu ? <MoreButton label={`More for ${row.name ?? shortAddress(row.multisig)}`} onClick={() => onMenu(row.multisig)} testId={`s03-row-${row.multisig}-more`} /> : null}
    </li>
  );
}

/** A squadron added by address that the provider's own list does not carry: its facts come from its overview. */
export function ExtraRow(props: {
  multisig: string;
  given: string | undefined;
  current: boolean;
  archived?: boolean;
  pending?: PendingCreated | null;
  onConfirmed?: (multisig: string) => void;
  onOpen: (multisig: string) => void;
  onMenu?: (multisig: string) => void;
}) {
  const { multisig, given, current, pending = null, onConfirmed } = props;
  const overview = useOverview({ multisig });
  const health = useHealth({ multisig });
  const data = overview.data?.snapshot.multisig === multisig ? overview.data : undefined;
  const snap = data?.snapshot;
  const state = classifyExtraRow({ hasSnap: Boolean(snap), isError: overview.isError, error: overview.error, pending });
  const healthBehind = health.isError && isEndpointBehindError(health.error);
  useBehindRecheck(state.autoRecheck || healthBehind, () => {
    const jobs: Promise<unknown>[] = [];
    if (state.autoRecheck) jobs.push(overview.refetch());
    if (healthBehind || state.autoRecheck) jobs.push(health.refetch());
    return Promise.all(jobs);
  });
  useEffect(() => {
    if (snap && pending) onConfirmed?.(multisig);
  }, [snap, pending, onConfirmed, multisig]);
  const findings = health.data ?? [];
  const warning = findings.some((f) => f.verdict === "stop") ? "danger" : findings.some((f) => f.verdict === "review") ? "warn" : undefined;
  const healthIssue = readFailure(health).failed || (health.isSuccess && !findings.length)
    ? (findings.length ? "Health check stale" : "Health unavailable")
    : undefined;
  if (!data) {
    const checking = state.kind === "confirming" || state.kind === "checking";
    return (
      <li
        className="ob-item s03-item"
        data-testid={`s03-row-${multisig}`}
        data-state={state.kind === "confirming" ? "confirming" : undefined}
        data-signature={state.kind === "confirming" ? pending?.signature : undefined}
      >
        <Link to={`/s/${multisig}`} onClick={() => props.onOpen(multisig)} className="ob-row ob-row--roster" aria-busy={checking || undefined}>
          <span className="ob-tile ob-tile--muted os-t-mono-small" aria-hidden="true">{initials(given, multisig)}</span>
          <span className="ob-row__main">
            <span className="os-t-mono ob-row__name">{given ?? shortAddress(multisig)}</span>
            {given && <bdi dir="ltr" className="os-t-mono-small os-muted">{shortAddress(multisig)}</bdi>}
            <span className="ob-row__facts os-t-caption">
              {state.kind === "confirming" ? (
                <span>Waiting for both RPC endpoints…</span>
              ) : state.kind === "checking" ? (
                <span>Loading overview…</span>
              ) : <span>Overview unavailable</span>}
            </span>
            {healthIssue ? <span className="os-t-caption os-muted">{healthIssue}</span> : null}
          </span>
          <span className="ob-end">{checking && !warning ? <Dots /> : <HealthDot health={warning ?? "idle"} />}</span>
        </Link>
        {props.onMenu ? <MoreButton label={`More for ${given ?? shortAddress(multisig)}`} onClick={() => props.onMenu?.(multisig)} testId={`s03-row-${multisig}-more`} /> : null}
      </li>
    );
  }
  const row: RowModel = {
    multisig, name: given, threshold: data.snapshot.threshold, navUsd: data.navUsd,
    pendingCount: data.pendingCount, recentPending: recentPendingSummary(data), stale: readFailure(overview).failed,
    health: warning ?? (findings.length ? "ok" : "idle"), healthIssue,
  };
  return <Row row={row} current={current} {...(props.archived ? { archived: true } : {})} onOpen={props.onOpen} {...(props.onMenu ? { onMenu: props.onMenu } : {})} />;
}
