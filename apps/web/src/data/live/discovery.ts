/**
 * The squadrons a key belongs to, for S03, "Find with my key" and S01: the addresses come from
 * `discoverSquadrons` (packages/squads), and every one is then read from both endpoints by the
 * listing before it is shown. Discovery is never evidence for signing.
 *
 * Cost of one lookup: the member-offset method sends at most `maxQueries` (20) `getProgramAccounts`
 * requests (two Multisig layouts by member ranks 0 to 9), each filtered to Multisig accounts naming the
 * key, so a response carries only the matches (measured on mainnet: 20 requests, about 3.5 KB in
 * all). They go to the listing endpoint only: the public second endpoint refuses indexed queries
 * (HTTP 403, -32602). The browser supplies no signature-history source (one lookup there is about 65
 * requests and 4.8 MB, see proof/gates/d1.json), so that method records an error without a request.
 * A result is kept per key for the plan's `cacheTtlMs` (60 s); discovery runs only when a list is
 * read, never on a timer of its own.
 */
import type { Address, Rpc } from "@opensquadron/contracts";
import { createDiscoveryCache, decodeMultisig, discoverSquadrons, SQUADS_PROGRAM_ID } from "@opensquadron/squads";
import type { DiscoveryCache } from "@opensquadron/squads";
import type { DataReadContext } from "../api/provider.ts";

export interface KeySquadronsOptions {
  /** The connected wallet's key, read when a list is read (a wallet can connect after startup). */
  member: () => Address | null;
  /** A watched address: a member key, or a squadron's own address. */
  watching: Address | null;
  /** An RPC client on the endpoint that answers indexed queries, bound to the read's signal. */
  listingRpc: (signal: AbortSignal) => Rpc;
  /** Parsed proof/gates/d1.json, when the build carries it. */
  gate?: unknown;
  cache?: DiscoveryCache;
}

function isSquadron(info: Awaited<ReturnType<Rpc["getAccount"]>>): boolean {
  if (!info || info.owner !== SQUADS_PROGRAM_ID) return false;
  try {
    decodeMultisig(info);
    return true;
  } catch {
    return false;
  }
}

/** The listing supplier for the live provider: discovered squadrons of the watched key or the wallet. */
export function keySquadrons(options: KeySquadronsOptions): (context: DataReadContext) => Promise<Address[]> {
  const cache = options.cache ?? createDiscoveryCache();
  return async ({ signal }) => {
    const key = options.watching ?? options.member();
    if (key === null) return [];
    const rpc = options.listingRpc(signal);
    const discover = () => discoverSquadrons({ rpc, cache, ...(options.gate === undefined ? {} : { gate: options.gate }) }, key, { signal })
      .then((r) => r.squadrons.map((s) => s.multisig));
    if (options.watching === null) return discover();
    // A watched address may be a squadron itself (watch a squadron by its address).
    const [self, found] = await Promise.allSettled([rpc.getAccount(key).then(isSquadron), discover()]);
    signal.throwIfAborted();
    const members = found.status === "fulfilled" ? found.value : null;
    if (self.status !== "fulfilled" || !self.value) {
      if (members === null) throw (found as PromiseRejectedResult).reason;
      return members;
    }
    return [key, ...(members ?? []).filter((m) => m !== key)];
  };
}
