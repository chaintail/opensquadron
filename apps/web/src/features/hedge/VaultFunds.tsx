import { sum } from "@opensquadron/risk";
import { Link } from "../../app/index.ts";
import type { Funding, Holdings } from "./balances.ts";

export function VaultFunds({ multisig, holdings, funds, phoenix, preview, refresh, busy, stale }: {
  multisig: string;
  holdings: Holdings;
  funds: Funding;
  phoenix: boolean;
  preview: boolean;
  refresh(): void;
  busy: boolean;
  stale: boolean;
}) {
  const { rows, total, wrapped } = holdings;
  const { read, debit, problem, outside } = funds;
  const account = read?.account;
  const trader = phoenix && read?.trader.state === "ready" ? read.trader : undefined;
  const tracked = rows.some(r => r.index === 0);
  const other = rows.filter(r => r.index && sum(r.usdc) !== "0");
  const lines = rows.map(row => <li key={row.index}>Vault {row.index} · {row.sol === null ? "Unavailable" : row.sol + " SOL"}</li>);
  return <section className="s20-funds os-t-caption" aria-label="Hedge sizing and funding" data-testid="s20-funds">
    <div data-testid="s20-tracked">
      <strong>{stale ? "Last recorded SOL" : preview ? "Actual holdings" : "Tracked SOL"} · {total === null ? "Unavailable" : total + " SOL"}</strong>
      {rows.length > 3 ? <details><summary>See {rows.length} tracked vaults</summary><ul>{lines}</ul></details> :
        rows.length ? <ul>{lines}</ul> : null}
      {wrapped && <p>Wrapped SOL is excluded from this size.</p>}
    </div>
    <div data-testid="s20-source">
      <strong>Vault 0 · {phoenix ? "Phoenix funding" : "Jupiter funding"}</strong>
      {trader && <>
        <p>Shared collateral · {trader.collateral} USD</p>
        <p className="os-muted">This includes any margin in use. {trader.locked !== "0" ? trader.locked + " USD is locked. " : ""}
          {trader.positions ? "Other positions use this account. " : ""}Free margin is unknown.</p>
      </>}
      <p>Associated USDC account · {!tracked ? "Untracked" : !account ? "Unverified" :
        account.state === "missing" ? "Missing" : "amount" in account ?
          account.amount + " USDC" + (account.state === "frozen" ? " · Frozen" : "") : "Unverified"}</p>
      {debit !== null && (phoenix ?
        <p>{debit === "0" ? "No additional deposit in this plan." : `Separate deposit needed · ${debit} USDC`}</p> :
        <p>Collateral needed · {debit} USDC</p>)}
      {outside && outside !== "0" && <p className="os-muted">Vault 0 reports {outside} USDC outside this account.</p>}
      {!stale && other.length > 0 && <p className="os-muted">{other.length === 1 ?
        `Vault ${other[0]!.index} holds ${sum(other[0]!.usdc)} USDC.` :
        `Other tracked vaults hold ${sum(other.flatMap(r => r.usdc))} USDC.`} Only Vault 0 can fund this proposal.</p>}
      {!stale && rows.find(r => r.index === 0)?.sol === "0" && debit && debit !== "0" &&
        <p className="os-muted">Vault 0 has no SOL for any account rent due at execution.</p>}
    </div>
    {problem && <p role="status" className="os-t-body" data-testid="s20-funding-reason">{problem}</p>}
    <div className="s20-funds__actions">
      <Link className="s20-link" to={`/s/${multisig}/assets?vault=${tracked ? "0" : "all"}`}>View assets</Link>
      <button type="button" className="s20-link" onClick={refresh} disabled={busy}>Refresh balances</button>
    </div>
  </section>;
}
