import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address, ReadOptions, Rpc } from '@opensquadron/contracts';
import { decodeMultisig } from '../read/accounts.ts';
import { SQUADS_PROGRAM_ID } from '../read/pdas.ts';
import { discoveryPlan } from './gate.ts';
import type { DiscoveryLimits, DiscoveryMethod, DiscoveryPlan } from './gate.ts';
import { LAYOUTS, isMember, memberFilters } from './layout.ts';

/** Signature history of one address, newest first. Implemented by the production client or a recorded test double. */
export interface DiscoveryHistory {
  signaturesFor(address: Address, o: { limit: number; before?: string }): Promise<{ signature: string; failed: boolean }[]>;
  /** Every account the transaction names, static keys and loaded table addresses; null when unavailable. */
  accountKeys(signature: string): Promise<Address[] | null>;
}

/**
 * A multisig that lists the wallet as a member. This is an address supplier for the read path:
 * load the squadron through verified reads before anything is signed.
 */
export interface DiscoveredSquadron {
  multisig: Address;
  createKey: Address;
  threshold: number;
  memberCount: number;
  permissions: { initiate: boolean; vote: boolean; execute: boolean };
  slot: number;
}

export interface DiscoveryAttempt {
  method: DiscoveryMethod;
  status: 'ok' | 'error';
  found: number;
  /** Requests spent by this attempt. */
  requests: number;
  error?: string;
}

export interface DiscoveryResult {
  wallet: Address;
  squadrons: DiscoveredSquadron[];
  /** The method whose result is returned; null when every method that ran found nothing. */
  method: DiscoveryMethod | null;
  attempts: DiscoveryAttempt[];
  plan: Pick<DiscoveryPlan, 'order' | 'source'>;
  cached: boolean;
}

export interface DiscoveryDeps {
  rpc: Rpc;
  /** Needed by the signature-history method; without it that method is skipped with an error attempt. */
  history?: DiscoveryHistory;
  /** Parsed proof/gates/d1.json, or undefined when the file is missing. */
  gate?: unknown;
  cache?: DiscoveryCache;
  now?: () => number;
}

export interface DiscoverOptions extends ReadOptions {
  /** Ignore a cached result and replace it. */
  refresh?: boolean;
  signal?: AbortSignal;
}

export class DiscoveryError extends Error {
  readonly attempts: DiscoveryAttempt[];
  constructor(message: string, attempts: DiscoveryAttempt[]) {
    super(message);
    this.name = 'DiscoveryError';
    this.attempts = attempts;
  }
}

// ---- cache ----

interface Entry { at: number; value: Promise<DiscoveryResult> }
export interface DiscoveryCache {
  get(wallet: Address, ttlMs: number, now: number): Promise<DiscoveryResult> | undefined;
  set(wallet: Address, value: Promise<DiscoveryResult>, now: number): void;
  delete(wallet: Address): void;
  clear(): void;
}

/** One entry per wallet. A rejected run is dropped at once so the next call retries. */
export function createDiscoveryCache(): DiscoveryCache {
  const entries = new Map<Address, Entry>();
  return {
    get(wallet, ttlMs, now) {
      const e = entries.get(wallet);
      if (!e) return undefined;
      if (now - e.at >= ttlMs) { entries.delete(wallet); return undefined; }
      return e.value;
    },
    set(wallet, value, now) {
      const entry = { at: now, value };
      entries.set(wallet, entry);
      value.catch(() => { if (entries.get(wallet) === entry) entries.delete(wallet); });
    },
    delete(wallet) { entries.delete(wallet); },
    clear() { entries.clear(); },
  };
}
const sharedCache = createDiscoveryCache();
/** Empty the cache used when `DiscoveryDeps.cache` is omitted. */
export function clearDiscoveryCache(): void { sharedCache.clear(); }

// ---- methods ----

function squadron(info: AccountInfo, wallet: Address): DiscoveredSquadron | null {
  if (info.owner !== SQUADS_PROGRAM_ID) return null;
  let m;
  try { m = decodeMultisig(info); } catch { return null; }
  const member = isMember(m, wallet);
  if (!member) return null;
  const mask = member.permissions.mask;
  return {
    multisig: info.address,
    createKey: m.createKey.toBase58(),
    threshold: m.threshold,
    memberCount: m.members.length,
    permissions: { initiate: (mask & 1) !== 0, vote: (mask & 2) !== 0, execute: (mask & 4) !== 0 },
    slot: info.slot,
  };
}

function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Discovery aborted');
}

class PartialRun extends Error {
  readonly found: DiscoveredSquadron[];
  readonly requests: number;
  constructor(cause: unknown, found: DiscoveredSquadron[], requests: number) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.found = found;
    this.requests = requests;
  }
}

interface Ran { found: Map<Address, DiscoveredSquadron>; requests: number }

async function bySignatureHistory(deps: DiscoveryDeps, wallet: Address, limits: DiscoveryLimits, o: DiscoverOptions): Promise<Ran> {
  const history = deps.history;
  if (!history) throw new Error('No signature history source is configured');
  const found = new Map<Address, DiscoveredSquadron>();
  let requests = 0;
  try {
    const signatures: string[] = [];
    let before: string | undefined;
    while (signatures.length < limits.maxSignatures) {
      check(o.signal);
      const limit = Math.min(limits.pageSize, limits.maxSignatures - signatures.length);
      const page = await history.signaturesFor(wallet, before === undefined ? { limit } : { limit, before });
      requests++;
      for (const s of page) if (!s.failed) signatures.push(s.signature);
      if (page.length < limit) break;
      before = page[page.length - 1]!.signature;
    }
    const candidates = new Set<Address>();
    for (const signature of signatures.slice(0, limits.maxTransactions)) {
      check(o.signal);
      const keys = await history.accountKeys(signature);
      requests++;
      for (const key of keys ?? []) if (key !== wallet && candidates.size < limits.maxCandidates) candidates.add(key);
    }
    const list = [...candidates];
    for (let i = 0; i < list.length; i += limits.readBatch) {
      check(o.signal);
      const batch = list.slice(i, i + limits.readBatch);
      const infos = await deps.rpc.getAccounts(batch, o);
      requests++;
      infos.forEach((info, j) => {
        if (!info || info.address !== batch[j]) return;
        const s = squadron(info, wallet);
        if (s) found.set(s.multisig, s);
      });
    }
  } catch (error) {
    throw new PartialRun(error, [...found.values()], requests);
  }
  return { found, requests };
}

async function byMemberOffset(deps: DiscoveryDeps, wallet: Address, limits: DiscoveryLimits, o: DiscoverOptions): Promise<Ran> {
  const found = new Map<Address, DiscoveredSquadron>();
  let requests = 0;
  try {
    for (let rank = 0; rank <= limits.maxRank; rank++) {
      for (const layout of LAYOUTS) {
        if (requests >= limits.maxQueries) return { found, requests };
        check(o.signal);
        const rows = await deps.rpc.getProgramAccounts(SQUADS_PROGRAM_ID, memberFilters(wallet, layout, rank), o);
        requests++;
        for (const info of rows) {
          const s = squadron(info, wallet);
          if (s) found.set(s.multisig, s);
        }
      }
    }
  } catch (error) {
    throw new PartialRun(error, [...found.values()], requests);
  }
  return { found, requests };
}

const METHODS = { 'signature-history': bySignatureHistory, 'member-offset': byMemberOffset } as const;

async function run(deps: DiscoveryDeps, wallet: Address, o: DiscoverOptions): Promise<DiscoveryResult> {
  const plan = discoveryPlan(deps.gate, deps.rpc.endpoint);
  const attempts: DiscoveryAttempt[] = [];
  let partial: DiscoveredSquadron[] = [];
  let partialMethod: DiscoveryMethod | null = null;
  for (const method of plan.order) {
    try {
      const ran = await METHODS[method](deps, wallet, plan.limits, o);
      attempts.push({ method, status: 'ok', found: ran.found.size, requests: ran.requests });
      if (ran.found.size > 0) {
        return {
          wallet, method, attempts, plan: { order: plan.order, source: plan.source }, cached: false,
          squadrons: [...ran.found.values()].sort((a, b) => a.multisig.localeCompare(b.multisig)),
        };
      }
    } catch (error) {
      if (o.signal?.aborted) throw error;
      const p = error instanceof PartialRun ? error : undefined;
      attempts.push({ method, status: 'error', found: p?.found.length ?? 0, requests: p?.requests ?? 0, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
      // A method that failed after finding something still returns what it found, if nothing better follows.
      if (p && p.found.length > partial.length) { partial = p.found; partialMethod = method; }
    }
  }
  if (partial.length > 0) {
    return {
      wallet, method: partialMethod, attempts, plan: { order: plan.order, source: plan.source }, cached: false,
      squadrons: [...partial].sort((a, b) => a.multisig.localeCompare(b.multisig)),
    };
  }
  if (attempts.every(a => a.status === 'error')) throw new DiscoveryError('Every discovery method failed', attempts);
  return { wallet, method: null, attempts, plan: { order: plan.order, source: plan.source }, squadrons: [], cached: false };
}

/**
 * Find the multisigs that list `wallet` as a member. Methods run in the order the G-D1 result names
 * (default: signature history, then member offsets) and the first one that finds multisigs answers.
 * A method that errors is recorded in `attempts` and the next one runs. Results are cached per wallet.
 * Discovery supplies addresses only; it is never evidence for signing.
 */
export async function discoverSquadrons(deps: DiscoveryDeps, wallet: Address, options: DiscoverOptions = {}): Promise<DiscoveryResult> {
  new PublicKey(wallet);
  const cache = deps.cache ?? sharedCache;
  const now = deps.now ?? Date.now;
  const plan = discoveryPlan(deps.gate, deps.rpc.endpoint);
  if (!options.refresh) {
    const hit = cache.get(wallet, plan.limits.cacheTtlMs, now());
    if (hit) return { ...(await hit), cached: true };
  }
  const pending = run(deps, wallet, options);
  cache.set(wallet, pending, now());
  return pending;
}
