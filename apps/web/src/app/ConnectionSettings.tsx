import { useState } from "react";
import type { FormEvent } from "react";
import { Dialog } from "./Dialog.tsx";
import { useSettings } from "./SettingsProvider.tsx";
import { NETWORKS, PUBLIC_RPC } from "./settings.ts";
import type { Network } from "./settings.ts";

const button = "os-press os-target rounded-md border border-line-strong px-3 text-sm text-text-primary";
const input = "os-target w-full min-w-0 rounded-md border border-line-strong bg-surface-inset px-3 text-sm text-text-primary";

function ConnectionForm({ onSaved }: { onSaved(): void }) {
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
      <select className={input} value={network} onChange={e => setNetwork(e.target.value as Network)}>
        {NETWORKS.map(n => <option key={n} value={n}>{n}</option>)}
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
    <p className="m-0 text-sm text-text-secondary">Chain accounts are compared across both RPC endpoints. Without a second endpoint, verified reads stop. A server can supply its RPC proxy as the second endpoint.</p>
    {error ? <p role="alert" className="m-0 text-sm text-verdict-stop">{error}</p> : null}
    <button type="submit" className={button}>Save connection</button>
  </form>;
}

export function ConnectionSettings() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={button} onClick={() => setOpen(true)}>Connection settings</button>
    <Dialog open={open} onClose={() => setOpen(false)} title="Connection settings">
      {open ? <ConnectionForm onSaved={() => setOpen(false)} /> : null}
    </Dialog>
  </>;
}
