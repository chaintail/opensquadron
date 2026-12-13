import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { HashText } from "./parts.tsx";
import type { PendingPolicy } from "./protocol.ts";
import { draftFrom } from "./model.ts";
import { W } from "./words.ts";

function rules(body: PolicyBody) {
  const d = draftFrom(body);
  return {
    "Monthly spend": "$" + body.monthlySpendUsd,
    "Minimum runway": W.months(d.minRunwayMonths),
    "Single asset limit": d.maxSingleAssetPct + "%",
    "Price tolerance": d.maxExecutionDiscountPct + "%",
    "Price source gap": d.maxProviderSpreadPct + "%",
    "Pool impact limit": d.maxPoolImpactPct + "%",
    "Hedge bands": body.hedgeBandPct.map(b => b.symbol + " " + W.band(b.min, b.max)).join(", ") || W.none,
    "Leverage limit": body.maxLeverage + "×",
    "Agent may propose": body.agent.mayPropose ? W.yes : W.no,
    "Proposals per day": d.maxProposalsPerDay,
    "Agent actions": body.agent.actions.join(", ") || W.none,
    "Allowed programs": body.allowedPrograms === undefined ? "No restriction in this policy" : body.allowedPrograms.join(", ") || W.none,
  };
}

/** Display every signed rule, including the fields the inline editor preserves. */
export function RuleComparison({ body, previous }: { body: PolicyBody; previous: Policy | null }) {
  const prior = previous ? rules(previous) : null;
  const fields = Object.entries(rules(body)).map(([name, next]) => {
    const was = prior?.[name as keyof typeof prior];
    return {
      changed: next !== was,
      row: <div key={name}><dt className="os-t-caption">{name}</dt>
        <dd className="os-t-label">{was !== undefined && next !== was ? <><span>{was}</span> → </> : null}{next}</dd></div>,
    };
  });
  const changed = fields.filter(f => f.changed), rest = fields.filter(f => !f.changed);
  return <div className="pl-diff" data-testid="s23-diff">
    {changed.length ? <dl>{changed.map(f => f.row)}</dl> : <p className="os-t-body">Only the version changes.</p>}
    {rest.length ? <details><summary className="os-t-label">{rest.length} unchanged rules</summary>
      <dl>{rest.map(f => f.row)}</dl></details> : null}
  </div>;
}

export function PendingCard({ pending, active, now, wallet, suspended }: {
  pending: PendingPolicy; active: Policy | null; now: number; wallet: string | null; suspended: boolean;
}) {
  const { approval: a, policy } = pending;
  const expired = a.expiresAt <= now;
  const counts = "signers" in a ? a : null;
  const unavailable = !counts || a.storedAt > now;
  const signed = counts && wallet && counts.signers.includes(wallet);
  return <section className="pl-pending os-card" data-testid="s23-pending" aria-labelledby="s23-pending-title">
    <div className="pl-pending__head">
      <h2 className="os-t-heading" id="s23-pending-title">v{policy.version} {expired ? "expired" : unavailable ? "unverified" : "awaiting signatures"}</h2>
      <HashText hash={policy.hash} testId="s23-pending-hash" />
    </div>
    <p className="os-t-body">{active ? "Version " + active.version + (suspended ? " is suspended." : " remains active.") : "No policy is active yet."}{" "}
      {expired ? "Refresh to check for a replacement." : unavailable ? "Refresh when membership can be verified."
        : <>The server reports {counts.validSignatures} of {counts.threshold} signatures.{signed ? " You’ve signed." : ""}</>}</p>
    <RuleComparison body={policy} previous={active} />
    <details className="pl-proof">
      <summary className="os-t-label">Signers, expiry and hash</summary>
      <p className="os-t-caption">Expires {new Date(a.expiresAt).toLocaleString("en-US", {
        timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short",
      })} ET</p>
      <p className="os-t-caption">Primary signer verified on this device</p>
      <p className="os-t-mono">{policy.signedBy}</p>
      {counts?.signers.filter(key => key !== policy.signedBy).map(key => <p className="os-t-mono" key={key}>Reported by server · {key}</p>)}
      <p className="os-t-caption">Policy hash</p>
      <p className="os-t-mono">{policy.hash}</p>
    </details>
  </section>;
}
