import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address, ReadOptions, Rpc } from '@opensquadron/contracts';
import { decodeMultisig } from '../read/accounts.ts';
import { SQUADS_PROGRAM_ID } from '../read/pdas.ts';
import { resolveDiscovery } from './gate.ts';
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
  /** Original provider failure for typed handling. Always non-enumerable. */
  readonly cause?: unknown;
  memberWindow?: MemberQueryWindow;
}

/** One query per (rank, layout), in layout order. All boundaries are exclusive
 * except start. A scanned range makes no claim about unchecked positions. */
export interface MemberQueryWindow {
  /** First query index in this call. */
  readonly start: number;
  /** First unchecked query index. Retry from here if next < end. */
  readonly next: number;
  /** End of this page, even when interrupted. */
  readonly end: number;
  /** Upper bound across all pages permitted by this plan. */
  readonly limit: number;
  /** Maximum queries per explicit continuation, including an odd layout limit. */
  readonly pageSize: number;
}

export interface MemberDiscoveryPage {
  addresses: Address[];
  window: MemberQueryWindow;
  /** On an interrupted page keep its addresses and retry the first unchecked query. */
  failure?: DiscoveryError;
}

export interface MemberPageOptions extends ReadOptions {
  signal?: AbortSignal;
  onProgress?: (window: MemberQueryWindow) => void;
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
    super(message, { cause: attempts.find(a => a.method === 'member-offset' && a.status === 'error')?.cause
      ?? attempts.find(a => a.status === 'error')?.cause });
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
// Keep sensitive endpoint details private, and scope a caller-supplied cache
// even when it is reused across plans. A new RPC wrapper on the same connection
// can still share a healthy result.
const scopes = new WeakMap<Promise<DiscoveryResult>, { key: string; history: DiscoveryHistory | undefined }>();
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
  signal?.throwIfAborted();
}

class PartialRun extends Error {
  readonly found: DiscoveredSquadron[];
  readonly requests: number;
  constructor(cause: unknown, found: DiscoveredSquadron[], requests: number) {
    super('Discovery interrupted', { cause });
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
      check(o.signal);
      requests++;
      for (const s of page) if (!s.failed) signatures.push(s.signature);
      if (page.length < limit) break;
      before = page[page.length - 1]!.signature;
    }
    const candidates = new Set<Address>();
    for (const signature of signatures.slice(0, limits.maxTransactions)) {
      check(o.signal);
      const keys = await history.accountKeys(signature);
      check(o.signal);
      requests++;
      for (const key of keys ?? []) if (key !== wallet && candidates.size < limits.maxCandidates) candidates.add(key);
    }
    const list = [...candidates];
    for (let i = 0; i < list.length; i += limits.readBatch) {
      check(o.signal);
      const batch = list.slice(i, i + limits.readBatch);
      const infos = await deps.rpc.getAccounts(batch, o);
      check(o.signal);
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

type Selection = ReturnType<typeof resolveDiscovery>;

function pageWindow(selection: Selection, start?: number): MemberQueryWindow {
  const { plan, lastRank } = selection;
  const limit = (lastRank + 1) * LAYOUTS.length;
  const pageSize = Math.min(20, plan.limits.maxQueries);
  if (!plan.order.includes('member-offset')) throw new Error('Member search is unavailable for this endpoint');
  if (start === undefined) {
    // Keep the original automatic query budget and the plan's initial rank.
    const end = Math.min(plan.limits.maxQueries, (plan.limits.maxRank + 1) * LAYOUTS.length);
    return { start: 0, next: 0, end, limit, pageSize };
  }
  if (!Number.isSafeInteger(start) || start < 0 || start >= limit) throw new Error('Invalid member query cursor');
  const end = Math.min(limit, start + pageSize - start % pageSize);
  return { start, next: start, end, limit, pageSize };
}

function failedAttempt(method: DiscoveryMethod, found: number, requests: number, cause: unknown): DiscoveryAttempt {
  // RPC causes can contain credential-bearing URLs. Preserve the original for
  // classification without logging it in attempts, cache records or JSON.
  const http = cause instanceof Error ? /\bHTTP ([45]\d\d)\b/i.exec(cause.message)?.[1] : undefined;
  const error = http ? 'HTTP ' + http : 'Discovery request failed';
  const attempt: DiscoveryAttempt = { method, status: 'error', found, requests, error };
  Object.defineProperty(attempt, 'cause', { value: cause });
  return attempt;
}

async function byMemberOffset(rpc: Rpc, wallet: Address, page: MemberQueryWindow, o: MemberPageOptions) {
  const found = new Map<Address, DiscoveredSquadron>();
  const { onProgress, ...read } = o;
  const { signal } = read;
  let window = page;
  while (window.next < window.end) {
    check(signal);
    const rank = Math.floor(window.next / LAYOUTS.length);
    const layout = LAYOUTS[window.next % LAYOUTS.length]!;
    try {
      const rows = await rpc.getProgramAccounts(SQUADS_PROGRAM_ID, memberFilters(wallet, layout, rank), read);
      check(signal);
      for (const info of rows) {
        const s = squadron(info, wallet);
        if (s) found.set(s.multisig, s);
      }
    } catch (cause) {
      check(signal);
      const attempt = failedAttempt('member-offset', found.size, window.next - window.start, cause);
      attempt.memberWindow = window;
      return { found, window, attempt };
    }
    window = { ...window, next: window.next + 1 };
    onProgress?.({ ...window });
  }
  check(signal);
  const attempt: DiscoveryAttempt = {
    method: 'member-offset', status: 'ok', found: found.size,
    requests: window.next - window.start, memberWindow: window,
  };
  return { found, window, attempt };
}

/** Explicit, uncached continuation or retry. The cursor counts successful
 * layout probes, not member ranks. Does not run any history or wallet calls. */
export async function discoverMemberPage(
  deps: Pick<DiscoveryDeps, 'rpc' | 'gate'>, wallet: Address, cursor: number, options: MemberPageOptions = {},
): Promise<MemberDiscoveryPage> {
  check(options.signal);
  new PublicKey(wallet);
  if (!Number.isSafeInteger(cursor)) throw new Error('Invalid member query cursor');
  const selection = resolveDiscovery(deps.gate, deps.rpc.endpoint);
  const page = pageWindow(selection, cursor);
  const { found, window, attempt } = await byMemberOffset(deps.rpc, wallet, page, options);
  check(options.signal);
  const result: MemberDiscoveryPage = { addresses: [...found.keys()].sort(), window };
  if (attempt.status === 'error') result.failure = new DiscoveryError('Member lookup interrupted', [attempt]);
  return result;
}

async function run(deps: DiscoveryDeps, wallet: Address, o: DiscoverOptions, selection: Selection): Promise<DiscoveryResult> {
  const { plan } = selection;
  const attempts: DiscoveryAttempt[] = [];
  let partial: DiscoveredSquadron[] = [];
  let partialMethod: DiscoveryMethod | null = null;
  function result(method: DiscoveryMethod | null, squadrons: DiscoveredSquadron[]): DiscoveryResult {
    return {
      wallet, method, attempts, plan: { order: plan.order, source: plan.source }, cached: false,
      squadrons: squadrons.sort((a, b) => a.multisig.localeCompare(b.multisig)),
    };
  }
  for (const method of plan.order) {
    check(o.signal);
    let found: DiscoveredSquadron[];
    let attempt: DiscoveryAttempt;
    if (method === 'member-offset') {
      const ran = await byMemberOffset(deps.rpc, wallet, pageWindow(selection), o);
      attempt = ran.attempt;
      found = [...ran.found.values()];
    } else {
      try {
        const ran = await bySignatureHistory(deps, wallet, plan.limits, o);
        found = [...ran.found.values()];
        attempt = { method, status: 'ok', found: found.length, requests: ran.requests };
      } catch (error) {
        check(o.signal);
        const p = error instanceof PartialRun ? error : undefined;
        found = p?.found ?? [];
        attempt = failedAttempt(method, found.length, p?.requests ?? 0, p ? p.cause : error);
      }
    }
    check(o.signal);
    attempts.push(attempt);
    if (attempt.status === 'ok' && found.length > 0) return result(method, found);
    if (attempt.status === 'error' && found.length > partial.length) {
      partial = found;
      partialMethod = method;
    }
  }
  if (partial.length > 0) return result(partialMethod, partial);
  if (attempts.every(a => a.status === 'error')) throw new DiscoveryError('Every discovery method failed', attempts);
  return result(null, []);
}

/**
 * Find the multisigs that list `wallet` as a member. Methods run in the order the G-D1 result names
 * (default: signature history, then member offsets) and the first one that finds multisigs answers.
 * A method that errors is recorded in `attempts` and the next one runs. Results are cached per wallet.
 * Discovery supplies addresses only; it is never evidence for signing.
 */
export async function discoverSquadrons(deps: DiscoveryDeps, wallet: Address, options: DiscoverOptions = {}): Promise<DiscoveryResult> {
  check(options.signal);
  new PublicKey(wallet);
  const cache = deps.cache ?? sharedCache;
  const now = deps.now ?? Date.now;
  const selection = resolveDiscovery(deps.gate, deps.rpc.endpoint);
  const ttl = selection.plan.limits.cacheTtlMs;
  const key = JSON.stringify([deps.rpc.endpoint, selection, options.commitment, options.minContextSlot]);
  if (!options.refresh) {
    const hit = cache.get(wallet, ttl, now());
    const scope = hit && scopes.get(hit);
    if (hit && scope?.key === key && scope.history === deps.history) {
      const value = await hit;
      check(options.signal);
      return reusable(value) ? { ...value, cached: true } : value;
    }
  }
  const pending = run(deps, wallet, options, selection);
  scopes.set(pending, { key, history: deps.history });
  cache.set(wallet, pending, now());
  try {
    const value = await pending;
    if (!reusable(value) && cache.get(wallet, ttl, now()) === pending) cache.delete(wallet);
    check(options.signal);
    return value;
  } catch (error) {
    if (cache.get(wallet, ttl, now()) === pending) cache.delete(wallet);
    throw error;
  }
}

function reusable(result: DiscoveryResult): boolean {
  // A missing optional history adapter is normal in browsers.
  return !result.attempts.some(a => a.status === 'error' && (a.method === 'member-offset' || a.found > 0));
}
