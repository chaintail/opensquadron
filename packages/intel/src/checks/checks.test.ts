import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecodedAction, Finding, ProposalView, Reading, SimulationCheck, SquadronSnapshot } from "@opensquadron/contracts";
import { FindingSchema } from "@opensquadron/contracts";
import {
  checkAgentConfigProposal, checkAuthorityChange, checkDuplicatePayment, checkEndpointMismatch,
  checkProposal, checkRecipientNovelty, checkSimulation, checkStaleData, checkTreasuryShare, checkUnknownProgram,
} from "@opensquadron/intel";

// Fixed inputs only: no network, keys or current-clock reads.
const now = 1_796_385_600_000;
const vault = "11111111111111111111111111111111";
const recipient = "GUj1t7yjREx1fWnxoMLhT8MDXdxrf7Ryd5kEeXnpuAQP";
const human = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const agent = "8DgwLzqG2AXmPMnJsy6y6CiDmcDvAcGS38j6KLxD2MnK";
const payment: DecodedAction = { kind: "transfer", asset: { mint: "SOL", decimals: 9 }, from: vault, to: recipient, amount: "10" };
const config: DecodedAction = { kind: "config", op: "changeThreshold", before: "2", after: "1" };
const unknown: DecodedAction = { kind: "unknown", programId: agent, accounts: [], dataHex: "ff" };
const source: Reading<string> = { value: "Proposal account bytes", source: "chain", observedAt: now, sourceAt: now - 1_000,
  slot: 381245117, stale: false, endpoint: "https://api.mainnet-beta.solana.com" };
const confirmed: SimulationCheck = { scope: "innerAsVault", verdict: "confirmed", diffs: [] };
const snapshot: SquadronSnapshot = { multisig: human, createKey: human, configAuthority: null, threshold: 2,
  timeLockSec: 60, transactionIndex: "7", staleTransactionIndex: "0", rentCollector: vault,
  members: [{ key: human, kind: "human", initiate: true, vote: true, execute: true },
    { key: agent, kind: "agent", initiate: true, vote: false, execute: false }],
  vaults: [{ index: 0, address: vault }], spendingLimits: [], slot: 381245117 };

function proposal(patch: Partial<ProposalView> = {}): ProposalView {
  return { multisig: human, index: "7", kind: "vault", status: "active", stale: false, statusAt: now,
    threshold: 2, rejectCutoff: 1, approved: [], rejected: [], cancelled: [], creator: human,
    actions: [payment], flags: [], simulation: confirmed,
    read: { accounts: [{ address: human, dataHash: "ab".repeat(32), slot: 381245117 }],
      endpoints: ["https://api.mainnet-beta.solana.com", "https://rpc.example.org/v1/rpc"], match: true },
    pdas: { transaction: recipient, proposal: human }, ...patch };
}
function history(rows: ProposalView[] = [proposal({ index: "1", status: "executed" })], patch: Partial<Reading<ProposalView[]>> = {}): Reading<ProposalView[]> {
  return { ...source, value: rows, ...patch };
}
function share(value = "10", patch: Partial<Reading<string>> = {}): Reading<string> { return { ...source, value, ...patch }; }
function check(result: Finding, verdict: Finding["verdict"], code?: Finding["code"]): Finding {
  assert.deepEqual(FindingSchema.parse(result), result);
  assert.equal(result.verdict, verdict);
  assert.equal(result.code, code);
  assert.ok(result.title.length > 0);
  return result;
}

test("recipient.novelty fixtures: pass for prior executed payment, review for unseen recipient", () => {
  check(checkRecipientNovelty(proposal(), history()), "pass");
  const novel = check(checkRecipientNovelty(proposal(), history([])), "review", "NEW_RECIPIENT");
  assert.deepEqual(JSON.parse(novel.inputs.recipients!), [recipient]);
  assert.equal(novel.sources[0]?.endpoint, source.endpoint);
});

test("recipient.novelty never treats pending, self or another squadron's payments as history", () => {
  for (const rows of [[proposal()], [proposal({ index: "1", status: "approved" })],
    [proposal({ index: "1", status: "executed", multisig: recipient })]]) {
    check(checkRecipientNovelty(proposal(), history(rows)), "review", "NEW_RECIPIENT");
  }
  check(checkRecipientNovelty(proposal()), "review", "NEW_RECIPIENT");
  check(checkRecipientNovelty(proposal(), history(undefined, { stale: true })), "review", "NEW_RECIPIENT");
  check(checkRecipientNovelty(proposal({ actions: [config] })), "pass");
});

test("program.unknown fixtures: pass for known actions, stop for any undecoded instruction", () => {
  check(checkUnknownProgram([payment, config]), "pass");
  const result = check(checkUnknownProgram([payment, unknown, unknown], [source]), "stop", "UNKNOWN_PROGRAM");
  assert.deepEqual(JSON.parse(result.inputs.programs!), [agent]);
  assert.deepEqual(result.sources, [source]);
});

test("authority.change fixtures: pass without changes, review governance, stop account control changes", () => {
  check(checkAuthorityChange([payment]), "pass");
  check(checkAuthorityChange([config]), "review", "AUTHORITY_CHANGE");
  check(checkAuthorityChange([{ kind: "token.authority", op: "setAuthority", account: vault, to: agent }]), "stop", "AUTHORITY_CHANGE");
  for (const op of ["approve", "closeAccount"] as const) {
    check(checkAuthorityChange([{ kind: "token.authority", op, account: vault }]), "stop", "TOKEN_DELEGATE_OR_CLOSE");
  }
  for (const op of ["assign", "allocate"] as const) {
    check(checkAuthorityChange([config, { kind: "system.takeover", op, account: vault, to: agent }]), "stop", "VAULT_TAKEOVER");
  }
});

test("treasury.share fixtures: pass at or below threshold, review above it", () => {
  for (const amount of ["0", "24.999999999999999999", "25.000"]) check(checkTreasuryShare(share(amount)), "pass");
  const result = check(checkTreasuryShare(share("25.000000000000000001")), "review", "TREASURY_SHARE_HIGH");
  assert.equal(result.inputs.sharePct, "25.000000000000000001");
  assert.equal(result.inputs.thresholdPct, "25");
  assert.deepEqual(result.sources, [share("25.000000000000000001")]);
  check(checkTreasuryShare(share("9007199254740993.1"), "100"), "review", "TREASURY_SHARE_HIGH");
  check(checkTreasuryShare(share("0.1"), "0.100000000000000001"), "pass");
});

test("treasury.share missing or stale valuation cannot pass; invalid numeric input fails validation", () => {
  check(checkTreasuryShare(undefined), "review", "TREASURY_SHARE_HIGH");
  check(checkTreasuryShare(share("1", { stale: true })), "review", "DATA_STALE");
  for (const value of ["-1", "01", "1e2", "NaN", "", "1."]) assert.throws(() => checkTreasuryShare(share(value)), TypeError);
  assert.throws(() => checkTreasuryShare(share(), "100.00000000000000001"), RangeError);
  assert.throws(() => checkTreasuryShare(share(), "-1"), TypeError);
});

test("payment.duplicate fixtures: pass for different payment, review for same exact payment", () => {
  const different = proposal({ index: "1", status: "executed", actions: [{ ...payment, amount: "11" }] });
  check(checkDuplicatePayment(proposal(), history([different])), "pass");
  const result = check(checkDuplicatePayment(proposal(), history()), "review", "DUPLICATE_PAYMENT");
  assert.deepEqual(JSON.parse(result.inputs.matchingProposals!), ["1"]);
  check(checkDuplicatePayment(proposal({ actions: [{ ...payment, amount: "10.0000" }] }), history()), "review", "DUPLICATE_PAYMENT");
});

test("payment.duplicate respects lifecycle, squadron, source account, mint, decimals and exact precision", () => {
  for (const status of ["active", "approved", "executed"] as const) {
    check(checkDuplicatePayment(proposal(), history([proposal({ index: "1", status })])), "review", "DUPLICATE_PAYMENT");
  }
  // An approved stale vault proposal can still execute; an active stale one cannot.
  check(checkDuplicatePayment(proposal(), history([proposal({ index: "1", status: "approved", stale: true })])), "review", "DUPLICATE_PAYMENT");
  for (const patch of [
    { index: "7" }, { index: "1", multisig: recipient },
    ...(["draft", "rejected", "cancelled"] as const).map((status) => ({ index: "1", status })),
    { index: "1", status: "active" as const, stale: true },
    { index: "1", status: "approved" as const, kind: "config" as const, stale: true },
    ...[{ ...payment, from: recipient }, { ...payment, to: human }, { ...payment, asset: { mint: recipient, decimals: 9 } },
      { ...payment, asset: { mint: "SOL", decimals: 8 } }, { ...payment, amount: "10.000000000000000001" }]
      .map((action) => ({ index: "1", actions: [action] })),
  ]) check(checkDuplicatePayment(proposal(), history([proposal(patch)])), "pass");
  const huge = { ...payment, amount: "9007199254740993" };
  check(checkDuplicatePayment(proposal({ actions: [huge] }), history([proposal({ index: "1", actions: [{ ...huge, amount: "9007199254740992" }] })])), "pass");
  const repeated = check(checkDuplicatePayment(proposal({ actions: [payment, payment] }), history([])), "review", "DUPLICATE_PAYMENT");
  assert.deepEqual(JSON.parse(repeated.inputs.repeatedTransfers!), ["1"]);
  check(checkDuplicatePayment(proposal()), "review", "DUPLICATE_PAYMENT");
  check(checkDuplicatePayment(proposal(), history([], { stale: true })), "review", "DUPLICATE_PAYMENT");
  check(checkDuplicatePayment(proposal({ actions: [] })), "pass");
});

test("data.stale fixtures: pass on freshness boundary, review just outside it", () => {
  check(checkStaleData([share("138.20", { observedAt: now - 120_000, sourceAt: now - 120_000 })], now, 120_000), "pass");
  const result = check(checkStaleData([share("138.20", { sourceAt: now - 120_001 })], now, 120_000), "review", "DATA_STALE");
  assert.equal(result.inputs.agesMs, "[120001]");
  assert.equal(result.sources[0]?.sourceAt, now - 120_001);
  assert.equal(result.sources[0]?.endpoint, source.endpoint);
});

test("data.stale checks provider age, observation age, stale bit, missing and invalid timestamps", () => {
  for (const patch of [{ stale: true }, { sourceAt: now - 121_000 }, { observedAt: now - 121_000, sourceAt: now },
    { observedAt: now + 1 }, { sourceAt: now + 1 }]) {
    check(checkStaleData([share("1", patch)], now, 120_000), "review", "DATA_STALE");
  }
  check(checkStaleData([], now, 120_000), "review", "DATA_STALE");
  check(checkStaleData([{ value: "1", source: "pyth", observedAt: now, stale: false }], now, 0), "pass");
  for (const patch of [{ observedAt: -1 }, { sourceAt: NaN }]) {
    assert.throws(() => checkStaleData([share("1", patch)], now, 120_000), RangeError);
  }
  assert.throws(() => checkStaleData([source], now, -1), RangeError);
  assert.throws(() => checkStaleData([source], NaN, 1), RangeError);
});

test("simulation.verdict fixtures: confirmed pass, unconfirmed review, contradicted stop", () => {
  assert.equal(check(checkSimulation(confirmed, "innerAsVault"), "pass").title, "Simulated as vault");
  check(checkSimulation({ ...confirmed, verdict: "unconfirmed", reason: "notFilledYet" }, "innerAsVault"), "review", "SIMULATION_FAILED");
  check(checkSimulation({ ...confirmed, verdict: "contradicted" }, "innerAsVault"), "stop", "SIMULATION_CONTRADICTED");
});

test("simulation.verdict execute needs confirmed execute scope; no top-level success implies fill", () => {
  check(checkSimulation(confirmed, "execute"), "stop", "SIMULATION_FAILED");
  check(checkSimulation(undefined, "execute"), "stop", "SIMULATION_FAILED");
  check(checkSimulation(undefined, "innerAsVault"), "review", "SIMULATION_FAILED");
  check(checkSimulation({ ...confirmed, scope: "execute" }, "execute"), "pass");
  for (const reason of ["locked", "notFilledYet", "staleOracle", "venueRefusesFill", "priceBandPassed", "insufficientFunds", "programError"] as const) {
    check(checkSimulation({ ...confirmed, scope: "execute", verdict: "unconfirmed", reason }, "execute"), "stop", "SIMULATION_FAILED");
  }
  check(checkSimulation({ ...confirmed, error: "program refused the instruction" }, "innerAsVault"), "stop", "SIMULATION_FAILED");
  check(checkSimulation({ ...confirmed, reason: "locked" }, "innerAsVault"), "review", "SIMULATION_FAILED");
});

test("agent.configProposal fixtures: human pass, unidentified review, agent stop", () => {
  check(checkAgentConfigProposal(proposal({ kind: "config", actions: [config] }), snapshot), "pass");
  check(checkAgentConfigProposal(proposal({ creator: recipient, actions: [config] }), snapshot), "review", "AGENT_CONFIG_PROPOSAL");
  const result = check(checkAgentConfigProposal(proposal({ creator: agent, actions: [config] }), snapshot), "stop", "AGENT_CONFIG_PROPOSAL");
  assert.equal(result.inputs.creatorKind, "agent");
  check(checkAgentConfigProposal(proposal({ creator: agent }), snapshot), "pass");
  check(checkAgentConfigProposal(proposal({ creator: agent, kind: "config", actions: [] }), snapshot), "stop", "AGENT_CONFIG_PROPOSAL");
  check(checkAgentConfigProposal(proposal({ actions: [config] }), { ...snapshot, multisig: recipient }), "review", "AGENT_CONFIG_PROPOSAL");
});

test("later membership cannot prove or disprove a historical agent role", () => {
  const remove: DecodedAction = { kind: "config", op: "removeMember", before: "", after: recipient };
  for (const creator of [human, agent, recipient]) {
    for (const [status, stale] of [
      ["executed", false], ["cancelled", false], ["rejected", false],
      ["draft", true], ["active", true], ["approved", true],
    ] as const) {
      const view = proposal({ creator, kind: "config", status, stale, actions: [remove] });
      const role = check(checkAgentConfigProposal(view, snapshot, [source]), "review", "AGENT_CONFIG_PROPOSAL");
      assert.deepEqual(role.inputs, { creator, creatorKind: "unknown", configuration: "true" });
      assert.deepEqual(role.sources, [source]);
      assert.match(role.title, /role at the time is unknown/);
    }
  }
  const authority = check(checkAuthorityChange([remove]), "review", "AUTHORITY_CHANGE");
  assert.deepEqual(JSON.parse(authority.inputs.changes!), [remove]);
  assert.match(authority.title, /Recorded request/);
  check(checkAuthorityChange([remove, { kind: "system.takeover", op: "assign", account: vault, to: agent }]), "stop", "VAULT_TAKEOVER");
  for (const status of ["active", "draft", "approved"] as const) {
    check(checkAgentConfigProposal(proposal({ creator: agent, kind: "config", status, actions: [config] }), snapshot),
      "stop", "AGENT_CONFIG_PROPOSAL");
  }
  for (const kind of ["vault", "batch"] as const) {
    check(checkAgentConfigProposal(proposal({ creator: agent, kind, stale: true, status: "approved", actions: [config] }), snapshot),
      "stop", "AGENT_CONFIG_PROPOSAL");
  }
  const mismatched = proposal({ creator: human, kind: "config", status: "executed", actions: [remove, unknown],
    read: { ...proposal().read, match: false } });
  const rows = checkProposal({ proposal: mismatched, snapshot, sources: [source], now, maxAgeMs: 60_000, scope: "innerAsVault" });
  assert.equal(rows.find(r => r.check === "agent.configProposal")?.verdict, "review");
  assert.equal(rows.find(r => r.check === "endpoint.mismatch")?.verdict, "stop");
  assert.equal(rows.find(r => r.check === "program.unknown")?.verdict, "stop");
});

test("endpoint.mismatch fixtures: compared matching reads pass; mismatch is an unacknowledgeable stop", () => {
  check(checkEndpointMismatch(proposal().read, [source]), "pass");
  const result = check(checkEndpointMismatch({ ...proposal().read, match: false }, [source]), "stop", "ENDPOINT_MISMATCH");
  assert.equal(result.inputs.acknowledgeable, "false");
  assert.deepEqual(JSON.parse(result.inputs.accounts!), proposal().read.accounts);
  assert.deepEqual(result.sources, [source]);
});

test("endpoint.mismatch rejects absent evidence and equivalent endpoint hosts", () => {
  const read = proposal().read;
  for (const endpoints of [
    [read.endpoints[0], read.endpoints[0]], [read.endpoints[0], "https://API.MAINNET-BETA.SOLANA.COM.:443/other?key=x"],
    [read.endpoints[0], "http://api.mainnet-beta.solana.com:8081/"], [read.endpoints[0], "not a URL"],
    [read.endpoints[0], "file:///tmp/rpc"],
  ] satisfies [string, string][]) check(checkEndpointMismatch({ ...read, endpoints }), "stop", "ENDPOINT_MISMATCH");
  check(checkEndpointMismatch({ ...read, accounts: [] }), "stop", "ENDPOINT_MISMATCH");
  for (const patch of [{ dataHash: "" }, { slot: -1 }, { address: "" }]) {
    check(checkEndpointMismatch({ ...read, accounts: [{ ...read.accounts[0]!, ...patch }] }), "stop", "ENDPOINT_MISMATCH");
  }
});

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

test("all nine checks are exported, schema-compatible, deterministic and leave inputs untouched", () => {
  const input = freeze({ proposal: proposal(), snapshot, history: history([]), treasurySharePct: share("30"),
    sources: [source], now, maxAgeMs: 120_000, scope: "innerAsVault" as const });
  const result = checkProposal(input);
  assert.equal(result.length, 9);
  assert.equal(new Set(result.map((r) => r.check)).size, 9);
  assert.deepEqual(result.map((r) => r.verdict), ["review", "pass", "pass", "review", "pass", "pass", "pass", "pass", "pass"]);
  for (const row of result) assert.deepEqual(FindingSchema.parse(row), row);
  assert.deepEqual(checkProposal(input), result);
});

test("aggregate ages auxiliary history and valuation, and never falls back to approval simulation at execute", () => {
  const result = checkProposal({ proposal: proposal(), snapshot, history: history(undefined, { sourceAt: now - 120_001 }),
    treasurySharePct: share("1", { sourceAt: now - 120_001 }), sources: [source], now, maxAgeMs: 120_000, scope: "execute" });
  for (const name of ["recipient.novelty", "payment.duplicate", "treasury.share", "data.stale"]) {
    assert.equal(result.find((r) => r.check === name)?.verdict, "review");
  }
  assert.equal(result.find((r) => r.check === "simulation.verdict")?.verdict, "stop");
  const mismatch = checkProposal({ proposal: proposal({ read: { ...proposal().read, match: false } }), snapshot,
    history: history([]), treasurySharePct: share("1"), sources: [source], now, maxAgeMs: 120_000, scope: "innerAsVault" });
  assert.equal(mismatch.find((r) => r.check === "endpoint.mismatch")?.verdict, "stop");
});

// Acceptance matrix: one independently named fixture for every supported check/verdict pair.
const verdictFixtures: { name: string; verdict: Finding["verdict"]; code?: Finding["code"]; run: () => Finding }[] = [
  { name: "recipient.novelty", verdict: "pass", run: () => checkRecipientNovelty(proposal(), history()) },
  { name: "recipient.novelty", verdict: "review", code: "NEW_RECIPIENT", run: () => checkRecipientNovelty(proposal(), history([])) },
  { name: "program.unknown", verdict: "pass", run: () => checkUnknownProgram([payment]) },
  { name: "program.unknown", verdict: "stop", code: "UNKNOWN_PROGRAM", run: () => checkUnknownProgram([unknown]) },
  { name: "authority.change", verdict: "pass", run: () => checkAuthorityChange([payment]) },
  { name: "authority.change", verdict: "review", code: "AUTHORITY_CHANGE", run: () => checkAuthorityChange([config]) },
  { name: "authority.change", verdict: "stop", code: "VAULT_TAKEOVER", run: () => checkAuthorityChange([{ kind: "system.takeover", op: "assign", account: vault, to: agent }]) },
  { name: "treasury.share", verdict: "pass", run: () => checkTreasuryShare(share("25")) },
  { name: "treasury.share", verdict: "review", code: "TREASURY_SHARE_HIGH", run: () => checkTreasuryShare(share("30")) },
  { name: "payment.duplicate", verdict: "pass", run: () => checkDuplicatePayment(proposal(), history([])) },
  { name: "payment.duplicate", verdict: "review", code: "DUPLICATE_PAYMENT", run: () => checkDuplicatePayment(proposal(), history()) },
  { name: "data.stale", verdict: "pass", run: () => checkStaleData([source], now, 120_000) },
  { name: "data.stale", verdict: "review", code: "DATA_STALE", run: () => checkStaleData([{ ...source, stale: true }], now, 120_000) },
  { name: "simulation.verdict", verdict: "pass", run: () => checkSimulation(confirmed, "innerAsVault") },
  { name: "simulation.verdict", verdict: "review", code: "SIMULATION_FAILED", run: () => checkSimulation({ ...confirmed, verdict: "unconfirmed" }, "innerAsVault") },
  { name: "simulation.verdict", verdict: "stop", code: "SIMULATION_CONTRADICTED", run: () => checkSimulation({ ...confirmed, verdict: "contradicted" }, "innerAsVault") },
  { name: "agent.configProposal", verdict: "pass", run: () => checkAgentConfigProposal(proposal({ actions: [config] }), snapshot) },
  { name: "agent.configProposal", verdict: "review", code: "AGENT_CONFIG_PROPOSAL", run: () => checkAgentConfigProposal(proposal({ creator: recipient, actions: [config] }), snapshot) },
  { name: "agent.configProposal", verdict: "stop", code: "AGENT_CONFIG_PROPOSAL", run: () => checkAgentConfigProposal(proposal({ creator: agent, actions: [config] }), snapshot) },
  { name: "endpoint.mismatch", verdict: "pass", run: () => checkEndpointMismatch(proposal().read) },
  { name: "endpoint.mismatch", verdict: "stop", code: "ENDPOINT_MISMATCH", run: () => checkEndpointMismatch({ ...proposal().read, match: false }) },
];
for (const fixture of verdictFixtures) {
  test(`acceptance fixture: ${fixture.name} / ${fixture.verdict}`, () => {
    const result = check(fixture.run(), fixture.verdict, fixture.code);
    assert.equal(result.check, fixture.name);
  });
}
