import { useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import type { Address, PerpPosition, ValuedBalance, VenueStatus } from "@opensquadron/contracts";
import { compare } from "@opensquadron/risk";
import { Button, KeyText, SourceChip } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { useVenueStatus } from "../../data/api/index.ts";
import { closePathOpen, freshReading, MARK_FRESH_MS } from "./model.ts";

type Check = {
  status?: VenueStatus | undefined;
  at: number;
  failed: boolean;
  refetch: () => unknown;
};

/** A Phoenix trader belongs to one owner. Keep one query per distinct vault, even when
 * one trader has multiple markets. A later failed refresh supersedes any cached success. */
function PhoenixStatus({ owner, receive }: { owner: Address; receive: (owner: Address, check?: Check) => void }) {
  const { data, dataUpdatedAt, isError, failureReason, refetch } = useVenueStatus({ venue: "phoenix", vault: owner });
  useLayoutEffect(() => {
    receive(owner, { status: data, at: dataUpdatedAt, failed: isError || !!failureReason, refetch });
    return () => receive(owner);
  }, [owner, receive, data, dataUpdatedAt, isError, failureReason, refetch]);
  return null;
}

export function usePhoenixAccounts(positions: readonly PerpPosition[], now: number) {
  const [checks, setChecks] = useState(new Map<Address, Check>());
  const receive = useCallback((owner: Address, check?: Check) => setChecks(old => {
    const next = new Map(old);
    if (check) next.set(owner, check);
    else next.delete(owner);
    return next;
  }), []);
  const owners = [...new Set(positions.filter(p => p.venue === "phoenix").map(p => p.owner))];
  const allowed = (owner: Address) => {
    const check = checks.get(owner);
    return !!check && !check.failed && check.at <= now && now - check.at < MARK_FRESH_MS &&
      closePathOpen(check.status, "phoenix");
  };
  const blocked = owners.filter(owner => {
    const check = checks.get(owner);
    return check && (check.failed || check.status) && !allowed(owner);
  });
  return {
    checks, allowed, blocked,
    refresh: () => { for (const check of checks.values()) void check.refetch(); },
    readers: owners.map(owner => <PhoenixStatus key={owner} owner={owner} receive={receive} />),
  };
}

export function PhoenixUnavailable({ check, owner, vault, refresh, multisig }: {
  check: Check;
  owner: Address;
  vault: number | undefined;
  refresh: () => void;
  multisig: Address;
}) {
  const gate = check.status?.reasons.some(r => r.startsWith("G-X1b "));
  const restricted = check.status?.ok && check.status.onboarded === false;
  return <div className="os-card s19-note" role="status" data-testid={`s19-phoenix-blocked-${owner}`}>
    <p>Closing on Phoenix is unavailable for {vault === undefined ? <KeyText value={owner} /> : `Vault ${vault}`}.{" "}
      {gate ? "This build lacks verified trading support. Check for an updated app." :
        restricted ? "Check this vault’s trader account and permissions." :
          "Refresh to check the account, market and close availability."}</p>
    {!gate && <Button small onClick={refresh}>Recheck Phoenix</Button>}
    {!gate && restricted && vault === 0 && <Link to={`/s/${multisig}/hedge`} className="os-btn os-btn--secondary">Check trader access</Link>}
  </div>;
}

/** Idle equity includes any locked collateral. Never display it as a spendable wallet token,
 * as a position or as another entry in the total for the account's active legs. */
export function IdleMargin({ row, multisig, now, failed, refresh, children }: {
  row: ValuedBalance;
  multisig: Address;
  now: number;
  failed: boolean;
  refresh: () => void;
  children?: ReactNode;
}) {
  const current = !failed && row.price && freshReading(row.price, now) && row.valueUsd != null;
  const debt = current && compare(row.valueUsd!, "0") < 0;
  return <section className="os-card s19-note" aria-label={`Phoenix margin for Vault ${row.vaultIndex}`}
    data-testid={`s19-idle-phoenix-${row.vaultIndex}`}>
    <h2 className="os-t-heading">Phoenix {debt ? "debt" : "margin"} · Vault {row.vaultIndex}</h2>
    <p className="os-t-body"><KeyText value={row.owner} /></p>
    {current ? <>
      <p className="os-t-body"><strong>{row.valueUsd} USD</strong> · No open positions on this trader.</p>
      <p className="os-t-caption os-muted">{debt ? "The trader has a negative balance." :
        "This collateral is held on Phoenix and is separate from funds the vault can send."}</p>
      <SourceChip reading={row.price!} now={now} freshMs={MARK_FRESH_MS} />
    </> : <>
      <p role="status">Refresh to verify the trader balance.</p>
      <Button small onClick={refresh}>Refresh margin</Button>
    </>}
    <div className="s19-return">
      {current && !debt && children}
      <Link to={`/s/${multisig}/assets?vault=${row.vaultIndex}`} className="os-btn os-btn--secondary">View assets</Link>
    </div>
  </section>;
}
