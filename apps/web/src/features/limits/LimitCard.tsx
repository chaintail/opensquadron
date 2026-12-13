import { Button, Glyph } from "@opensquadron/ui-web";
import { amountText } from "../members/model.ts";
import { W } from "../members/words.ts";
import { windowNote } from "./model.ts";
import type { AccessRow, Viewer } from "./access.ts";
import { PeriodCheck, type PeriodSource } from "./PeriodCheck.tsx";

function KeyLine({ children }: { children: string }) {
  return <span dir="ltr" className="s31-key os-t-mono-small">{children}</span>;
}

function KeyName({ party, viewer, searching }: {
  party: AccessRow["recipients"][number]; viewer: Viewer | null; searching: boolean;
}) {
  return <>
    {party.name && <span className="s31-alias os-t-caption">Label <bdi className="os-t-label">{party.name}</bdi></span>}
    {viewer?.key === party.key ? <strong className="s31-match">{viewer.watch ? "Watching" : "My wallet"}</strong>
      : searching && party.matched ? <strong className="s31-match">Match</strong> : null}
    <KeyLine>{party.key}</KeyLine>
  </>;
}

/** The program only rolls a window forward when somebody spends. Avoid projecting today's balance. */
export function LimitCard({ row, vault, viewer, searching, period, onRemove }: {
  row: AccessRow;
  period: PeriodSource;
  vault: string | undefined;
  viewer: Viewer | null;
  searching: boolean;
  onRemove: (() => void) | null;
}) {
  const { item, index, spenders, recipients } = row;
  const cap = amountText(item.mint, item.amount);
  const raw = BigInt(item.amount);
  const left = BigInt(item.remaining);
  // Only the fill ratio of the decorative bar is quantized. The text always has full precision.
  const ratio = raw > 0n && left <= raw ? Number(10_000n * left / raw) : null;
  return (
    <article className="os-card s31-limit" data-testid={`s31-limit-${index}`}>
      <div className="sx-row">
        <p className="s31-vault os-t-label"><Glyph name="cube" />Vault {item.vaultIndex}</p>
        <span className="os-t-caption">{spenders.length > 1 ? "Shared cap" : "Cap"} · {W.per[item.period]}</span>
      </div>
      <h2 className="s31-amount">{cap}</h2>
      <div className="s31-meter">
        {ratio !== null ? <progress aria-hidden="true" value={ratio} max={10_000} /> : null}
        <div className="sx-row os-t-body-small">
          <span>Recorded remaining</span>
          <strong>{amountText(item.mint, item.remaining)}</strong>
        </div>
        {item.period !== "oneTime" ? <p className="os-t-caption">The record only resets on use in a new period. Check the period and vault funds separately.</p>
          : left === 0n ? <p className="os-t-caption">This one-time cap is exhausted. It never resets.</p>
          : <p className="os-t-caption">This cap never resets. The vault may hold less than the remaining cap.</p>}
      </div>
      <PeriodCheck source={period} item={item} index={index} />
      <dl className="s31-facts os-t-body-small">
        <dt>Spenders</dt>
        <dd data-testid={`s31-spenders-${index}`}>{spenders.map(party => (
          <div key={party.key}>
            <KeyName party={party} viewer={viewer} searching={searching} />
            {party.outside && <span className="s31-risk">Outside this multisig</span>}
            {party.agent && <span className="s31-risk">Known agent key</span>}
          </div>
        ))}{!spenders.length && "No spending keys listed"}</dd>
        <dt>Recipients</dt>
        <dd data-testid={`s31-recipients-${index}`}>{recipients.length ? recipients.map(party => (
          <div key={party.key}><KeyName party={party} viewer={viewer} searching={searching} /></div>
        )) : <b className="s31-risk">Any address</b>}</dd>
      </dl>
      <div className="s31-card-foot">
        <p className="s31-reference os-t-caption">Limit account<span data-testid={`s31-address-${index}`}><KeyLine>{item.address}</KeyLine></span></p>
        <details data-testid={`s31-keys-${index}`}>
          <summary className="os-t-label">Limit details</summary>
          <div className="s31-details os-t-body-small">
            <p>{windowNote(item.period)}</p>
            {vault ? <p>Vault {item.vaultIndex}<KeyLine>{vault}</KeyLine></p> : null}
            <p>{item.mint === "SOL" ? "Native SOL" : "Token mint"}{item.mint !== "SOL" ? <KeyLine>{item.mint}</KeyLine> : null}</p>
            <p>{item.amount} {item.mint === "SOL" ? "lamports" : "base units"} per cap</p>
          </div>
        </details>
        {onRemove ? <Button tone="line" small onClick={onRemove} testId={`s31-remove-${index}`}
          aria-label={`Review removal of ${cap} limit on Vault ${item.vaultIndex}, account ${item.address}`}>Review removal</Button> : null}
      </div>
      {onRemove && <p className="os-t-caption">Once approved and executed, removal ends this limit for all its spenders. Membership stays the same.</p>}
    </article>
  );
}
