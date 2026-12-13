import { useSquadron } from "../data/api/index.ts";
import { useSettings } from "./SettingsProvider.tsx";
import { explorerUrl } from "./settings.ts";

const addressLink = "os-target flex w-fit max-w-full items-center font-mono text-sm break-all text-text-primary underline underline-offset-4";

/** The shell can open an imported multisig before any wallet or feature screen is present. */
export function WatchSquadron({ address }: { address: string }) {
  const { settings } = useSettings();
  const query = useSquadron({ multisig: address });
  const current = query.data?.multisig === address && !query.isError ? query.data : undefined;
  const voters = current?.members.filter(member => member.vote).length ?? 0;
  return <section aria-label="Watched squadron" className="flex w-full min-w-0 flex-col gap-3">
    <h2 className="m-0 text-xl font-semibold">Squadron on {settings.network === "devnet" ? "Devnet" : "Mainnet"}</h2>
    <a href={explorerUrl(settings, "address", address)} className={addressLink}>{address}</a>
    {query.isPending ? <p role="status" className="m-0 text-text-secondary">Reading squadron from both RPC endpoints…</p> : null}
    {query.isError || (query.data && !current) ? <div role="alert" className="flex flex-col gap-2 text-verdict-stop">
      <p className="m-0 break-words">{query.isError ? query.error.message : "The read returned a different address. Check your network and try again."}</p>
      <button type="button" onClick={() => void query.refetch()} className="os-press os-target self-start rounded-md border border-line-strong px-3 text-sm">Retry read</button>
    </div> : null}
    {current ? <>
      <p className="m-0 text-text-primary" data-testid="squadron-threshold">{current.threshold} of {voters} {voters === 1 ? "voter" : "voters"} must approve</p>
      <h3 className="m-0 text-md font-semibold">Members ({current.members.length})</h3>
      <ul className="m-0 flex min-w-0 list-none flex-col gap-2 p-0" data-testid="squadron-members">
        {current.members.map(member => <li key={member.key} className="rounded-md border border-line-subtle p-3">
          <a href={explorerUrl(settings, "address", member.key)} className={addressLink}>{member.key}</a>
          <p className="m-0 text-sm text-text-secondary">{[member.initiate && "Propose", member.vote && "Vote", member.execute && "Execute"].filter(Boolean).join(", ") || "No permissions"}</p>
        </li>)}
      </ul>
    </> : null}
  </section>;
}
