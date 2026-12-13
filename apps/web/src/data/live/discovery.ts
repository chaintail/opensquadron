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
 * Only complete initial lookups are cached. A deliberate continuation can inspect at most
 * another 20 layout offsets. Rechecking an extended list never repeats those queries.
 */
import type { Address, Rpc } from "@opensquadron/contracts";
import { createDiscoveryCache, decodeMultisig, discoverMemberPage, discoverSquadrons, DiscoveryError, SQUADS_PROGRAM_ID } from "@opensquadron/squads";
import type { DiscoveryCache, MemberQueryWindow } from "@opensquadron/squads";
import type { DataReadContext } from "../api/provider.ts";
import type { RosterOwner, RosterSearch } from "../api/roster.ts";

export interface KeySquadronsOptions {
  /** The connected wallet's key, read when a list is read (a wallet can connect after startup). */
  member: () => Address | null;
  /** A watched address: a member key, or a squadron's own address. */
  watching: Address | null;
  /** An RPC client on the endpoint that answers indexed queries, bound to the read's signal. */
  listingRpc: (signal: AbortSignal, fresh: boolean) => Rpc;
  /** Parsed proof/gates/d1.json, when the build carries it. */
  gate?: unknown;
  cache?: DiscoveryCache;
}

/** A listing is evidence of addresses worth reading, never of membership. */
export interface MemberCandidates {
  owner: RosterOwner;
  addresses: readonly Address[];
  current(): void;
}

async function watchAddress(rpc: Rpc, key: Address) {
  const info = await rpc.getAccount(key);
  if (!info) return "absent";
  if (info.address !== key) throw new Error("Unexpected account");
  if (info.owner !== SQUADS_PROGRAM_ID) return "absent";
  decodeMultisig(info);
  return "matched";
}

async function members(rpc: Rpc, key: Address, gate: unknown, cache: DiscoveryCache,
  context: DataReadContext, prior: MemberQueryWindow | undefined) {
  const { signal, discovery } = context;
  const deps = { rpc, ...(gate === undefined ? {} : { gate }) };
  if (prior) {
    return discoverMemberPage(deps, key, prior.next, {
      signal, onProgress: window => discovery?.progress(window),
    });
  }
  const result = await discoverSquadrons({ ...deps, cache }, key, { signal });
  const attempt = result.attempts.find(a => a.method === "member-offset");
  return {
    addresses: result.squadrons.map(s => s.multisig),
    window: attempt?.memberWindow,
    failure: attempt?.status === "error" ? new DiscoveryError("Member lookup was interrupted", result.attempts) : undefined,
  };
}

/** Only an opted-in roster with separate warnings can consume a partial lookup. */
export function keySquadrons(options: KeySquadronsOptions) {
  const cache = options.cache ?? createDiscoveryCache();
  return async (context: DataReadContext): Promise<MemberCandidates | Address[]> => {
    const { signal, discovery } = context;
    const request = discovery?.request ?? { kind: "initial" };
    const previous = request.kind === "initial" ? undefined : request.previous;
    const expected = discovery?.expected;
    const key = options.watching ?? options.member();
    const mode = options.watching === null ? "wallet" : "watch";
    function current() {
      signal.throwIfAborted();
      if ((options.watching ?? options.member()) !== key ||
        (expected !== undefined && (expected === null ? key !== null : expected.mode !== mode || expected.key !== key)) ||
        (previous && (previous.owner.mode !== mode || previous.owner.key !== key))) {
        throw new DOMException("Discovery account changed", "AbortError");
      }
    }
    current();
    if (key === null) return [];
    const owner = { mode, key } satisfies RosterOwner;
    if (request.kind === "recheck") {
      discovery!.report(request.previous);
      return { owner, current, addresses: request.addresses };
    }
    const rpc = options.listingRpc(signal, !!previous);
    const checkSelf = mode === "watch" && (!previous || previous.directError !== undefined);
    const checkMembers = !previous || request.kind === "next" || previous.memberError !== undefined;
    const [self, found] = await Promise.allSettled([
      checkSelf ? watchAddress(rpc, key) : undefined,
      checkMembers ? members(rpc, key, options.gate, cache, context, previous?.window) : undefined,
    ]);
    current();
    const search: RosterSearch = { ...previous, owner };
    const addresses: Address[] = [];
    if (self.status === "rejected") {
      search.directError = new Error("Could not check the watched address", { cause: self.reason });
    } else if (self.value) {
      delete search.directError;
      search.direct = self.value;
      if (self.value === "matched") addresses.push(key);
    }
    if (found.status === "rejected") {
      const error = found.reason;
      if (previous?.window) throw error;
      search.memberError = error instanceof DiscoveryError ? error : new Error("Member lookup failed", { cause: error });
      const window = error instanceof DiscoveryError ? error.attempts.find(a => a.method === "member-offset")?.memberWindow : undefined;
      if (window) search.window = window;
    } else if (found.value) {
      delete search.memberError;
      if (found.value.failure) search.memberError = found.value.failure;
      if (found.value.window) search.window = found.value.window;
      addresses.push(...found.value.addresses);
    }
    const failure = search.memberError ?? search.directError;
    if (failure && (!discovery || (!previous && !addresses.length && !search.window?.next))) throw failure;
    discovery?.report(search);
    return { owner, addresses, current };
  };
}

/** The summary and its history start from the same newly paired multisig.
 * No reuse across reads, nor for checks with an explicit floor or commitment. */
export function rosterRpc(rpc: Rpc, fresh: Rpc): Rpc {
  const initial = new Map<Address, ReturnType<Rpc["readVerified"]>>();
  return {
    ...rpc,
    async getAccount(key, options) {
      if (options?.minContextSlot !== undefined || options?.commitment !== undefined) return fresh.getAccount(key, options);
      const read = fresh.readVerified([key]);
      initial.set(key, read);
      return (await read).accounts[0] ?? null;
    },
    readVerified(keys, options) {
      if (keys.length === 1 && !options) {
        const read = initial.get(keys[0]!);
        if (read) return read;
      }
      return rpc.readVerified(keys, options);
    },
  };
}
