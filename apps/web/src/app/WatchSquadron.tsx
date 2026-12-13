import { useEffect, useState } from "react";
import { useSquadron } from "../data/api/index.ts";
import { LiveDataError } from "../data/live/errors.ts";
import { AccountModuleError, rateLimit, readWait } from "./readError.ts";
import { ReadErrorText } from "./ReadErrorText.tsx";
import { useSettings } from "./SettingsProvider.tsx";
import { explorerUrl } from "./settings.ts";

const addressLink = "os-target flex w-fit max-w-full items-center font-mono text-sm break-all text-text-primary underline underline-offset-4";

/** Endpoint errors may include private hosts or tokens. Use the local settings
 * and known error codes, never the provider's message. */
function readProblem(pair: ReturnType<typeof useSettings>["pair"], error: unknown) {
  if (!pair.ok) {
    if (pair.problem === "secondMissing") return "Set a second independent RPC endpoint in Connection settings.";
    if (pair.problem === "sameHost") return "Choose two different RPC providers in Connection settings.";
    return "Check both HTTPS endpoints in Connection settings.";
  }
  if (error instanceof LiveDataError) {
    if (error.code === "ENDPOINT_MISMATCH") return "The two RPC reads didn’t match. Check both endpoints before trying again.";
    if (error.code === "NOT_FOUND") return "Squadron not found. Check the address and network.";
  }
  return "Couldn’t verify this address with both providers. Check your network and RPC access in Settings.";
}

/** The shell can open an imported multisig before any wallet or feature screen is present. */
export function WatchSquadron({ address }: { address: string }) {
  const { settings, pair } = useSettings();
  const query = useSquadron({ multisig: address });
  const failure = readWait(query);
  const current = query.data?.multisig === address && !failure.failed ? query.data : undefined;
  const until = rateLimit(failure.error)?.retryAt ?? 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until <= now) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, until - Date.now())));
    return () => window.clearTimeout(timer);
  }, [until, now]);
  const showProblem = failure.failed || (query.data && !current);
  const voters = current?.members.filter(member => member.vote).length ?? 0;
  return <section aria-label="Watched squadron" className="flex w-full min-w-0 flex-col gap-3">
    <h2 className="m-0 text-xl font-semibold">Squadron on {settings.network === "devnet" ? "Devnet" : "Mainnet"}</h2>
    <a href={explorerUrl(settings, "address", address)} className={addressLink}>{address}</a>
    {query.isPending && query.isFetching && !failure.failed ? <p role="status" className="m-0 text-text-secondary">Reading squadron from both RPC endpoints…</p> : null}
    {showProblem && !query.isPaused && !(failure.error instanceof AccountModuleError) ? <div role="alert" className="flex flex-col gap-2 text-verdict-stop">
      <p className="m-0 break-words">
        <ReadErrorText error={failure.error} retrying={failure.retrying}
          fallback={failure.failed ? readProblem(pair, failure.error) : "The read returned a different address. Check your network and try again."} />
      </p>
      {query.isFetching && !rateLimit(failure.error) ? <span>Checking again…</span> : null}
      {!query.isFetching && pair.ok && until <= now ?
        <button type="button" onClick={() => void query.refetch()} className="os-press os-target self-start rounded-md border border-line-strong px-3 text-sm">Retry read</button> : null}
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
