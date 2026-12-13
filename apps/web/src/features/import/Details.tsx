import { TOKEN_2022_PROGRAM } from "@opensquadron/solana";
import { describe } from "@opensquadron/decode";
import type { SimulationCheck } from "@opensquadron/contracts";
import { compare, fromRaw, subtract, sum } from "@opensquadron/risk";
import { Glyph, NBSP, keepUnits, shortKey } from "@opensquadron/ui-web";
import { accountDeposit, assetLabel, paymentSummary } from "./payments.ts";
import type { Payment } from "./payments.ts";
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

function PaymentDetails({ payment, check }: { payment: Payment; check?: SimulationCheck }) {
  const { action, total, recipient, repeated, sameOwner, sameAccount, ownerSubtotal } = payment;
  const token = total.mint !== "SOL";
  const deposit = recipient?.createsAccount && !sameAccount && check ? accountDeposit(check, action.to) : null;
  return (
    <>
      <span className="im-lines os-t-caption">{total.program} · {total.decimals} decimals</span>
      {(repeated || sameOwner || sameAccount) && (
        <span className="im-repeat os-t-caption" data-testid="s14-repeat">
          {repeated ? `Repeats payment ${repeated}. Both count.` : sameOwner
            ? `Same recipient as payment ${sameOwner}.` : `Same account as payment ${sameAccount}.`}
          {ownerSubtotal && <> Recipient total {ownerSubtotal}{NBSP}{total.label}.</>}
        </span>
      )}
      {token ? (
        <>
          {recipient ? <FullKey label="Recipient owner" address={recipient.owner} />
            : <span className="os-t-caption im-lines">Recipient owner unverified</span>}
          <FullKey label={recipient?.createsAccount ? "New recipient token account" : "Recipient token account"} address={action.to} />
          {deposit && <span className="im-lines os-t-caption" data-testid="s14-deposit">Account rent {deposit}{NBSP}SOL from the vault</span>}
          <FullKey label={total.label === "unverified token" ? "Unverified token mint" : "Token mint"} address={total.mint} />
          <FullKey label="Source token account" address={action.from} />
          {recipient?.token2022 && <>
            <FullKey label="Transfer authority" address={recipient.token2022.authority} />
            <FullKey label="Token-2022 program" address={TOKEN_2022_PROGRAM} />
            <span className="im-lines os-t-caption" data-testid="s14-token-layout">
              {recipient.token2022.sourceImmutable ? "Source owner is fixed. " : "Source owner can change. "}
              {recipient.createsAccount ? "The new account will have a fixed owner." : recipient.token2022.destinationImmutable
                ? "Recipient owner is fixed." : "Recipient owner can change."}
            </span>
          </>}
        </>
      ) : <FullKey label="Recipient" address={action.to} />}
    </>
  );
}

function LookupDetails({ analysis, compressed }: { analysis: Analysis; compressed?: boolean | undefined }) {
  const proof = analysis.lookups;
  if (!proof) return null;
  const count = proof.entries.length;
  return <details className="im-lookup os-t-caption" data-testid="s14-lookups">
    <summary className="os-t-label">
      {count} lookup {count === 1 ? "table" : "tables"} verified
    </summary>
    <p>Two RPC providers matched the addresses used by this request. Checked at slot {proof.slot}.</p>
    {compressed !== undefined && <p>{compressed
      ? "The proposal keeps these table references. The tables must still be active at execution."
      : "The proposal stores the resolved addresses directly."}</p>}
    <FullKey label="Original message SHA-256" address={analysis.sourceHash} />
    {proof.entries.map(entry => <section key={entry.address} data-testid="s14-lookup">
      <FullKey label="Lookup table" address={entry.address} />
      <FullKey label="Verified account hash" address={entry.dataHash} />
      {entry.writable.map(item => <FullKey key={item.index} label={`Writable · index ${item.index}`} address={item.address} />)}
      {entry.readonly.map(item => <FullKey key={item.index} label={`Read only · index ${item.index}`} address={item.address} />)}
    </section>)}
  </details>;
}

export function Actions({ analysis, planned, signatures, check, tooLarge, compressed }: {
  analysis: Analysis; planned?: PlannedImport; signatures: number; check?: SimulationCheck; tooLarge?: boolean; compressed?: boolean | undefined;
}) {
  const { byAction, totals, ownerCount, duplicates } = paymentSummary(analysis, planned?.recipients);
  const complete = !!planned && check?.scope === "innerAsVault" && check.verdict === "confirmed";
  return (
    <>
      <LookupDetails analysis={analysis} compressed={tooLarge ? undefined : compressed} />
      {byAction.size > 1 && !analysis.restriction && (
        <section className="im-totals" aria-label="Payment totals" data-testid="s14-totals">
          <h3 className="os-t-label">{byAction.size} payments · {ownerCount === null ? "Owners unverified"
            : ownerCount === 1 ? "1 recipient" : `${ownerCount} recipients`}</h3>
          <p className="os-t-caption im-lines">{tooLarge ? "Requested amounts only. These payments won’t fit one proposal." : complete
            ? "One proposal for all payments. The vault pays only on execution."
            : "Requested amounts only. Account checks and simulation are incomplete."}</p>
          <ul>
            {totals.map(total => (
              <li key={total.id} data-testid="s14-total">
                <strong className="os-t-heading">{total.amount}{NBSP}{total.label}</strong>
                <span className="os-t-caption im-lines">{total.program} · {total.decimals} decimals</span>
                {total.mint !== "SOL" && <bdi dir="ltr" className="os-t-mono-small im-key">{total.mint}</bdi>}
              </li>
            ))}
          </ul>
          {duplicates > 0 && <p className="im-repeat os-t-caption">The request repeats a payment. The total includes every copy.</p>}
        </section>
      )}
      <ol className="im-actions">
        {analysis.actions.map((action, i) => {
          const payment = byAction.get(i);
          const description = describe(action.kind === "transfer"
            ? { ...action, asset: { ...action.asset, symbol: assetLabel(action.asset.mint, action.asset.decimals) } }
            : action);
          const hidden = action.kind === "memo" && /[\p{Cf}\p{Cc}]/u.test(action.detail);
          return (
            <li key={i} className="im-action" data-testid="s14-action" data-payment={payment?.number}>
              {payment ? <span className="im-n os-t-mono-small" aria-label={`Payment ${payment.number}`}>{payment.number}</span>
                : <Glyph name={action.kind === "memo" ? "doc" : action.kind === "token.account.create" ? "plus" : "bang"} />}
              <div className="im-actionbody">
                <b className="os-t-label"><bdi>{hidden ? "Unreadable memo" : keepUnits(description.title)}</bdi></b>
                {payment ? <PaymentDetails payment={payment} check={check} /> :
                  !hidden && description.lines.filter((line) => !description.title.includes(line)).map((line, index) =>
                    <bdi key={index} className="im-lines os-t-caption">{keepUnits(line)}</bdi>)}
              </div>
            </li>
          );
        })}
      </ol>
      {complete && totals.some(t => t.mint !== "SOL") && (
        <p className="im-aside os-t-caption">Check the token accounts and owners again before execution.</p>
      )}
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
        const label = assetLabel(mint, decimals);
        const after = fromRaw(d.after, decimals);
        const debit = subtract(fromRaw(d.before, decimals), after);
        const rent = mint === "SOL" ? subtract(debit, solSent) : "0";
        return (
          <div key={d.account} className="im-delta os-t-caption">
            <span>−{debit}{NBSP}{label}</span>
            {mint !== "SOL" && <bdi dir="ltr" className="os-t-mono-small im-key">{mint}</bdi>}
            <span>{after}{NBSP}{label} left in {mint === "SOL" ? "vault" : shortKey(d.account)}</span>
            {compare(rent, "0") > 0 && <span>Includes {rent}{NBSP}SOL for account rent</span>}
          </div>
        );
      })}
    </div>
  );
}
