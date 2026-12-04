/**
 * Treasury health checks H1 to H7. Each check is a pure function from a snapshot (and, where named,
 * proposals or nonce evidence) to exactly one `Finding`. A check whose inputs were not read says so
 * with a `review` verdict; it never reports a pass for something it did not look at.
 */
import type { Address, Exact, Finding, ProposalView, Reading, SquadronSnapshot, U64, UnixMs } from '@opensquadron/contracts';
import { compareExact } from './decimal.ts';
import { innerNonceHits } from './nonce.ts';
import type { NonceEvidence } from './nonce.ts';

export interface HealthOptions {
  /** Observation time stamped on every reading. */
  now: UnixMs;
  /** Endpoint the snapshot was read from. */
  endpoint: string;
  /** Value held in the vaults, in USD, when the caller knows it. Raises H1 severity. */
  vaultValueUsd?: Exact;
  /** Vault value at or above which a zero time lock is a Stop. Default 100000. */
  highValueUsd?: Exact;
  /** Per-period spending-limit amount counted as large, in raw units by mint ("SOL" for lamports). Default 10 SOL. */
  largeSpendingLimit?: Record<string, U64>;
  /** An approved, executable proposal older than this is reported as lingering. Default one day. */
  lingerMs?: number;
}
export interface HealthEvidence {
  /** Proposals as loaded by `loadProposals`. Needed by H5 and by the inner-message part of H6. */
  proposals?: ProposalView[];
  nonce?: NonceEvidence;
}

const DEFAULT_HIGH_VALUE_USD = '100000';
const DEFAULT_LARGE_LIMIT: Record<string, U64> = { SOL: '10000000000' };
const DEFAULT_LINGER_MS = 86_400_000;

function reading(snapshot: SquadronSnapshot, options: HealthOptions, value: string): Reading<string> {
  return { value, source: 'chain', observedAt: options.now, slot: snapshot.slot, stale: false, endpoint: options.endpoint };
}
function finding(snapshot: SquadronSnapshot, options: HealthOptions, f: Omit<Finding, 'sources'> & { evidence: string }): Finding {
  const { evidence, ...rest } = f;
  return { ...rest, sources: [reading(snapshot, options, evidence)] };
}
const list = (items: string[]) => items.join(',');

/** H1: a zero time lock lets an approved proposal execute at once. */
export function checkTimeLock(snapshot: SquadronSnapshot, options: HealthOptions): Finding {
  const inputs: Record<string, string> = { multisig: snapshot.multisig, timeLockSec: String(snapshot.timeLockSec) };
  if (options.vaultValueUsd !== undefined) inputs.vaultValueUsd = options.vaultValueUsd;
  if (snapshot.timeLockSec > 0) {
    return finding(snapshot, options, { check: 'health.H1.timeLock', verdict: 'pass', title: 'A time lock delays every execution', inputs, evidence: `time_lock = ${snapshot.timeLockSec} s` });
  }
  const high = options.vaultValueUsd !== undefined && compareExact(options.vaultValueUsd, options.highValueUsd ?? DEFAULT_HIGH_VALUE_USD) >= 0;
  return finding(snapshot, options, {
    check: 'health.H1.timeLock', verdict: high ? 'stop' : 'review', code: 'HEALTH', inputs,
    title: high ? 'No time lock on a vault holding significant value' : 'No time lock: an approved proposal executes at once',
    evidence: 'time_lock = 0 s',
  });
}

/** H2: the threshold is compared with voters, the members holding the Vote bit. */
export function checkThreshold(snapshot: SquadronSnapshot, options: HealthOptions): Finding {
  const voters = snapshot.members.filter(m => m.vote);
  const executors = snapshot.members.filter(m => m.execute);
  const n = voters.length;
  const inputs: Record<string, string> = { multisig: snapshot.multisig, threshold: String(snapshot.threshold), voters: String(n), members: String(snapshot.members.length), executors: String(executors.length) };
  const evidence = `threshold ${snapshot.threshold} of ${n} voters`;
  const soloKey = voters.find(m => m.execute);
  const problems: { verdict: 'review' | 'stop'; title: string }[] = [];
  if (snapshot.threshold === 1 && n > 1) {
    if (soloKey) {
      inputs.soloKey = soloKey.key;
      problems.push({ verdict: 'stop', title: 'One key can vote and execute alone: threshold 1 with several voters' });
    } else {
      problems.push({ verdict: 'review', title: 'Threshold 1 with several voters: one vote approves' });
    }
  } else if (snapshot.threshold === 1 && n === 1) {
    problems.push({ verdict: 'review', title: 'One voter and threshold 1: no second signature is ever needed' });
  } else if (snapshot.threshold < Math.ceil(n / 2)) {
    problems.push({ verdict: 'review', title: 'Threshold is below a majority of the voters' });
  }
  if (executors.length === 0) {
    problems.push({ verdict: 'review', title: 'No member can execute an approved proposal' });
  } else if (executors.length === 1 && n > 1) {
    inputs.soleExecutor = executors[0]!.key;
    problems.push({ verdict: 'review', title: 'One key is the only member who can execute' });
  }
  if (problems.length === 0) {
    return finding(snapshot, options, { check: 'health.H2.threshold', verdict: 'pass', title: 'Threshold is a majority of the voters', inputs, evidence });
  }
  const worst = problems.some(p => p.verdict === 'stop') ? 'stop' : 'review';
  return finding(snapshot, options, {
    check: 'health.H2.threshold', verdict: worst, code: 'HEALTH', inputs,
    title: (problems.find(p => p.verdict === worst) ?? problems[0]!).title, evidence: `${evidence}; ${problems.map(p => p.title).join('; ')}`,
  });
}

/** H3: a config authority rewrites members and threshold with no vote. */
export function checkControlled(snapshot: SquadronSnapshot, options: HealthOptions): Finding {
  const inputs: Record<string, string> = { multisig: snapshot.multisig, configAuthority: snapshot.configAuthority ?? 'none' };
  if (snapshot.configAuthority === null) {
    return finding(snapshot, options, { check: 'health.H3.controlled', verdict: 'pass', title: 'No config authority: members and threshold change only by vote', inputs, evidence: 'config_authority = 11111111111111111111111111111111' });
  }
  return finding(snapshot, options, {
    check: 'health.H3.controlled', verdict: 'stop', code: 'HEALTH', inputs,
    title: 'A config authority can rewrite members and threshold with no vote', evidence: `config_authority = ${snapshot.configAuthority}`,
  });
}

/** H4: spending limits bypass the threshold and the time lock. */
export function checkSpendingLimits(snapshot: SquadronSnapshot, options: HealthOptions): Finding {
  const limits = snapshot.spendingLimits;
  const inputs: Record<string, string> = { multisig: snapshot.multisig, spendingLimits: String(limits.length) };
  if (limits.length === 0) {
    return finding(snapshot, options, { check: 'health.H4.spendingLimits', verdict: 'pass', title: 'No spending limits bypass the threshold', inputs, evidence: '0 spending limit accounts' });
  }
  const memberKeys = new Set<Address>(snapshot.members.map(m => m.key));
  const large = { ...DEFAULT_LARGE_LIMIT, ...options.largeSpendingLimit };
  const outside = new Set<Address>();
  const anyRecipient: Address[] = [];
  const largeOnes: Address[] = [];
  for (const l of limits) {
    for (const k of l.members) if (!memberKeys.has(k)) outside.add(k);
    if (l.destinations.length === 0) anyRecipient.push(l.address);
    const cap = large[l.mint];
    if (cap !== undefined && BigInt(l.amount) >= BigInt(cap)) largeOnes.push(l.address);
  }
  inputs.limits = list(limits.map(l => `${l.address}:${l.mint}:${l.amount}/${l.period}`));
  if (outside.size > 0) inputs.membersOutsideMultisig = list([...outside]);
  if (anyRecipient.length > 0) inputs.anyRecipient = list(anyRecipient);
  if (largeOnes.length > 0) inputs.largeAmount = list(largeOnes);
  const stop = outside.size > 0 || anyRecipient.some(a => largeOnes.includes(a));
  return finding(snapshot, options, {
    check: 'health.H4.spendingLimits', verdict: stop ? 'stop' : 'review', code: 'HEALTH', inputs,
    title: outside.size > 0 ? 'A spending limit names a key that is not a member' : stop ? 'A large spending limit pays any recipient' : 'Spending limits spend without a vote or a time lock',
    evidence: `${limits.length} spending limit account(s)`,
  });
}

/** H5: approved vault and batch proposals still execute after they go stale and after their approvers leave. */
export function checkApprovedUnexecuted(snapshot: SquadronSnapshot, proposals: ProposalView[] | undefined, options: HealthOptions): Finding {
  const check = 'health.H5.approvedUnexecuted';
  const inputs: Record<string, string> = { multisig: snapshot.multisig, staleTransactionIndex: snapshot.staleTransactionIndex };
  if (proposals === undefined) {
    return finding(snapshot, options, { check, verdict: 'review', code: 'HEALTH', title: 'Proposals were not read: approved-but-unexecuted check did not run', inputs, evidence: 'no proposal list' });
  }
  const approved = proposals.filter(p => p.status === 'approved');
  inputs.approved = list(approved.map(p => `${p.index}:${p.kind}${p.stale ? ':stale' : ''}`));
  inputs.proposalsRead = String(proposals.length);
  const stale = approved.filter(p => p.stale && p.kind !== 'config');
  const linger = options.lingerMs ?? DEFAULT_LINGER_MS;
  const lingering = approved.filter(p => !p.stale && p.executableAt !== undefined && options.now >= p.executableAt && options.now - p.statusAt >= linger);
  if (stale.length > 0) {
    inputs.staleApproved = list(stale.map(p => p.index));
    return finding(snapshot, options, { check, verdict: 'stop', code: 'HEALTH', inputs, title: 'Approved proposals older than the stale index can still execute', evidence: `${stale.length} approved stale proposal(s)` });
  }
  if (lingering.length > 0) {
    inputs.lingering = list(lingering.map(p => p.index));
    return finding(snapshot, options, { check, verdict: 'review', code: 'HEALTH', inputs, title: 'Approved proposals are executable and have not been executed', evidence: `${lingering.length} approved proposal(s) past their time lock` });
  }
  return finding(snapshot, options, { check, verdict: 'pass', title: 'No approved proposal is left unexecuted', inputs, evidence: `${approved.length} approved of ${proposals.length} read` });
}

/** H6: durable-nonce use, from the proposal signature scan, member nonce accounts and inner messages. */
export function checkDurableNonce(snapshot: SquadronSnapshot, proposals: ProposalView[] | undefined, nonce: NonceEvidence | undefined, options: HealthOptions): Finding {
  const check = 'health.H6.durableNonce';
  const inputs: Record<string, string> = { multisig: snapshot.multisig };
  const inner = proposals === undefined ? undefined : innerNonceHits(proposals);
  const missing: string[] = [];
  if (!nonce?.signatures) missing.push('signature scan');
  if (!nonce?.accounts) missing.push('member nonce accounts');
  if (!inner) missing.push('inner messages');
  if (nonce?.signatures) {
    inputs.proposalsScanned = String(nonce.signatures.proposalsScanned);
    if (nonce.signatures.hits.length > 0) inputs.signatureHits = list(nonce.signatures.hits.map(h => `${h.proposalIndex}:${h.reason}:${h.signature}`));
  }
  if (nonce?.accounts) {
    inputs.memberNonceAccounts = String(nonce.accounts.found.length);
    if (nonce.accounts.found.length > 0) inputs.nonceAccounts = list(nonce.accounts.found.map(a => `${a.address}:${a.authority}`));
  }
  if (inner) {
    inputs.innerNonceProposals = list(inner.hits.map(h => `${h.proposalIndex}:${h.ops.join('+')}`));
    if (inner.undecodable.length > 0) inputs.undecodableInner = list(inner.undecodable);
  }
  if (missing.length > 0) inputs.notRun = list(missing);
  const base = { check, code: 'NONCE_USE' as const, inputs };
  if ((nonce?.signatures?.hits.length ?? 0) > 0) {
    return finding(snapshot, options, { ...base, verdict: 'stop', title: 'An approval was sent with a durable nonce: it may have been signed ahead of time', evidence: `${nonce!.signatures!.hits.length} durable-nonce transaction(s) on proposal accounts` });
  }
  if (inner && inner.hits.length > 0) {
    return finding(snapshot, options, { ...base, verdict: 'review', title: 'A proposal creates, authorizes or withdraws a nonce account', evidence: `${inner.hits.length} proposal(s) with nonce instructions` });
  }
  if ((nonce?.accounts?.found.length ?? 0) > 0) {
    return finding(snapshot, options, { ...base, verdict: 'review', title: 'A member controls a nonce account and can sign ahead of time', evidence: `${nonce!.accounts!.found.length} member nonce account(s)` });
  }
  if (missing.length > 0) {
    return finding(snapshot, options, { ...base, verdict: 'review', title: `Durable-nonce scan incomplete: ${missing.join(', ')} not read`, evidence: 'no nonce use found in the parts that ran' });
  }
  return finding(snapshot, options, { check, verdict: 'pass', title: 'No durable-nonce use found', inputs, evidence: 'no nonce use in signatures, member accounts or inner messages' });
}

/** H7: without a rent collector the multisig's accounts can never be reclaimed. Lowest severity. */
export function checkRentCollector(snapshot: SquadronSnapshot, options: HealthOptions): Finding {
  const inputs: Record<string, string> = { multisig: snapshot.multisig, rentCollector: snapshot.rentCollector ?? 'none' };
  if (snapshot.rentCollector !== null) {
    return finding(snapshot, options, { check: 'health.H7.rentCollector', verdict: 'pass', title: 'A rent collector can reclaim closed accounts', inputs, evidence: `rent_collector = ${snapshot.rentCollector}` });
  }
  return finding(snapshot, options, { check: 'health.H7.rentCollector', verdict: 'review', code: 'HEALTH', inputs, title: 'No rent collector: account rent can never be reclaimed', evidence: 'rent_collector = none' });
}

/** All seven checks, in order H1 to H7. */
export function healthFindings(snapshot: SquadronSnapshot, evidence: HealthEvidence, options: HealthOptions): Finding[] {
  return [
    checkTimeLock(snapshot, options),
    checkThreshold(snapshot, options),
    checkControlled(snapshot, options),
    checkSpendingLimits(snapshot, options),
    checkApprovedUnexecuted(snapshot, evidence.proposals, options),
    checkDurableNonce(snapshot, evidence.proposals, evidence.nonce, options),
    checkRentCollector(snapshot, options),
  ];
}
