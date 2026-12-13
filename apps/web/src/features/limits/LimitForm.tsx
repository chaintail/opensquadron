import { useEffect, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import type { SquadronSnapshot, SpendingLimitPeriod } from "@opensquadron/contracts";
import { useGrantReview } from "../members-change/GrantReview.tsx";
import type { useAgentRoles } from "../../data/live/useAgentRoles.ts";
import { Button, shortKey } from "@opensquadron/ui-web";
import { ReadErrorText } from "../../app/index.ts";
import { VERIFIED_TOKENS, WRAPPED_SOL_MINT, verifiedSymbol } from "../../data/live/tokens.ts";
import { W } from "../members/words.ts";
import { timeLockText } from "../members/model.ts";
import { exactUnits } from "../members-change/ActionKeys.tsx";
import { mintPrecision, verifiedAccounts } from "../members-change/engine.ts";
import type { Device } from "../members-change/engine.ts";
import { blankDraft, chosenMint, PERIODS, rawUnits, recipients, terms, windowNote } from "./model.ts";
import type { Draft, Grant, Precision } from "./model.ts";

type Read = { mint: string; device: Device; slot: number } & ({ ok: true; decimals: number } | { ok: false; error: unknown });

/** Match the input, the reader pair and the active read. A late response cannot bless a different mint. */
function usePrecision(device: Device, mint: string | null, slot: number) {
  const [result, setResult] = useState<Read | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!mint || mint === "SOL") return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const [info] = await verifiedAccounts(device, [mint], slot);
        if (!info) throw new Error("No mint account was found.");
        const decimals = mintPrecision(info, mint);
        if (current) setResult({ mint, device, slot, ok: true, decimals });
      } catch (error) {
        if (current) setResult({ mint, device, slot, ok: false, error });
      }
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [device, mint, slot, attempt]);
  const match = result && result.device === device && result.mint === mint && result.slot === slot ? result : null;
  const precision: Precision | null = mint === "SOL" ? { mint, decimals: 9 } : match?.ok ? { mint: match.mint, decimals: match.decimals } : null;
  return { precision, failed: match && !match.ok ? match : null, retry: () => { setResult(null); setAttempt((n) => n + 1); } };
}

export function Policy({ snapshot }: { snapshot: SquadronSnapshot }) {
  return (
    <div className="s31-policy os-t-body-small">
      <h2 className="os-t-label">When changes take effect</h2>
      <p>A proposal needs {snapshot.threshold} {snapshot.threshold === 1 ? "approval" : "approvals"}
        {snapshot.timeLockSec ? `, a ${timeLockText(snapshot.timeLockSec)} wait,` : ""} and execution.
        Until then, existing limits still apply.</p>
    </div>
  );
}

export function LimitForm({ snapshot, device, names, onReview, blocked, onCancel, roles, account }: {
  roles: ReturnType<typeof useAgentRoles>;
  account: string | null;
  snapshot: SquadronSnapshot;
  device: Device;
  names: ReadonlyMap<string, string>;
  onReview: (action: Grant, precision: Precision) => void;
  blocked: boolean;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => blankDraft(snapshot));
  const patch = (values: Partial<Draft>) => setDraft((d) => ({ ...d, ...values }));
  const mint = chosenMint(draft);
  const { precision, failed, retry } = usePrecision(device, mint, snapshot.slot);
  const grants = useGrantReview(roles, draft.members, account);
  const checked = terms(draft, snapshot, precision);
  const amount = precision && rawUnits(draft.amount, precision.decimals);
  const allowed = recipients(draft);
  const vault = snapshot.vaults.find((v) => v.index === draft.vaultIndex);
  const symbol = precision && (mint === WRAPPED_SOL_MINT ? "WSOL" : verifiedSymbol(precision.mint, precision.decimals));
  const title = symbol ?? (mint ? shortKey(mint) : "tokens");

  return (
    <form className="s31-grid" data-testid="s31-form" onSubmit={(event) => {
      event.preventDefault();
      if (grants.problem || blocked || !checked.ok || !precision) return;
      // Squads derives the allowance PDA from a public seed. There is no new signer or secret.
      const createKey = new PublicKey(crypto.getRandomValues(new Uint8Array(32))).toBase58();
      onReview({ op: "addSpendingLimit", createKey, ...checked.value }, precision);
    }}>
      <div className="s31-stack">
        <fieldset className="os-card s31-fields" disabled={blocked}>
          <legend className="os-sr">Spending cap</legend>
          <div className="s31-field-grid">
            <label className="s31-field os-t-label">Vault
              <select className="os-t-body" data-testid="s31-vault" value={draft.vaultIndex ?? ""} onChange={(e) => {
                const selected = snapshot.vaults.find((v) => String(v.index) === e.target.value);
                patch({ vaultIndex: selected?.index ?? null, amount: "", unrestricted: false });
              }}>
                {snapshot.vaults.map((v) => <option value={v.index} key={v.index}>Vault {v.index}</option>)}
              </select>
            </label>
            <label className="s31-field os-t-label">Token
              <select data-testid="s31-token" className="os-t-body" value={draft.mint}
                onChange={(e) => patch({ mint: e.target.value, amount: "", custom: "", unrestricted: false })}>
                {[...VERIFIED_TOKENS.values()].map((t) => <option key={t.mint} value={t.mint}>{t.mint === WRAPPED_SOL_MINT ? "WSOL" : t.symbol}</option>)}
                <option value="custom">Custom mint</option>
              </select>
            </label>
          </div>
          {vault ? <p className="os-t-caption">Vault address<span className="s31-key os-t-mono-small">{vault.address}</span></p> : null}
          {draft.mint === "custom" ? (
            <label className="s31-field os-t-label">Token mint address
              <input data-testid="s31-custom" className="os-t-mono-small" spellCheck={false} autoCapitalize="off" autoComplete="off"
                value={draft.custom} onChange={(e) => patch({ custom: e.target.value, amount: "", unrestricted: false })} />
            </label>
          ) : null}
          {mint !== "SOL" ? <div className="os-t-caption" role="status" data-testid="s31-precision">
            {!mint ? "Enter a valid token mint address." : failed ? (
              <><ReadErrorText error={failed.error} fallback="Could not verify an initialized token mint." /> <button type="button" className="sx-link os-t-label" onClick={retry}>Try again</button></>
            ) : precision ? (
              <>{symbol ? `${symbol} · ` : "Unlisted mint · "}{precision.decimals} decimals<span className="s31-key os-t-mono-small">{mint}</span></>
            ) : "Checking the mint with both endpoints…"}
          </div> : null}
          <label className="s31-field os-t-label">Shared cap
            <input data-testid="s31-amount" className="os-t-body" type="text" inputMode="decimal" autoComplete="off" placeholder="0"
              disabled={!precision} value={draft.amount} aria-invalid={!!draft.amount && !amount?.ok}
              aria-describedby="s31-units" onChange={(e) => patch({ amount: e.target.value })} />
          </label>
          <p className="os-t-caption" id="s31-units" data-testid="s31-units">
            {amount?.ok ? `${amount.value} ${mint === "SOL" ? "lamports" : "base units"}` : draft.amount && amount ? amount.reason : "A cap does not reserve any funds."}
          </p>
          <label className="s31-field os-t-label">Spending window
            <select data-testid="s31-period" className="os-t-body" value={draft.period} onChange={(e) => patch({ period: e.target.value as SpendingLimitPeriod })}>
              {Object.entries(PERIODS).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <p className="os-t-caption">{windowNote(draft.period)}</p>
        </fieldset>

        <fieldset className="os-card s31-fields" disabled={blocked}>
          <legend className="os-sr">Authorized members</legend>
          <div>
            <h2 className="os-t-heading">Who can spend?</h2>
            <p className="os-t-body-small">Each selected member can use the shared cap without a vote or time lock.</p>
            <p className="os-t-caption" data-testid="s31-member-note">
              {roles.status === "checking" ? "Checking registered agent access…"
                : "Check who controls each key. Known agents are excluded. On-chain permissions alone can’t identify other agents."}
            </p>
          </div>
          <div className="s31-choices">
            {snapshot.members.filter((member) => roles.status !== "checking" && member.kind === "human" && !roles.known.includes(member.key)).map(({ key }) => (
              <label key={key} className="s31-choice">
                <input type="checkbox" data-testid={`s31-member-${key}`} checked={draft.members.includes(key)}
                  onChange={(e) => patch({ members: e.target.checked ? [...draft.members, key] : draft.members.filter((k) => k !== key) })} />
                <span className="os-t-label">{names.get(key) || shortKey(key)}<span className="s31-key os-t-mono-small">{key}</span></span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="os-card s31-fields" disabled={blocked}>
          <legend className="os-sr">Recipient scope</legend>
          <h2 className="os-t-heading">Who can they pay?</h2>
          <label className="s31-field os-t-label">Recipient addresses
            <textarea data-testid="s31-destinations" className="os-t-mono-small" spellCheck={false} autoCapitalize="off" autoComplete="off"
              disabled={draft.unrestricted} rows={3} value={draft.destinations} aria-describedby="s31-destination-help"
              aria-invalid={!!draft.destinations && !allowed.ok} onChange={(e) => patch({ destinations: e.target.value })} />
          </label>
          <p id="s31-destination-help" className="os-t-caption">{draft.destinations && !allowed.ok ? allowed.reason : "Use recipient wallet addresses, one per line. For tokens, use the account owner’s address."}</p>
          <label className="s31-choice">
            <input data-testid="s31-unrestricted" type="checkbox" checked={draft.unrestricted} onChange={(e) => patch({ unrestricted: e.target.checked })} />
            <span className="os-t-label">Allow payments to any address</span>
          </label>
          {draft.unrestricted ? <p className="s31-risk os-t-body-small" role="alert">Every spender could send the entire remaining cap to themselves. The recipient list above will be ignored.</p> : null}
        </fieldset>
      </div>
      <aside className="os-card s31-side">
        <div>
          <h2 className="os-t-label">Proposed limit</h2>
          <p className="s31-amount">{amount?.ok && precision ? `${exactUnits(amount.value, precision.decimals)} ${title}` : "—"}</p>
          <p className="os-t-caption">{W.per[draft.period]} · Vault {draft.vaultIndex}</p>
        </div>
        <div className="s31-policy os-t-body-small">
          <p>{draft.members.length ? draft.members.map((key) => names.get(key) || shortKey(key)).join(", ") : "No spenders selected"}</p>
          <p className={draft.unrestricted ? "s31-risk" : ""}>{draft.unrestricted ? "Can pay any address" : allowed.ok ? `${allowed.value.length} approved recipient${allowed.value.length === 1 ? "" : "s"}` : "No valid recipient list"}</p>
        </div>
        <Policy snapshot={snapshot} />
        <div className="s31-submit">
          {grants.problem ? <div role="status" className="s31-risk os-t-body-small">
            <p>{grants.problem}</p>
            {grants.controls}
          </div> : null}
          <Button tone="primary" type="submit" wide disabled={!checked.ok || blocked || !!grants.problem} testId="s31-review">Review proposal</Button>
          {!checked.ok && !failed ? <p role="status" className="os-t-caption">{checked.reason}</p> : null}
          <button type="button" className="sx-link os-t-label" onClick={onCancel}>Cancel</button>
        </div>
      </aside>
    </form>
  );
}
