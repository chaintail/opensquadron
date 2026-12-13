import type { ActionDetail, Quantity } from "./actionDetails.ts";
import { VENUE_WORDS } from "./words.ts";

function Terms({ name, value }: { name: string; value: Quantity }) {
  return <div>
    <span>{name} <bdi>{value.amount} {value.asset ?? "units"}</bdi></span>
    {value.raw_amount === null ? <span> · Precision unverified</span> : null}
    {value.mint !== "SOL" && <div className="os-t-caption">Mint <bdi>{value.mint ?? "unavailable"}</bdi> · {value.decimals} decimals</div>}
  </div>;
}

const names = {
  addMember: "Add member", removeMember: "Remove member", changeThreshold: "Change threshold",
  setTimeLock: "Set time lock", setRentCollector: "Change rent collector",
  addSpendingLimit: "Add spending limit", removeSpendingLimit: "Remove spending limit",
  approve: "Approve delegate", setAuthority: "Change authority", closeAccount: "Close account",
  assign: "Assign account", allocate: "Allocate account space",
};

function Instruction({ entry: a }: { entry: ActionDetail }) {
  switch (a.kind) {
    case "perp.open":
    case "perp.close":
      return <>
        <strong>{a.kind === "perp.open" ? "Open" : "Close"} {a.side} · <bdi>{a.market ?? "Market unavailable"}</bdi> · {VENUE_WORDS[a.venue]}</strong>
        {a.notional_usd && <div>{a.notional_usd} USD notional</div>}
        {a.size_base && <div>{a.size_base} base units</div>}
        {!a.size_base && !a.notional_usd && <div>Position size unspecified</div>}
        {a.collateral ? <Terms name="Collateral" value={a.collateral} /> : <div>No collateral amount specified on this order</div>}
        <div>Price limit {a.limit_price ?? "unavailable"} · {a.settle === "keeper" ? "Keeper request" : "Synchronous order"}</div>
        <div>Account <bdi>{a.account ?? "unavailable"}</bdi></div>
        {a.counterparty && <div>Other side · {a.counterparty.side} · <bdi>{a.counterparty.account ?? "unavailable"}</bdi></div>}
      </>;
    case "perp.collateral":
      return <>
        <strong>{VENUE_WORDS[a.venue]} · {a.stage === "conversion" ? "Convert for deposit" : a.direction === "deposit" ? "Deposit collateral" : "Withdraw collateral"}</strong>
        <Terms name={a.stage === "deposit" ? "Same deposit" : "Amount"} value={a.quantity} />
        <div>Account <bdi>{a.account ?? "unavailable"}</bdi></div>
      </>;
    case "perp.account":
      return <>
        <strong>{a.operation === "create" ? "Create" : "Close"} {VENUE_WORDS[a.venue]} account</strong>
        <div><bdi>{a.account ?? "Account unavailable"}</bdi></div>
        {a.rent_recipient && <div>Rent recipient <bdi>{a.rent_recipient}</bdi></div>}
      </>;
    case "transfer":
      return <>
        <strong>{a.quantity.mint === "SOL" ? "SOL transfer" : "Token account transfer"}</strong>
        <Terms name="Amount" value={a.quantity} />
        <div>From <bdi>{a.from ?? "unavailable"}</bdi></div>
        <div>To <bdi>{a.to ?? "unavailable"}</bdi></div>
      </>;
    case "swap":
      return <>
        <strong>Swap · <bdi>{a.route ?? "Route unavailable"}</bdi></strong>
        <Terms name="Input" value={a.input} />
        <Terms name="Minimum output" value={a.minimum_output} />
      </>;
    case "config": return <>{names[a.operation]} · See the proposal for the terms.</>;
    case "system.takeover":
    case "token.authority":
      return <>
        <strong>{names[a.operation]}</strong>
        <div>Account <bdi>{a.account ?? "unavailable"}</bdi></div>
        {a.to && <div>Target <bdi>{a.to}</bdi></div>}
      </>;
    case "unknown": return <>Unrecognized instruction · Effects unknown. Program <bdi>{a.program ?? "unavailable"}</bdi></>;
    case "memo": return <>Memo · Text omitted</>;
    case "compute.budget": return <>Compute budget</>;
    case "token.account.create": return <>Token account setup</>;
    case "account.create": return <>Account setup</>;
  }
}

export function ActionDetails({ entries, index }: { entries: ActionDetail[]; index: string }) {
  const deposit = entries.some(entry => entry.kind === "perp.collateral" && entry.stage === "conversion");
  return (
    <details className="s15-action-details os-t-body-small" data-testid={"s15-row-" + index + "-details"}>
      <summary aria-label={"View actions for proposal #" + index}>View actions in order</summary>
      <p className="os-t-caption">
        {deposit ? "Conversion and deposit use the same collateral. Count it once." :
          "Read each amount separately. Instructions can move the same funds more than once."}{" "}
        Execution confirms the proposal. Fills, fees and balance changes are unverified here.
      </p>
      <ol>{entries.map(a => <li key={a.position}><Instruction entry={a} /></li>)}</ol>
    </details>
  );
}
