import type { AccountInfo, SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";
import { CLOCK_SYSVAR, clockAgreement, SolanaRpc } from "@opensquadron/solana";
import { decodeSquadsAccount, spendingLimitView, squadronSnapshot } from "@opensquadron/squads";
import { SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { endpointPair, type Settings } from "../../app/settings.ts";
import { abortable, LiveDataError } from "../../data/live/errors.ts";
import { verified } from "../../data/live/verified.ts";
import { PRICE_FRESH_MS } from "../../data/market/prices.ts";
import { PERIODS } from "./model.ts";

const problems = {
  pair: "Choose two independent RPC providers in Settings to check this record.",
  network: "Couldn’t confirm the selected network with both RPC providers. Check Settings and retry.",
  changed: "The squadron or limit changed. Refresh the list before checking again.",
  missing: "The account is no longer available. It may have been removed. Refresh the list.",
  mismatch: "The providers returned different records. Retry when they agree.",
  time: "The two chain clocks don’t confirm the same period. Check again in a moment.",
  stale: "Couldn’t confirm a recent reading. Check the device time and the RPC providers.",
  invalid: "This limit record couldn’t be verified. Refresh the list and check the address.",
  unavailable: "Couldn’t read both providers. Check the connection and retry.",
};

export class PeriodError extends Error {
  readonly reason: keyof typeof problems;
  constructor(reason: keyof typeof problems, cause?: unknown) {
    super(problems[reason], { cause });
    this.reason = reason;
  }
}

export interface PeriodResult {
  checked: readonly [number, number];
  expiresAt: number;
  lastReset: bigint;
  firstEligible: bigint | null;
  resets: boolean;
  capBeforeUse: string;
}

/** Squads v4 spending_limit_use checks elapsed > period, then advances by
 * whole periods. Neither a calendar boundary nor the local clock decides it. */
export function nextUse(item: SpendingLimitView, lastReset: bigint, checked: readonly [number, number]) {
  const seconds = BigInt(PERIODS[item.period].seconds);
  const a = BigInt(checked[0]), b = BigInt(checked[1]);
  if (lastReset < 0n || a < lastReset || b < a || BigInt(item.amount) < 1n ||
    BigInt(item.remaining) < 0n || BigInt(item.remaining) > BigInt(item.amount)) throw new PeriodError("invalid");
  const elapsed = (at: bigint) => seconds > 0n && at - lastReset > seconds ? (at - lastReset) / seconds : 0n;
  const periods = elapsed(a);
  if (periods !== elapsed(b)) throw new PeriodError("time");
  return {
    lastReset, firstEligible: seconds ? lastReset + seconds + 1n : null,
    resets: periods > 0n, capBeforeUse: periods > 0n ? item.amount : item.remaining,
  };
}

function state(snapshot: SquadronSnapshot, item: SpendingLimitView) {
  // Local labels and agent annotations do not come from Squads.
  return JSON.stringify([
    snapshot.multisig, snapshot.createKey, snapshot.configAuthority, snapshot.threshold,
    snapshot.timeLockSec, snapshot.transactionIndex, snapshot.staleTransactionIndex, snapshot.rentCollector,
    snapshot.members.map(m => [m.key, m.initiate, m.vote, m.execute]),
    snapshot.vaults.find(v => v.index === item.vaultIndex)?.address,
    item.address, item.vaultIndex, item.mint, item.amount, item.remaining, item.period, item.members, item.destinations,
  ]);
}

function observedAt(records: (AccountInfo | null)[], initial: AccountInfo[], floor: number) {
  const clock = records[2];
  const reading = clock && clockAgreement(clock, clock);
  if (!clock || !reading || clock.slot < floor || clock.slot !== reading.slot) throw new PeriodError("time");
  if (records.length !== 3 || initial.some((first, index) => {
    const record = records[index];
    return !record || record.slot !== clock.slot || record.address !== first.address || record.dataB64 !== first.dataB64 ||
      record.lamports !== first.lamports || record.owner !== first.owner || record.executable !== first.executable;
  })) throw new PeriodError("mismatch");
  return reading.unixTimestamp;
}

async function read(settings: Settings, snapshot: SquadronSnapshot, item: SpendingLimitView,
  signal: AbortSignal, request: typeof fetch, now: () => number): Promise<PeriodResult> {
  const endpoints = endpointPair(settings);
  if (!endpoints.ok) throw new PeriodError("pair");
  const listed = snapshot.spendingLimits.filter(row => row.address === item.address);
  if (listed.length !== 1 || state(snapshot, listed[0]!) !== state(snapshot, item) ||
    !Number.isSafeInteger(snapshot.slot) || snapshot.slot < 0) throw new PeriodError("invalid");
  const fetcher: typeof fetch = (input, init) => request(input, {
    ...init, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });
  await verifySigningNetwork(settings, fetcher);
  signal.throwIfAborted();
  const pair = endpoints.pair;
  const client = (urls: readonly string[]) => new SolanaRpc([...urls], { signal, fetch: fetcher, batchSize: 1 });
  const addresses = [snapshot.multisig, item.address];
  const { accounts } = await verified(client(pair), addresses, { minContextSlot: snapshot.slot });
  const [group, grant] = accounts;
  if (!group || !grant) throw new PeriodError("missing");
  let lastReset: bigint;
  try {
    const current = spendingLimitView(grant, group.address);
    const roster = squadronSnapshot(group, [current]);
    if (state(snapshot, item) !== state(roster, current)) throw new PeriodError("changed");
    const limit = decodeSquadsAccount(grant, "SpendingLimit");
    lastReset = BigInt(limit.lastReset.toString());
    if (!current.members.length || new Set(current.members).size !== current.members.length ||
        new Set(current.destinations).size !== current.destinations.length) throw new PeriodError("invalid");
  } catch (error) {
    throw error instanceof PeriodError ? error : new PeriodError("invalid", error);
  }
  // readClock alone gives just the earlier timestamp. Read BOTH clocks,
  // each in one context with the exact same multisig and grant as the pair.
  const floor = Math.max(group.slot, grant.slot);
  const legs = await Promise.all(pair.map(endpoint =>
    client([endpoint]).getAccounts([...addresses, CLOCK_SYSVAR], { minContextSlot: floor })));
  signal.throwIfAborted();
  if (!clockAgreement(legs[0]![2] ?? null, legs[1]![2] ?? null)) throw new PeriodError("time");
  const times = legs.map(leg => observedAt(leg, [group, grant], floor));
  const checked: [number, number] = [Math.min(...times), Math.max(...times)];
  const decision = nextUse(item, lastReset, checked);
  // Local time can only invalidate stale evidence. It cannot increase the cap.
  const completed = now();
  if (!Number.isSafeInteger(completed) ||
    times.some(at => Math.abs(at * 1000 - completed) >= PRICE_FRESH_MS.chain)) throw new PeriodError("stale");
  return { ...decision, checked, expiresAt: Math.min(completed, checked[0] * 1000) + PRICE_FRESH_MS.chain };
}

/** User-initiated, read-only, with no display cache, wallet or polling. */
export async function checkPeriod(settings: Settings, snapshot: SquadronSnapshot, item: SpendingLimitView,
  signal: AbortSignal, request = globalThis.fetch, now = Date.now): Promise<PeriodResult> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 15_000);
  const combined = AbortSignal.any([signal, deadline.signal]);
  try {
    return await abortable(combined, () => read(settings, snapshot, item, combined, request, now));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PeriodError) throw error;
    if (error instanceof SigningNetworkError) throw new PeriodError("network", error);
    if (error instanceof LiveDataError && error.code === "ENDPOINT_MISMATCH") throw new PeriodError("mismatch", error);
    throw new PeriodError("unavailable", error);
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}
