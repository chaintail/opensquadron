import { useEffect, useState } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Button, Sheet, shortKey } from "@opensquadron/ui-web";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { useSettings } from "../../app/index.ts";
import { SigningNetworkError } from "../../app/cluster.ts";
import { useAccountBalances } from "../../data/api/index.ts";
import { transferIssues, transferPair } from "./readTransfers.ts";
import { tokenTargets, transferVaults, type Vault } from "./vaultTransfers.ts";
import { Account, Time, TransferResults } from "./TransferResults.tsx";

type Scope = { multisig: string; vault: Vault };
type Targets = NonNullable<ReturnType<typeof tokenTargets>>;

function TokenAccounts({ multisig, vault, reload }: Scope & { reload: () => void }) {
  const { settings } = useSettings();
  const [connection] = useState(settings);
  // This component is keyed by the exact vault address, not a live display name.
  const [scope] = useState(vault);
  const { refetch } = useAccountBalances({ multisig, vaultIndex: vault.index }, { enabled: false });
  const [observation, setObservation] = useState<{ rows: Targets; at: number } | { error: string }>();
  const [selected, setSelected] = useState("");

  // Mounted only on an explicit request for this vault. Never consume a previously
  // cached balance as evidence that a token account was checked here.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        await transferPair(connection, signal);
        const result = await refetch();
        if (signal.aborted) return;
        const rows = result.isSuccess && result.fetchStatus === "idle" && tokenTargets(scope, result.data);
        if (!rows) setObservation({ error: "Could not verify token accounts for this vault with both providers." });
        else setObservation({ rows, at: result.dataUpdatedAt });
      } catch (error) {
        if (!signal.aborted) setObservation({ error: error instanceof SigningNetworkError && error.reason === "wrongCluster"
          ? transferIssues.network : transferIssues.offline });
      }
    }
    queueMicrotask(() => { if (!signal.aborted) void load(); });
    return () => controller.abort();
  }, [connection, refetch, scope]);

  if (!observation) return <p role="status">Checking token accounts for this vault…</p>;
  if ("error" in observation || !observation.rows.length) return (
    <div className="s15-form">
      <p role="status">{"error" in observation ? observation.error : "No supported token accounts were verified for this vault."}</p>
      <Button onClick={reload}>Retry token accounts</Button>
    </div>
  );
  const target = observation.rows.find(row => row.address === selected);
  return (
    <>
      <label className="s15-field os-t-label">
        Token account
        <select value={selected} onChange={e => setSelected(e.target.value)} className="s15-input" data-testid="s15-transfer-token">
          <option value="">Choose an account</option>
          {observation.rows.map(row => (
            <option key={row.address} value={row.address}>{shortKey(row.address)} · Mint {shortKey(row.mint)}</option>
          ))}
        </select>
      </label>
      <div className="s15-transfer-actions">
        <span className="os-t-caption">Accounts checked <Time at={observation.at} /></span>
        <Button onClick={reload}>Refresh accounts</Button>
      </div>
      {target ? (
        <>
          <Account label={target.associated ? "Associated token account" : "Other token account"} address={target.address} />
          <Account label="Mint" address={target.mint} />
          <p className="os-t-caption">
            {target.program === TOKEN_PROGRAM ? "SPL Token" : "Token-2022"} · {target.decimals} decimals · Slot {target.slot}
            {target.frozen ? " · Frozen" : ""}
          </p>
          <TransferResults key={target.address} target={target} />
        </>
      ) : null}
    </>
  );
}

function AccountChoice({ multisig, vault }: Scope) {
  const [tokens, setTokens] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <>
      <Account label="SOL vault" address={vault.address} />
      <div className="s15-transfer-actions" role="group" aria-label="Account type">
        <Button onClick={() => setTokens(false)} aria-pressed={!tokens} testId="s15-transfer-sol">SOL vault</Button>
        <Button onClick={() => setTokens(true)} aria-pressed={tokens} testId="s15-transfer-tokens">Token accounts</Button>
      </div>
      {tokens ? (
        <TokenAccounts key={revision} multisig={multisig} vault={vault} reload={() => setRevision(n => n + 1)} />
      ) : <TransferResults target={{ kind: "sol", address: vault.address }} />}
    </>
  );
}

function Inspector({ multisig, vaults }: { multisig: string; vaults: Vault[] }) {
  const { pair, settings } = useSettings();
  const [index, setIndex] = useState(vaults[0]?.index);
  const vault = vaults.find(v => v.index === index);
  return (
    <div className="s15-form s15-transfers os-t-body">
      <p>Check direct transfers beyond executed proposals. These results stay out of exports.</p>
      <p className="os-t-caption" data-testid="s15-transfer-source">
        {settings.network === "devnet" ? "Devnet" : "Mainnet"} · Read only · Finalized history
        {pair.ok ? <> · {pair.pair.map(url => new URL(url).hostname).join(" + ")}</> : null}
      </p>
      {!pair.ok ? <p role="alert">Choose two independent RPC providers in Settings to check transfers.</p>
        : !vault ? <p role="alert">The vault address could not be verified for this squadron. Refresh Activity.</p>
        : (
          <>
            <p className="os-t-caption">Only single SOL or checked token instructions show amounts. They do not prove net changes, fees or who owned a token account at that time.</p>
            {vaults.length > 1 ? (
              <label className="s15-field os-t-label">
                Vault
                <select data-testid="s15-transfer-vault" value={index} onChange={e => setIndex(Number(e.target.value))} className="s15-input">
                  {vaults.map(v => <option key={v.index} value={v.index}>Vault {v.index}{v.name ? ` · ${v.name}` : ""}</option>)}
                </select>
              </label>
            ) : <strong data-testid="s15-transfer-fixed">Vault {vault.index}{vault.name ? ` · ${vault.name}` : ""}</strong>}
            <AccountChoice key={vault.address} multisig={multisig} vault={vault} />
          </>
        )}
    </div>
  );
}

export function VaultTransfers({ snapshot, multisig, filter }: {
  snapshot: SquadronSnapshot; multisig: string; filter: number | "all";
}) {
  const [open, setOpen] = useState(false);
  const vaults = open ? transferVaults(snapshot, multisig, filter) : [];
  return (
    <>
      <button className="s15-find os-t-caption" type="button" aria-haspopup="dialog" aria-expanded={open}
        data-testid="s15-vault-transfers" onClick={() => setOpen(true)}>Vault transfers</button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Vault transfers" label="Vault transfers" testId="s15-transfers">
        {open ? <Inspector key={vaults.map(v => v.address).join()} multisig={multisig} vaults={vaults} /> : null}
      </Sheet>
    </>
  );
}
