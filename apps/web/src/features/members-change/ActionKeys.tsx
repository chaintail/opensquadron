import type { ConfigAction, SquadronSnapshot } from "@opensquadron/contracts";
import { verifiedSymbol, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import { amountText } from "../members/model.ts";
import { W } from "../members/words.ts";
import type { CreateInput } from "./engine.ts";

/** Base-unit authorization is never rounded for display. */
export function exactUnits(raw: string, decimals: number): string {
  const digits = raw.padStart(decimals + 1, "0");
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return digits.slice(0, digits.length - decimals) + (fraction ? "." + fraction : "");
}

function AddressList({ keys }: { keys: readonly string[] }) {
  return <>{keys.map((key) => <span className="os-t-mono-small" key={key}>{key}</span>)}</>;
}

/** Full keys are visible alongside human-readable labels. A removal names the actual limit account. */
export function ActionKeys({ action, snapshot, precision }: {
  action: ConfigAction;
  snapshot: SquadronSnapshot;
  precision?: CreateInput["precision"];
}) {
  const address = action.op === "removeMember" ? action.oldMember
    : action.op === "addMember" ? action.newMember.key
    : action.op === "setRentCollector" ? action.newRentCollector : null;
  if (address) return <p className="wc-key-full os-t-mono-small">{address}</p>;
  if (action.op !== "removeSpendingLimit" && action.op !== "addSpendingLimit") return null;
  const limit = action.op === "removeSpendingLimit" ? snapshot.spendingLimits.find((l) => l.address === action.spendingLimit) : action;
  if (!limit) return null;
  const vault = snapshot.vaults.find((v) => v.index === limit.vaultIndex);
  const decimals = precision?.mint === limit.mint ? precision.decimals : undefined;
  const symbol = decimals === undefined ? undefined : limit.mint === WRAPPED_SOL_MINT ? "WSOL" : verifiedSymbol(limit.mint, decimals);
  return (
    <dl className="wc-keys os-t-body-small">
      {action.op === "removeSpendingLimit" ? <><dt>Remove limit</dt><dd><AddressList keys={[action.spendingLimit]} /></dd></> : null}
      <dt>Vault {limit.vaultIndex}</dt>
      <dd>{vault ? <AddressList keys={[vault.address]} /> : "Address unavailable"}</dd>
      <dt>Cap shared by all listed keys</dt>
      <dd>
        <b>{decimals === undefined ? amountText(limit.mint, limit.amount) : exactUnits(limit.amount, decimals) + " " + (symbol ?? "tokens")} {W.per[limit.period]}</b>
        <span>{limit.amount} {limit.mint === "SOL" ? "lamports" : "base units"}</span>
        {limit.mint !== "SOL" ? <AddressList keys={[limit.mint]} /> : null}
      </dd>
      <dt>Can spend without a vote or time lock</dt>
      <dd><AddressList keys={limit.members} /></dd>
      <dt>Recipient addresses</dt>
      <dd>{limit.destinations.length ? <AddressList keys={limit.destinations} /> : <strong className="wc-unrestricted">Any address</strong>}</dd>
    </dl>
  );
}
