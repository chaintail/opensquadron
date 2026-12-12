import { useState } from "react";
import { rawToExact, shortKey } from "@opensquadron/ui-web";
import type { Network } from "../../app/settings.ts";
import type { Prepared } from "./engine.ts";
import { HoldCreate } from "./HoldCreate.tsx";
import { feeText, lockText } from "./model.ts";
import type { Quote } from "./quote.ts";
import { ADDED, WORDS } from "./words.ts";

export const networkName = (network: Network) => network === "devnet" ? "Devnet" : "Mainnet";
const sol = (raw: string) => feeText(rawToExact(raw, 9));

/** Every figure and permission comes from checked bytes or the two verified simulations. */
export function Review({ value, quote, walletName, network, onConfirm }: {
  value: Prepared;
  quote: Quote;
  walletName: string;
  network: Network;
  onConfirm: () => void;
}) {
  const [accepted, setAccepted] = useState(false);
  const carried = value.checked.squads[0]!.decoded;
  if (carried.name !== "multisig_create_v2") return <p role="alert">{ADDED.notCarried}</p>;
  const create = carried.args;
  const voters = create.members.filter((member) => member.mask & 2).length;
  const who = create.members.find((member) => member.key === value.prepared.feePayer)!;
  const warnings: string[] = [];
  if (voters === 1) warnings.push("One key controls every vote. Losing it would block all future approvals.");
  else if (create.threshold <= voters / 2) warnings.push(`Just ${create.threshold} of ${voters} voting keys can approve a transfer.`);
  if (!(who.mask & 2)) warnings.push("You won’t be able to vote on transfers or changes to your own permissions.");
  if (!create.timeLock) warnings.push("An approved transfer can be executed immediately.");
  if (!create.rentCollector) warnings.push("Proposal rent will stay locked until members configure a collector.");

  return <>
    <div className="s04-review-total">
      <span className="os-t-label">Estimated cost on {networkName(network)}</span>
      <strong data-testid="s04-total" data-numeric="">{sol(quote.total)}</strong>
    </div>
    <dl className="s04-kv os-t-label" data-testid="s04-sign-summary">
      <dt>{WORDS.creationFee}</dt><dd data-numeric="">{feeText(quote.fee.sol)}</dd>
      <dt>Account rent</dt><dd data-numeric="">{sol(quote.rent)}</dd>
      <dt>Network fee</dt><dd data-numeric="">{sol(quote.network)}</dd>
      <dt className="s04-kv-divider">Wallet balance</dt><dd className="s04-kv-divider" data-numeric="">{sol(quote.balance)}</dd>
      <dt>{WORDS.members}</dt><dd>{ADDED.summaryMembers(create.members.length)}</dd>
      <dt>{WORDS.threshold}</dt><dd>{create.threshold} of {voters}</dd>
      <dt>{WORDS.timeLock}</dt><dd>{lockText(create.timeLock)}</dd>
      <dt>{WORDS.rentCollector}</dt><dd>{create.rentCollector === null ? WORDS.none : WORDS.vault0}</dd>
    </dl>
    <p className="s04-sub os-t-caption">Rent funds the new account. The program charges its current fee when the transaction lands.</p>
    <h3 className="s04-review-title os-t-label">Check each wallet</h3>
    <ul className="s04-review-members" data-testid="s04-sign-members">
      {create.members.map(({ key, mask }, i) => (
        <li key={key}>
          <span className="os-t-caption"><b>{key === who.key ? "You" : `Member ${i + 1}`}</b> · {[mask & 1 ? WORDS.propose : "", mask & 2 ? WORDS.vote : "", mask & 4 ? WORDS.execute : ""].filter(Boolean).join(" · ")}</span>
          <span className="os-t-mono-small">{key}</span>
        </li>
      ))}
    </ul>
    <p className="s04-sub os-t-caption">Only members can change these rules. {voters === create.threshold && voters > 1 ? "Every voter must stay available." : "There’s no separate recovery key."}</p>
    <details className="s04-details">
      <summary>New squadron address</summary>
      <span className="os-t-mono-small">{value.multisig}</span>
      {create.rentCollector && <><p className="os-t-label">Vault 0</p><span className="os-t-mono-small">{create.rentCollector}</span></>}
    </details>
    {warnings.length > 0 && <div className="s04-note s04-note--review">
      {warnings.map((warning) => <p key={warning} className="os-t-label">{warning}</p>)}
      <label className="s04-ack os-t-label">
        <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} data-testid="s04-risk-ack" />
        I understand these choices.
      </label>
    </div>}
    <div className="s04-review-action">
      <HoldCreate label={ADDED.holdCreate} accessible={`${ADDED.holdCreate} squadron`} onConfirm={onConfirm}
        disabled={warnings.length > 0 && !accepted} waitForSheet testId="s04-hold" />
    </div>
    <p className="s04-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(who.key))}</p>
  </>;
}
