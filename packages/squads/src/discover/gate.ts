/**
 * Reads the G-D1 result (proof/gates/d1.json): which discovery method works, in what order, within
 * which limits. The file is parsed from a value the caller supplies, so this module does no I/O and
 * runs in the browser. Nobody edits code to record the result.
 *
 * Accepted shape (every field after `status` is optional):
 *   { "gate": "G-D1", "status": "pass",
 *     "order": ["signature-history", "member-offset"],
 *     "limits": { "maxSignatures": 100, ... },
 *     "endpoints": { "<hostname>": { "order": [...], "limits": { ... } } } }
 *
 * Only a "pass" result is used. A missing file, or a result with status "fail" or "skipped", leaves
 * the defaults below in force. A malformed file is an error, never a silent default.
 */
export type DiscoveryMethod = 'signature-history' | 'member-offset';
export const DISCOVERY_METHODS: readonly DiscoveryMethod[] = ['signature-history', 'member-offset'];

export interface DiscoveryLimits {
  /** Signatures read from the wallet's history, newest first. */
  maxSignatures: number;
  /** Signatures per history request. */
  pageSize: number;
  /** Transactions fetched to collect candidate accounts. */
  maxTransactions: number;
  /** Candidate accounts read and tested as multisigs. */
  maxCandidates: number;
  /** Accounts per read request. */
  readBatch: number;
  /** Highest member rank probed by the member-offset method (ranks 0 to maxRank). */
  maxRank: number;
  /** Member-offset queries per discovery run, across both layouts. */
  maxQueries: number;
  /** Milliseconds a wallet's result stays cached. */
  cacheTtlMs: number;
}

export const DEFAULT_ORDER: readonly DiscoveryMethod[] = ['signature-history', 'member-offset'];
export const DEFAULT_LIMITS: Readonly<DiscoveryLimits> = Object.freeze({
  maxSignatures: 100,
  pageSize: 100,
  maxTransactions: 50,
  maxCandidates: 400,
  readBatch: 10,
  maxRank: 9,
  maxQueries: 20,
  cacheTtlMs: 60_000,
});

export interface DiscoveryPlan {
  order: DiscoveryMethod[];
  limits: DiscoveryLimits;
  /** Where the plan came from: the gate result or the built-in defaults. */
  source: 'gate' | 'default';
}

interface Section { order?: DiscoveryMethod[]; limits: Partial<DiscoveryLimits> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function section(value: unknown, where: string): Section {
  if (!isRecord(value)) throw new Error(`G-D1 ${where} must be an object`);
  const out: Section = { limits: {} };
  if (value.order !== undefined) {
    if (!Array.isArray(value.order) || value.order.length === 0) throw new Error(`G-D1 ${where}.order must be a nonempty array`);
    const order = value.order.map(m => {
      if (!DISCOVERY_METHODS.includes(m as DiscoveryMethod)) throw new Error(`G-D1 ${where}.order has unknown method ${String(m)}`);
      return m as DiscoveryMethod;
    });
    if (new Set(order).size !== order.length) throw new Error(`G-D1 ${where}.order repeats a method`);
    out.order = order;
  }
  if (value.limits !== undefined) {
    if (!isRecord(value.limits)) throw new Error(`G-D1 ${where}.limits must be an object`);
    for (const [name, n] of Object.entries(value.limits)) {
      if (!(name in DEFAULT_LIMITS)) throw new Error(`G-D1 ${where}.limits has unknown limit ${name}`);
      const min = name === 'maxRank' || name === 'cacheTtlMs' ? 0 : 1;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min) throw new Error(`G-D1 ${where}.limits.${name} must be an integer of at least ${min}`);
      if (name === 'maxRank' && n > 255) throw new Error('G-D1 limits.maxRank must be at most 255');
      out.limits[name as keyof DiscoveryLimits] = n;
    }
  }
  return out;
}

function hostOf(endpoint: string): string | null {
  try { return new URL(endpoint).hostname; } catch { return null; }
}

/**
 * Resolve the plan for one endpoint from a parsed G-D1 result. `gate` is the parsed JSON, or
 * undefined/null when the file is missing. Endpoint-specific entries override the file's top level.
 */
export function discoveryPlan(gate?: unknown, endpoint?: string): DiscoveryPlan {
  return resolveDiscovery(gate, endpoint).plan;
}

/** The built-in rank limit applies to automatic discovery. An explicit gate
 * limit also constrains every user-requested continuation on that endpoint. */
export function resolveDiscovery(gate?: unknown, endpoint?: string) {
  const plan: DiscoveryPlan = { order: [...DEFAULT_ORDER], limits: { ...DEFAULT_LIMITS }, source: 'default' };
  if (gate === undefined || gate === null) return { plan, lastRank: 255 };
  if (!isRecord(gate)) throw new Error('G-D1 result must be an object');
  if (gate.gate !== 'G-D1') throw new Error('G-D1 result carries the wrong gate identity');
  if (!['pass', 'fail', 'skipped'].includes(gate.status as string)) throw new Error('G-D1 result status must be pass, fail or skipped');
  if (gate.kind === 'simulation') throw new Error('G-D1 simulation evidence cannot set discovery order');
  if (gate.status !== 'pass') return { plan, lastRank: 255 };
  const top = section(gate, 'result');
  let own: Section = { limits: {} };
  if (gate.endpoints !== undefined) {
    if (!isRecord(gate.endpoints)) throw new Error('G-D1 endpoints must be an object keyed by hostname');
    for (const [host, value] of Object.entries(gate.endpoints)) section(value, `endpoints.${host}`);
    const host = endpoint ? hostOf(endpoint) : null;
    if (host && gate.endpoints[host] !== undefined) own = section(gate.endpoints[host], `endpoints.${host}`);
  }
  plan.order = own.order ?? top.order ?? plan.order;
  plan.limits = { ...plan.limits, ...top.limits, ...own.limits };
  plan.source = 'gate';
  return { plan, lastRank: own.limits.maxRank ?? top.limits.maxRank ?? 255 };
}
