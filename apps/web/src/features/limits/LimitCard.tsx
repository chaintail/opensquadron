import type { SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";
import { Button, Glyph, shortKey } from "@opensquadron/ui-web";
import { amountText } from "../members/model.ts";
import { W } from "../members/words.ts";
import { windowNote } from "./model.ts";

function KeyLine({ children }: { children: string }) {
  return <span className="s31-key os-t-mono-small">{children}</span>;
}

/** The program only rolls a window forward when somebody spends. Avoid projecting today's balance. */
export function LimitCard({ item, index, snapshot, names, onRemove }: {
  item: SpendingLimitView;
  index: number;
  snapshot: SquadronSnapshot;
  names: ReadonlyMap<string, string>;
  onRemove: (() => void) | null;
}) {
  const vault = snapshot.vaults.find((v) => v.index === item.vaultIndex);
  const spenders = item.members.map((key) => ({ key, member: snapshot.members.find((m) => m.key === key) }));
  const cap = amountText(item.mint, item.amount);
  const raw = BigInt(item.amount);
  const left = BigInt(item.remaining);
  // Only the fill ratio of the decorative bar is quantized. The text always has full precision.
  const ratio = raw > 0n && left <= raw ? Number(10_000n * left / raw) : null;
  return (
    <article className="os-card s31-limit" data-testid={`s31-limit-${index}`}>
      <div className="sx-row">
        <p className="s31-vault os-t-label"><Glyph name="cube" />Vault {item.vaultIndex}</p>
        <span className="os-t-caption">{W.per[item.period]}</span>
      </div>
      <h2 className="s31-amount">{cap}</h2>
      <div className="s31-meter">
        {ratio !== null ? <progress aria-hidden="true" value={ratio} max={10_000} /> : null}
        <div className="sx-row os-t-body-small">
          <span>Recorded remaining</span>
          <strong>{amountText(item.mint, item.remaining)}</strong>
        </div>
        {item.period !== "oneTime" ? <p className="os-t-caption">The recorded amount resets on the next use after each window.</p>
          : left === 0n ? <p className="os-t-caption">This one-time cap is exhausted.</p> : null}
      </div>
      <dl className="s31-facts os-t-body-small">
        <dt>Can spend</dt>
        <dd>{spenders.map(({ key, member }) => (
          <div key={key}>
            <b>{names.get(key) || shortKey(key)}</b>
            {!member ? <span className="s31-risk">Outside this multisig</span> : member.kind === "agent" ? <span className="s31-risk">Agent can spend</span> : null}
          </div>
        ))}</dd>
        <dt>Can pay</dt>
        <dd>{item.destinations.length ? item.destinations.map((key) => <div key={key}>{names.get(key) || shortKey(key)}</div>) : <b className="s31-risk">Any address</b>}</dd>
      </dl>
      <div className="s31-card-foot">
        <details data-testid={`s31-keys-${index}`}>
          <summary className="os-t-label">Limit details</summary>
          <div className="s31-details os-t-body-small">
            <p>{windowNote(item.period)}</p>
            <p>Limit account<KeyLine>{item.address}</KeyLine></p>
            {vault ? <p>Vault {item.vaultIndex}<KeyLine>{vault.address}</KeyLine></p> : null}
            <p>{item.mint === "SOL" ? "Native SOL" : "Token mint"}{item.mint !== "SOL" ? <KeyLine>{item.mint}</KeyLine> : null}</p>
            <p>{item.amount} {item.mint === "SOL" ? "lamports" : "base units"} per cap</p>
            <p>Spending keys{item.members.map((key) => <KeyLine key={key}>{key}</KeyLine>)}</p>
            {item.destinations.length ? <p>Recipient addresses{item.destinations.map((key) => <KeyLine key={key}>{key}</KeyLine>)}</p> : null}
          </div>
        </details>
        {onRemove ? <Button tone="line" small onClick={onRemove} testId={`s31-remove-${index}`} aria-label={`Review removal of ${cap} from vault ${item.vaultIndex}`}>Review removal</Button> : null}
      </div>
    </article>
  );
}
