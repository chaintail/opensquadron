import { describe } from "@opensquadron/decode";
import type { SimulationCheck } from "@opensquadron/contracts";
import { compare, fromRaw, subtract, sum } from "@opensquadron/risk";
import { Glyph, NBSP, keepUnits, shortKey } from "@opensquadron/ui-web";
import { verifiedSymbol } from "../../data/live/tokens.ts";
import { FLAG_TITLES } from "../proposals/words.ts";
import type { Analysis, PlannedImport } from "./plan.ts";
import { WORDS } from "./words.ts";

export function FullKey({ label, address }: { label: string; address: string }) {
  return (
    <span className="im-keyrow os-t-caption">
      <span>{label}</span>
      <bdi className="os-t-mono-small im-key" data-testid="s14-key">{address}</bdi>
    </span>
  );
}

export function Actions({ analysis, planned, signatures }: { analysis: Analysis; planned?: PlannedImport; signatures: number }) {
  return (
    <>
      <ol className="im-actions">
        {analysis.actions.map((action, i) => {
          const token = action.kind === "transfer" && action.asset.mint !== "SOL";
          const symbol = token ? verifiedSymbol(action.asset.mint, action.asset.decimals) : undefined;
          const description = describe(symbol && action.kind === "transfer" ? { ...action, asset: { ...action.asset, symbol } } : action);
          const dest = action.kind === "transfer" ? planned?.recipients.find((r) => r.account === action.to) : undefined;
          const hidden = action.kind === "memo" && /[\p{Cf}\p{Cc}]/u.test(action.detail);
          return (
            <li key={i} className="im-action" data-testid="s14-action">
              <span className="im-n os-t-mono-small" aria-hidden>{i + 1}</span>
              <div className="im-actionbody">
                <b className="os-t-label">{hidden ? "Unreadable memo" : keepUnits(description.title)}</b>
                {action.kind === "transfer" ? (
                  <>
                    {token && <>
                      <FullKey label={symbol ? "Token mint" : "Unverified token mint"} address={action.asset.mint} />
                      <FullKey label="Source token account" address={action.from} />
                      {dest && <FullKey label="Recipient" address={dest.owner} />}
                    </>}
                    <FullKey label={token ? dest?.createsAccount ? "New recipient token account" : "Recipient token account" : "Recipient"} address={action.to} />
                  </>
                ) : !hidden && description.lines.filter((line) => !description.title.includes(line)).map((line, index) =>
                  <bdi key={index} className="im-lines os-t-caption">{keepUnits(line)}</bdi>)}
              </div>
            </li>
          );
        })}
      </ol>
      {analysis.flags.map((flag, i) => (
        <p key={i} className={`im-flag im-flag--${flag.severity} os-t-label`} data-testid={`s14-flag-${flag.code}`}>
          <Glyph name={flag.severity === "danger" ? "x" : "bang"} />{FLAG_TITLES[flag.code]}
        </p>
      ))}
      {analysis.leftOut > 0 && <p className="im-aside os-t-caption" data-testid="s14-leftout">{WORDS.leftOut(analysis.leftOut)}</p>}
      {analysis.feePayer !== analysis.vault && <FullKey label="Original fee payer removed" address={analysis.feePayer} />}
      {signatures > 0 && <p className="im-aside os-t-caption" data-testid="s14-signatures">Existing signatures discarded. Only the new proposal will be signed.</p>}
    </>
  );
}

/** Show the source accounts' simulated balances in exact token units. */
export function VaultChanges({ planned, check }: { planned: PlannedImport; check: SimulationCheck }) {
  if (check.verdict !== "confirmed" || check.scope !== "innerAsVault") return null;
  const { actions, vault } = planned.analysis;
  const sources = actions.flatMap((a) => a.kind === "transfer" ? [a.from] : []);
  const solSent = sum(actions.flatMap((a) => a.kind === "transfer" && a.asset.mint === "SOL" ? [a.amount] : []));
  return (
    <div className="im-changes" data-testid="s14-changes">
      <b className="os-t-label">If executed</b>
      {check.diffs.filter((d) => d.account === vault || sources.includes(d.account)).map((d) => {
        const { mint, decimals } = d.asset;
        const label = verifiedSymbol(mint, decimals) ?? shortKey(mint);
        const after = fromRaw(d.after, decimals);
        const debit = subtract(fromRaw(d.before, decimals), after);
        const rent = mint === "SOL" ? subtract(debit, solSent) : "0";
        return (
          <div key={d.account} className="im-delta os-t-caption">
            <span>−{debit}{NBSP}{label}</span>
            <span>{after}{NBSP}{label} left in {mint === "SOL" ? "vault" : shortKey(d.account)}</span>
            {compare(rent, "0") > 0 && <span>Includes {rent}{NBSP}SOL for account rent</span>}
          </div>
        );
      })}
    </div>
  );
}
