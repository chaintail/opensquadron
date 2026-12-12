/**
 * Connection settings: the network, the two RPC endpoints the signing path compares, and the
 * optional server. Opened from the identity sheet (see IdentityControl.tsx).
 */
import { useState } from "react";
import type { FormEvent } from "react";
import { useSettings } from "./SettingsProvider.tsx";
import { NETWORKS, PUBLIC_RPC } from "./settings.ts";
import type { Network } from "./settings.ts";

const button = "os-press os-target rounded-md border border-line-strong px-3 text-sm text-text-primary";
const input = "os-target w-full min-w-0 rounded-md border border-line-strong bg-surface-inset px-3 text-sm text-text-primary";

export function ConnectionForm({ onSaved }: { onSaved(): void }) {
  const { settings, update } = useSettings();
  const [network, setNetwork] = useState(settings.network);
  const [primary, setPrimary] = useState(settings.rpcPrimary ?? "");
  const [secondary, setSecondary] = useState(settings.rpcSecondary ?? "");
  const [server, setServer] = useState(settings.serverUrl);
  const [error, setError] = useState("");
  function save(event: FormEvent) {
    event.preventDefault();
    const result = update({ network, rpcPrimary: primary, rpcSecondary: secondary, serverUrl: server });
    if (result.ok) onSaved();
    else setError(result.error.problem === "sameHost" ? "Use RPC endpoints from two different providers." : `Check ${result.error.field}. Use an HTTPS URL.`);
  }
  return <form onSubmit={save} className="flex min-w-0 flex-col gap-3">
    <label className="flex flex-col gap-1 text-sm text-text-secondary">Network
      <select className={input} value={network} onChange={e => {
        const next = e.target.value as Network;
        setNetwork(next);
        setPrimary(next === settings.network ? settings.rpcPrimary ?? "" : "");
        setSecondary(next === settings.network ? settings.rpcSecondary ?? "" : "");
      }}>
        {NETWORKS.map(n => <option key={n} value={n}>{NETWORK_NAME[n]}</option>)}
      </select>
    </label>
    <label className="flex flex-col gap-1 text-sm text-text-secondary">Primary RPC endpoint
      <input className={input} value={primary} placeholder={PUBLIC_RPC[network]} onChange={e => setPrimary(e.target.value)} />
    </label>
    <label className="flex flex-col gap-1 text-sm text-text-secondary">Second RPC endpoint
      <input className={input} value={secondary} onChange={e => setSecondary(e.target.value)} />
    </label>
    <label className="flex flex-col gap-1 text-sm text-text-secondary">Server URL (optional)
      <input className={input} value={server} onChange={e => setServer(e.target.value)} />
    </label>
    <p className="m-0 text-sm text-text-secondary">{network === "devnet" ? "Devnet uses its public endpoint. Add another independent Devnet provider to sign." : "We check the network and accounts with two independent RPC providers before signing."}</p>
    {error ? <p role="alert" className="m-0 text-sm text-verdict-stop">{error}</p> : null}
    <button type="submit" className={button}>Save connection</button>
  </form>;
}

const NETWORK_NAME: Readonly<Record<Network, string>> = { "mainnet-beta": "Mainnet", devnet: "Devnet" };

/** One line under "Connection settings": the network, then how many endpoints the pair has. */
export function ConnectionSummary({ id }: { id?: string }) {
  const { settings, pair } = useSettings();
  const status = pair.ok ? "2 RPC endpoints" : pair.problem === "sameHost" ? "Both RPC endpoints on one host" : "1 RPC endpoint";
  return (
    <span id={id} className="flex min-w-0 flex-wrap gap-x-3 os-t-caption text-text-secondary" data-testid="connection-summary">
      <span className="whitespace-nowrap">{NETWORK_NAME[settings.network]}</span>
      <span className={`whitespace-nowrap ${pair.ok ? "" : "text-verdict-review"}`}>{status}</span>
    </span>
  );
}
