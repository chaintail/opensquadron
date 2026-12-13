import type {
  DecodedAction, Exact, Finding, FindingVerdict, ProposalView, Reading,
  RiskCode, SimulationCheck, SquadronSnapshot, UnixMs, VerifiedRead,
} from "@opensquadron/contracts";

type Transfer = Extract<DecodedAction, { kind: "transfer" }>;
type Sources = readonly Reading<string>[];

function finding(check: string, verdict: FindingVerdict, title: string,
  inputs: Record<string, string>, sources: Sources, code?: RiskCode): Finding {
  return { check, verdict, title, inputs, sources: sources.map((s) => ({ ...s })), ...(code ? { code } : {}) };
}

function transfers(proposal: ProposalView): Transfer[] {
  return proposal.actions.filter((a): a is Transfer => a.kind === "transfer");
}

function historySource(history: Reading<ProposalView[]>): Reading<string> {
  return { ...history, value: `${history.value.length} proposals in the supplied history window` };
}

function historyFor(proposal: ProposalView, history: Reading<ProposalView[]>): ProposalView[] {
  return history.value.filter((p) => p.multisig === proposal.multisig && p.index !== proposal.index);
}

/** History must cover executed and pending proposals in the caller's declared window. */
export function checkRecipientNovelty(proposal: ProposalView, history?: Reading<ProposalView[]>, sources: Sources = []): Finding {
  const payments = transfers(proposal);
  if (payments.length === 0) return finding("recipient.novelty", "pass", "No payment recipients to check", {}, sources);
  if (!history || history.stale) return finding("recipient.novelty", "review", "Recipient history is unavailable or stale",
    { reason: history ? "staleHistory" : "missingHistory" }, history ? [...sources, historySource(history)] : sources, "NEW_RECIPIENT");
  const known = new Set(historyFor(proposal, history).filter((p) => p.status === "executed").flatMap(transfers).map((a) => a.to));
  const recipients = [...new Set(payments.map((a) => a.to).filter((to) => !known.has(to)))];
  return finding("recipient.novelty", recipients.length ? "review" : "pass",
    recipients.length ? "First payment to an address in the supplied history window" : "Recipients have received prior payments",
    { recipients: JSON.stringify(recipients), priorProposals: String(history.value.length) }, [...sources, historySource(history)],
    recipients.length ? "NEW_RECIPIENT" : undefined);
}

/** A familiar program id does not make an undecoded instruction safe. */
export function checkUnknownProgram(actions: readonly DecodedAction[], sources: Sources = []): Finding {
  const programs = [...new Set(actions.filter((a) => a.kind === "unknown").map((a) => a.programId))];
  return finding("program.unknown", programs.length ? "stop" : "pass",
    programs.length ? "Calls an instruction no decoder knows" : "All instructions are decoded",
    { programs: JSON.stringify(programs) }, sources, programs.length ? "UNKNOWN_PROGRAM" : undefined);
}

export function checkAuthorityChange(actions: readonly DecodedAction[], sources: Sources = []): Finding {
  const changes = actions.filter((a) => a.kind === "config" || a.kind === "token.authority" || a.kind === "system.takeover");
  const takeover = changes.some((a) => a.kind === "system.takeover");
  const token = changes.some((a) => a.kind === "token.authority");
  const delegateOrClose = changes.some((a) => a.kind === "token.authority" && a.op !== "setAuthority");
  const recorded = changes.some(a => a.kind === "config" && a.before === "");
  const verdict = takeover || token ? "stop" : changes.length ? "review" : "pass";
  return finding("authority.change", verdict,
    verdict === "stop" ? "Changes account control or token permissions" : recorded ? "Recorded request to change squadron settings"
      : changes.length ? "Changes squadron configuration" : "No authority changes",
    { changes: JSON.stringify(changes) }, sources,
    takeover ? "VAULT_TAKEOVER" : token ? (delegateOrClose ? "TOKEN_DELEGATE_OR_CLOSE" : "AUTHORITY_CHANGE") : changes.length ? "AUTHORITY_CHANGE" : undefined);
}

// These helpers only validate/canonicalize strings and compare exact percentages. They do
// no monetary arithmetic: valuation and the aggregated proposal/NAV ratio belong to risk.
function decimal(value: string): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) throw new TypeError("Expected a nonnegative exact decimal string");
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

function comparePercentage(a: Exact, b: Exact): -1 | 0 | 1 {
  const [aw = "0", af = ""] = decimal(a).split(".");
  const [bw = "0", bf = ""] = decimal(b).split(".");
  if (aw.length !== bw.length) return aw.length < bw.length ? -1 : 1;
  if (aw !== bw) return aw < bw ? -1 : 1;
  const left = af.padEnd(Math.max(af.length, bf.length), "0");
  const right = bf.padEnd(left.length, "0");
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Supply the whole proposal's share of NAV, computed with @opensquadron/risk exact helpers. */
export function checkTreasuryShare(sharePct: Reading<Exact> | undefined, thresholdPct: Exact = "25"): Finding {
  const threshold = decimal(thresholdPct);
  if (comparePercentage(threshold, "100") > 0) throw new RangeError("Treasury share threshold must be at most 100 percent");
  if (!sharePct) return finding("treasury.share", "review", "Treasury share is unavailable", { thresholdPct: threshold }, [], "TREASURY_SHARE_HIGH");
  const share = decimal(sharePct.value);
  const high = comparePercentage(share, threshold) > 0;
  return finding("treasury.share", high || sharePct.stale ? "review" : "pass",
    sharePct.stale ? "Treasury share uses stale data" : high ? "Proposal uses a large share of the treasury" : "Treasury share is within the threshold",
    { sharePct: share, thresholdPct: threshold }, [sharePct], sharePct.stale ? "DATA_STALE" : high ? "TREASURY_SHARE_HIGH" : undefined);
}

function samePayment(a: Transfer, b: Transfer): boolean {
  return a.from === b.from && a.to === b.to && a.asset.mint === b.asset.mint
    && a.asset.decimals === b.asset.decimals && decimal(a.amount) === decimal(b.amount);
}

export function checkDuplicatePayment(proposal: ProposalView, history?: Reading<ProposalView[]>, sources: Sources = []): Finding {
  const payments = transfers(proposal);
  const duplicates = payments.flatMap((a, i) => payments.slice(0, i).some((b) => samePayment(a, b)) ? [String(i)] : []);
  const candidates = history ? historyFor(proposal, history).filter((p) => p.status === "executed" || (p.status === "approved" && (!p.stale || p.kind !== "config"))
    || (p.status === "active" && !p.stale)) : [];
  const matches = candidates.filter((p) => transfers(p).some((a) => payments.some((b) => samePayment(a, b)))).map((p) => p.index);
  const unavailable = payments.length > 0 && (!history || history.stale);
  const review = duplicates.length > 0 || matches.length > 0 || unavailable;
  return finding("payment.duplicate", review ? "review" : "pass",
    duplicates.length || matches.length ? "Matches another payment" : unavailable ? "Payment history is unavailable or stale" : "No duplicate payments in the supplied history window",
    { matchingProposals: JSON.stringify(matches), repeatedTransfers: JSON.stringify(duplicates), history: !history ? "missing" : history.stale ? "stale" : "available" },
    history ? [...sources, historySource(history)] : sources, review ? "DUPLICATE_PAYMENT" : undefined);
}

function validTime(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }

export function checkStaleData(readings: Sources, now: UnixMs, maxAgeMs: number): Finding {
  if (!validTime(now) || !validTime(maxAgeMs)) throw new RangeError("Freshness requires nonnegative integer timestamps and age limits");
  if (readings.some((r) => !validTime(r.observedAt) || (r.sourceAt !== undefined && !validTime(r.sourceAt)))) {
    throw new RangeError("Reading timestamps must be nonnegative safe integers");
  }
  const ages = readings.map((r) => now - Math.min(r.observedAt, r.sourceAt ?? r.observedAt));
  const stale = readings.flatMap((r, i) => r.stale || r.observedAt > now || (r.sourceAt !== undefined && r.sourceAt > now) || ages[i]! > maxAgeMs ? [String(i)] : []);
  const review = readings.length === 0 || stale.length > 0;
  return finding("data.stale", review ? "review" : "pass", readings.length === 0 ? "Required data is unavailable" : review ? "Data exceeds the freshness limit" : "Data is within the freshness limit",
    { now: String(now), maxAgeMs: String(maxAgeMs), agesMs: JSON.stringify(ages), staleReadings: JSON.stringify(stale) }, readings, review ? "DATA_STALE" : undefined);
}

/** Execute requires its own confirmed result; an inner-as-vault result can never substitute. */
export function checkSimulation(simulation: SimulationCheck | undefined, scope: SimulationCheck["scope"], sources: Sources = []): Finding {
  const inputs = { requiredScope: scope, scope: simulation?.scope ?? "missing", verdict: simulation?.verdict ?? "missing",
    reason: simulation?.reason ?? "", error: simulation?.error ?? "" };
  if (simulation && simulation.scope !== scope) return finding("simulation.verdict", "stop", "Simulation scope does not match this action", inputs, sources, "SIMULATION_FAILED");
  if (simulation?.verdict === "contradicted") return finding("simulation.verdict", "stop", "Simulation contradicts the decoded actions", inputs, sources, "SIMULATION_CONTRADICTED");
  if (simulation?.error) return finding("simulation.verdict", "stop", "Simulation reported an error", inputs, sources, "SIMULATION_FAILED");
  if (simulation?.verdict === "confirmed" && !simulation.reason) return finding("simulation.verdict", "pass",
    scope === "innerAsVault" ? "Simulated as vault" : "Execute simulation confirmed", inputs, sources);
  return finding("simulation.verdict", scope === "execute" ? "stop" : "review",
    simulation ? "Simulation is unconfirmed" : "Not simulated", inputs, sources, "SIMULATION_FAILED");
}

export function checkAgentConfigProposal(proposal: ProposalView, snapshot: SquadronSnapshot, sources: Sources = []): Finding {
  const config = proposal.kind === "config" || proposal.actions.some((a) => a.kind === "config");
  // Squads stores the creator key, but no membership history. A current
  // human or agent classification cannot establish a former role. Approved
  // vault and batch transactions can still execute after a settings change.
  const decided = proposal.status === "executed" || proposal.status === "rejected" || proposal.status === "cancelled";
  if (config && (decided || (proposal.kind === "config" && proposal.stale))) {
    return finding("agent.configProposal", "review", "The proposer’s role at the time is unknown",
      { creator: proposal.creator, creatorKind: "unknown", configuration: "true" }, sources, "AGENT_CONFIG_PROPOSAL");
  }
  const creator = snapshot.multisig === proposal.multisig ? snapshot.members.find((m) => m.key === proposal.creator) : undefined;
  const verdict = !config || creator?.kind === "human" ? "pass" : creator?.kind === "agent" ? "stop" : "review";
  return finding("agent.configProposal", verdict,
    verdict === "stop" ? "An agent key proposed a configuration change" : verdict === "review" ? "Configuration proposer could not be identified" : "No configuration proposal from an agent key",
    { creator: proposal.creator, creatorKind: creator?.kind ?? "unknown", configuration: String(config) }, sources,
    verdict === "pass" ? undefined : "AGENT_CONFIG_PROPOSAL");
}

function endpointHost(value: string): string | undefined {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.hostname.replace(/\.$/, "").toLowerCase() : undefined;
  } catch { return undefined; }
}

/** Consumes the device's byte-comparison result. This function does not perform RPC reads. */
export function checkEndpointMismatch(read: VerifiedRead, sources: Sources = []): Finding {
  const [a, b] = read.endpoints.map(endpointHost);
  const independent = !!a && !!b && a !== b;
  const complete = read.accounts.length > 0 && read.accounts.every((account) => account.address.length > 0
    && /^[a-f0-9]{64}$/.test(account.dataHash) && validTime(account.slot));
  const stop = !read.match || !independent || !complete;
  return finding("endpoint.mismatch", stop ? "stop" : "pass",
    stop ? "Two independent endpoint reads have not matched" : "Accounts match across two independent endpoints",
    { endpoints: JSON.stringify(read.endpoints), match: String(read.match), independentHosts: String(independent),
      accounts: JSON.stringify(read.accounts), complete: String(complete), acknowledgeable: "false" }, sources,
    stop ? "ENDPOINT_MISMATCH" : undefined);
}

/** Runs all nine checks without network, clock, storage, keys or acknowledgement state. */
export function checkProposal(input: {
  proposal: ProposalView;
  snapshot: SquadronSnapshot;
  history?: Reading<ProposalView[]>;
  treasurySharePct?: Reading<Exact>;
  treasuryShareThresholdPct?: Exact;
  sources: Sources;
  now: UnixMs;
  maxAgeMs: number;
  scope: SimulationCheck["scope"];
}): Finding[] {
  const { proposal, snapshot, sources } = input;
  // Freshness applies to auxiliary inputs as well as the proposal's supplied sources.
  const history = input.history ? { ...input.history, stale: input.history.stale
    || checkStaleData([historySource(input.history)], input.now, input.maxAgeMs).verdict !== "pass" } : undefined;
  const share = input.treasurySharePct ? { ...input.treasurySharePct, stale: input.treasurySharePct.stale
    || checkStaleData([input.treasurySharePct], input.now, input.maxAgeMs).verdict !== "pass" } : undefined;
  const readings = [...sources, ...(history ? [historySource(history)] : []), ...(share ? [share] : [])];
  return [
    checkRecipientNovelty(proposal, history, sources),
    checkUnknownProgram(proposal.actions, sources),
    checkAuthorityChange(proposal.actions, sources),
    checkTreasuryShare(share, input.treasuryShareThresholdPct),
    checkDuplicatePayment(proposal, history, sources),
    checkStaleData(readings, input.now, input.maxAgeMs),
    checkSimulation(input.scope === "execute" ? proposal.executeCheck : proposal.simulation, input.scope, sources),
    checkAgentConfigProposal(proposal, snapshot, sources),
    checkEndpointMismatch(proposal.read, sources),
  ];
}
