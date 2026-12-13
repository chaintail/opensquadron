import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { USDC_MINT } from "@opensquadron/agent";
import { PerpPositionSchema, ProposalViewSchema, RiskReportSchema, SquadronSnapshotSchema, TOKEN_PROGRAM_ID } from "@opensquadron/contracts";
import type { Finding, PerpPosition, ProposalView, Reading, RpcClient, ValuedBalance } from "@opensquadron/contracts";
import {
  DraftCardSchema, PoliciesResultSchema, PolicySchema, ProposalCardSchema, RiskCardSchema, TreasuryCardSchema,
  draftPath, parseDraftFragment,
} from "@opensquadron/contracts/agentic";
import type { AgentRunRecord, DraftCard, DraftRequest, Policy } from "@opensquadron/contracts/agentic";
import snapshotFixture from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import proposalFixtures from "@opensquadron/contracts/fixtures/core/proposals.json" with { type: "json" };
import positionFixtures from "@opensquadron/contracts/fixtures/core/positions.json" with { type: "json" };
import policyFixture from "@opensquadron/contracts/fixtures/agentic/policy.json" with { type: "json" };
import { HostToolRefusal } from "@opensquadron/mcp";
import type { HostToolReason, ToolContext } from "@opensquadron/mcp";
import { policyBody, preparePolicy } from "@opensquadron/policy";
import { associatedTokenAddress, SolanaRpc } from "@opensquadron/solana";
import { buildSwapPlanFromQuote, parseSwapGate } from "@opensquadron/swap";
import { vaultPda } from "@opensquadron/txcheck";
import { UnsupportedProposal } from "../routes/intel/index.ts";
import { withReadHttp } from "../routes/read/http-proof.ts";
import { createIntelRouter } from "../routes/intel/router.ts";
import { createReadRouter } from "../routes/read/router.ts";
import { encodeBase58 } from "./base58.ts";
import { createHostedTools } from "./mcpServices.ts";
import type { HostedTools } from "./mcpServices.ts";

const now = 1_800_000_000_000;
const appOrigin = "https://app.example";
const reading = (value: string): Reading<string> => ({ value, source: "pyth", observedAt: now, sourceAt: now - 350, stale: false });
const health = (verdict: Finding["verdict"]): Finding => ({ check: "health", verdict, title: "Check", inputs: {}, sources: [] });
function refusal(reason: HostToolReason) {
  return (error: unknown) => {
    assert.equal(HostToolRefusal.safeText(error), HostToolRefusal.safeText(new HostToolRefusal(reason)));
    return true;
  };
}
function fixture() {
  const state = SquadronSnapshotSchema.parse(snapshotFixture);
  const { multisig } = state;
  const vault = vaultPda(multisig, 0);
  state.vaults = [{ index: 0, address: vault }];
  const key = state.members[0]!.key;
  const agentKey = state.members.find(m => m.kind === "agent")!.key;
  for (const member of state.members) member.kind = "human";
  const context: ToolContext = {
    principal: { mode: "oauth", key, scopes: ["read"] }, signal: new AbortController().signal,
    binding: { multisig, confirmationScope: "test", recordCall() {}, assertCurrent() {} },
  };
  const actions = [{ kind: "transfer", from: vault, to: key, asset: { mint: "SOL", decimals: 9 }, amount: "0.1" }] as const;
  const proposal: ProposalView = {
    ...ProposalViewSchema.parse(proposalFixtures[1]), index: "5", status: "active", statusAt: now - 3200, creator: key,
    memo: "agent:run-23", actions: [...actions], flags: [], simulation: undefined,
  };
  const balances: ValuedBalance[] = [
    { holder: "vault", owner: vault, vaultIndex: 0, amount: "10000000000", price: reading("100"), asset: { mint: "SOL", decimals: 9 } },
    { holder: "vault", owner: vault, vaultIndex: 0, amount: "500000000", price: reading("1"), asset: { mint: USDC_MINT, decimals: 6, symbol: "SPOOF" } },
  ];
  const positions: PerpPosition[] = [];
  const calls: string[] = [];
  const source: HostedTools["source"] = {
    async snapshot(ms) { calls.push("snapshot"); assert.equal(ms, multisig); return state; },
    async positions() { calls.push("positions"); return positions; },
    async balances() { calls.push("balances"); return balances; },
    async proposals() { calls.push("proposals"); return [proposal]; },
    async health() { calls.push("health"); return [health("review")]; },
  };
  const rpc: RpcClient = new SolanaRpc(["https://rpc-a.invalid", "https://rpc-b.invalid"], {
    retries: 0, fetch: async () => { calls.push("unexpected"); throw new Error("No network access in a tool test"); },
  });
  const chain = (value: string) => ({ value, source: "chain" as const, observedAt: now, slot: state.slot, stale: false });
  rpc.getSolBalance = async owner => { calls.push("SOL"); assert.equal(owner, vault); return chain("10000000000"); };
  rpc.getTokenBalances = async owner => {
    calls.push("tokens");
    return [{ owner, account: associatedTokenAddress(owner, USDC_MINT), tokenProgram: TOKEN_PROGRAM_ID,
      mint: USDC_MINT, amount: chain("500000000") }];
  };
  rpc.readVerified = async addresses => {
    calls.push("verified");
    assert.deepEqual(addresses, [USDC_MINT]);
    const data = Buffer.alloc(82);
    data[44] = 6; data[45] = 1;
    return {
      accounts: [{ address: USDC_MINT, executable: false, owner: TOKEN_PROGRAM_ID, slot: state.slot, lamports: "1000", dataB64: data.toString("base64") }],
      read: { match: true, accounts: [], endpoints: ["https://rpc-a.invalid", "https://rpc-b.invalid"] },
    };
  };
  const reader: HostedTools = {
    rpc, appOrigin, now: () => now, source,
    activePolicy: () => null, readRun: () => null, readAgent: async () => null,
    discover: async wallet => { calls.push("discover"); assert.equal(wallet, key); return [multisig]; },
    intel: { snapshot: source.snapshot, proposal: async () => proposal, balances: async () => balances,
      history: async () => ({ proposals: [proposal], unreadable: 0 }) },
    market: { prices: async () => ({ SOL: reading("100"), [USDC_MINT]: reading("1") }), pools: async () => [] },
    quoteSwap: async () => { throw new Error("unavailable-private-provider"); },
    quote: async request => {
      calls.push("quote");
      return {
        venue: "jupiter", request, sizeBase: "2.5", expectedPrice: "100", limitPrice: "100", feeUsd: "0.37",
        carryAprPct: "-1.4", liquidationPrice: "198", observedAt: now, warnings: [],
      };
    },
  };
  const leg = { ...PerpPositionSchema.parse(positionFixtures[0]), owner: vault, notionalUsd: "200",
    collateralUsd: "100", unrealizedPnlUsd: "5", accruedFeesUsd: "2", equityUsd: "103", closeFeeUsd: "0.27" };
  const tools = createHostedTools(reader);
  return { tools, reader, state, context, balances, positions, leg, proposal, multisig, agentKey, vault, calls, key };
}

async function signedPolicy(f: ReturnType<typeof fixture>) {
  const body = policyBody(PolicySchema.parse(policyFixture));
  const { hash, message } = await preparePolicy(f.multisig, body);
  function signer() {
    const pair = generateKeyPairSync("ed25519");
    const signedBy = encodeBase58(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
    f.state.members.push({ key: signedBy, vote: true, initiate: true, execute: true, kind: "human" });
    return { signedBy, sig: encodeBase58(sign(null, Buffer.from(message), pair.privateKey)) };
  }
  const policy: Policy = { ...body, hash, ...signer() };
  const coSignatures = [signer()];
  f.reader.activePolicy = () => ({ policy, coSignatures });
  return { policy, coSignatures };
}

function draftReview(card: DraftCard, request: DraftRequest) {
  DraftCardSchema.parse(card);
  assert.deepEqual(card.request, request);
  assert.equal(card.expiresAt, now + 300_000);
  assert.equal(card.submitWith, "wallet");
  assert.equal(card.link, appOrigin + draftPath(request.args.multisig, request) + "&expiresAt=" + card.expiresAt);
  assert.deepEqual(parseDraftFragment(new URL(card.link).hash), request);
  assert.notEqual(card.verdict, "pass");
  assert.equal(card.simulation, undefined);
  assert.doesNotMatch(JSON.stringify(card), /confirmCode|signature|private-provider|dataB64|txB64/i);
}

test("hosted discovery reads only the consented squadron and computes pending status and health", async () => {
  const { tools, reader, context, multisig, calls, state, proposal } = fixture();
  reader.source.proposals = async () => [
    proposal, { ...proposal, index: "2", stale: true }, { ...proposal, index: "3", status: "approved" },
    { ...proposal, index: "4", stale: true, kind: "config", status: "approved" },
  ];
  assert.deepEqual((await tools.list_squadrons({}, context)).structuredContent.squadrons,
    [{ multisig, threshold: 2, memberCount: state.members.length, pendingCount: 2, health: "warn" }]);
  assert.deepEqual(calls, ["snapshot", "health"]);
  reader.source.health = async () => [health("pass"), health("stop")];
  const local = { ...context, binding: undefined };
  assert.equal((await tools.list_squadrons({}, local)).structuredContent.squadrons[0]!.health, "danger");
  assert.equal(calls.filter(c => c === "discover").length, 1);
  reader.source.health = async () => [];
  await assert.rejects(tools.list_squadrons({}, context), refusal("incomplete"));
});

test("cross-squadron inputs, removed members and unrelated response data cannot leak a row", async () => {
  const f = fixture();
  await assert.rejects(f.tools.get_treasury({ multisig: f.key }, f.context), refusal("incomplete"));
  assert.deepEqual(f.calls, []);
  f.proposal.multisig = f.key;
  await assert.rejects(f.tools.list_proposals({ multisig: f.multisig }, f.context), refusal("incomplete"));
  await assert.rejects(f.tools.analyze_proposal({ multisig: f.multisig, index: "5" }, f.context), refusal("incomplete"));
  f.state.members = f.state.members.filter(m => m.key !== f.key);
  await assert.rejects(f.tools.list_squadrons({}, f.context), refusal("incomplete"));
});

test("treasury and policy share a snapshot and use the current two-voter approval", async () => {
  const f = fixture();
  const { policy } = await signedPolicy(f);
  const input = { multisig: f.multisig };
  const card = TreasuryCardSchema.parse((await f.tools.get_treasury(input, f.context)).structuredContent);
  assert.deepEqual(f.calls, ["snapshot", "balances", "positions", "proposals"]);
  assert.equal(card.navUsd, "1500");
  assert.equal(card.pendingCount, 1);
  assert.equal(card.liquidReservesUsd, "500");
  assert.equal(card.monthlySpendUsd, "1200");
  assert.equal(card.runwayMonths, "0.41666667");
  assert.deepEqual(card.allocation.map(a => a.asset), ["SOL", "USDC"]);
  assert.ok(card.breaches.some(row => row.rule === "runway"));
  assert.ok(card.breaches.some(row => row.rule === "singleAsset:SOL"));
  const actual = PoliciesResultSchema.parse((await f.tools.get_policies(input, f.context)).structuredContent);
  assert.deepEqual(actual.policy, policy);
  const compliance = RiskCardSchema.parse((await f.tools.check_compliance(input, f.context)).structuredContent);
  assert.deepEqual(compliance.evaluations, actual.evaluations);
  assert.ok(compliance.evaluations.some(e => e.onChain && e.rule === "threshold"));
  assert.equal(compliance.link, appOrigin + "/s/" + f.multisig + "/risk");
});

test("without an activated policy, only on-chain settings are evaluated and an unsafe threshold is a breach", async () => {
  const f = fixture();
  f.state.threshold = 1;
  const response = (await f.tools.get_policies({ multisig: f.multisig }, f.context)).structuredContent;
  assert.equal(response.policy, undefined);
  assert.deepEqual(f.calls, ["snapshot"]);
  assert.ok(response.evaluations.every(e => e.onChain));
  assert.ok(response.evaluations.some(e => e.rule === "threshold" && e.state === "breach"));
});

test("a changed policy during a valuation cannot leak the old result and exposure remains independently readable", async () => {
  const f = fixture();
  await signedPolicy(f);
  f.reader.source.balances = async () => { f.reader.activePolicy = () => null; return f.balances; };
  await assert.rejects(f.tools.get_treasury({ multisig: f.multisig }, f.context), refusal("stale"));
  f.reader.activePolicy = () => { throw new Error("private policy service unavailable"); };
  const result = await f.tools.get_exposure({ multisig: f.multisig }, f.context);
  assert.equal(result.structuredContent.navUsd, "1500");
});

test("a forged policy, missing co-signature or changed voter set cannot establish compliance", async () => {
  const f = fixture();
  const { policy, coSignatures } = await signedPolicy(f);
  const load = () => f.tools.check_compliance({ multisig: f.multisig }, f.context);
  const second = coSignatures.pop()!;
  await assert.rejects(load(), refusal("stale"));
  coSignatures.push(second);
  f.state.members.find(m => m.key === second.signedBy)!.vote = false;
  await assert.rejects(load(), refusal("stale"));
  f.state.members.find(m => m.key === second.signedBy)!.vote = true;
  policy.maxSingleAssetPct++;
  await assert.rejects(load(), refusal("stale"));
});

test("old source time, future clocks, stale or absent prices, and another vault's position all fail closed", async () => {
  const f = fixture();
  const load = () => f.tools.get_exposure({ multisig: f.multisig }, f.context);
  for (const change of [{ stale: true }, { sourceAt: now - 60_001 }, { observedAt: now + 5_001 }]) {
    f.balances[0]!.price = { ...reading("100"), ...change };
    await assert.rejects(load(), refusal("stale"));
  }
  f.balances[0]!.price = undefined;
  await assert.rejects(load(), refusal("incomplete"));
  f.balances[0]!.price = reading("100");
  f.positions.push({ ...f.leg, owner: f.key });
  await assert.rejects(load(), refusal("incomplete"));
  await assert.rejects(f.tools.get_positions({ multisig: f.multisig }, f.context), refusal("incomplete"));
});

test("venue equity deducts accrued fees once and retains the original position in the response", async () => {
  const f = fixture();
  f.positions.push(f.leg);
  const input = { multisig: f.multisig };
  const exposure = (await f.tools.get_exposure(input, f.context)).structuredContent;
  assert.equal(exposure.navUsd, "1603");
  assert.equal(exposure.exposure.find(e => e.asset === "SOL")?.netUsd, "800");
  assert.equal((await f.tools.get_positions(input, f.context)).structuredContent.positions[0]?.unrealizedPnlUsd, "5");
  f.leg.equityUsd = "104";
  await assert.rejects(f.tools.get_exposure(input, f.context), refusal("incomplete"));
});

test("venue NAV accepts either exact fees or reported equity and refuses unknown equity", async () => {
  const f = fixture();
  const input = { multisig: f.multisig };
  const read = async () => TreasuryCardSchema.parse((await f.tools.get_treasury(input, f.context)).structuredContent);
  const leg = { ...f.leg, accruedFeesUsd: undefined, equityUsd: undefined, closeFeeUsd: "11" };
  f.positions.push({ ...leg, accruedFeesUsd: "2.00000001" });
  assert.equal((await read()).navUsd, "1602.99999999");
  f.positions[0] = { ...leg, equityUsd: "102.99999999" };
  assert.equal((await read()).navUsd, "1602.99999999");
  f.positions[0] = leg;
  await assert.rejects(read(), refusal("incomplete"));
  await assert.rejects(f.tools.get_exposure(input, f.context), refusal("incomplete"));
  await assert.rejects(f.tools.check_compliance(input, f.context), refusal("incomplete"));
  assert.equal((await f.tools.get_positions(input, f.context)).structuredContent.positions.length, 1);
});

test("hosted exposure and the HTTP risk route agree on signed equity and unresolved settlement", async () => {
  const f = fixture();
  const exposure = () => f.tools.get_exposure({ multisig: f.multisig }, f.context);
  await withReadHttp(createReadRouter(f.reader.source, f.reader.now), async get => {
    const risk = () => get(`/v1/squadrons/${f.multisig}/risk`);
    f.positions.push({ ...f.leg, accruedFeesUsd: "108", equityUsd: "-3" });
    const report = RiskReportSchema.parse((await risk()).body);
    const hosted = (await exposure()).structuredContent;
    assert.equal(report.heldAtVenuesUsd, "-3");
    assert.equal(hosted.navUsd, "1497");
    assert.equal(hosted.navUsd, report.navUsd);
    assert.deepEqual(hosted.exposure, report.exposure);
    f.positions[0]!.pending = PerpPositionSchema.parse(positionFixtures[1]).pending;
    assert.equal((await risk()).status, 503);
    await assert.rejects(exposure(), refusal("incomplete"));
  });
});

test("treasury, exposure and analysis preserve current signed Phoenix margin, separate from spending and positions", async () => {
  const f = fixture();
  const input = { multisig: f.multisig };
  const idle = { venue: "phoenix" as const, owner: f.vault, account: f.state.createKey,
    slot: f.state.slot, observedAt: now - 30_000, valueUsd: "50", amount: "50000000" };
  let rows = [idle];
  f.reader.source.positionsWithEvidence = async () => ({ positions: [], observedAt: now, idleEquity: rows });
  const treasury = async () => TreasuryCardSchema.parse((await f.tools.get_treasury(input, f.context)).structuredContent);
  const analyze = async () => ProposalCardSchema.parse((await f.tools.analyze_proposal({ ...input, index: "5" }, f.context)).structuredContent);
  const card = await treasury();
  assert.equal(card.navUsd, "1550");
  assert.equal(card.liquidReservesUsd, "500");
  assert.deepEqual(card.allocation.map(row => [row.asset, row.valueUsd]),
    [["SOL", "1000"], ["USDC", "500"], ["Phoenix margin · vault 0", "50"]]);
  assert.equal((await f.tools.get_exposure(input, f.context)).structuredContent.navUsd, card.navUsd);
  assert.deepEqual((await f.tools.get_positions(input, f.context)).structuredContent.positions, []);
  const share = (await analyze()).findings.find(row => row.check === "treasury.share");
  assert.equal(share?.inputs.sharePct, "0.6452");
  assert.equal(share?.sources[0]?.observedAt, idle.observedAt);
  rows = [{ ...idle, amount: "0", valueUsd: "-10" }];
  assert.equal((await treasury()).navUsd, "1490");
  assert.equal((await treasury()).allocation.find(row => row.asset === "Phoenix debt · vault 0")?.valueUsd, "-10");
  rows = [{ ...idle, observedAt: now - 60_001 }];
  await assert.rejects(treasury(), refusal("stale"));
  assert.ok((await analyze()).findings.some(row => row.check === "balances.unavailable"));
  rows = [idle, idle];
  await assert.rejects(treasury(), refusal("incomplete"));
  assert.ok((await analyze()).findings.some(row => row.check === "balances.unavailable"));
});

test("offsetting vault margins remain visible at zero net equity", async () => {
  const f = fixture();
  f.balances.splice(0);
  const owner = vaultPda(f.multisig, 255);
  f.state.vaults.push({ index: 255, address: owner });
  const row = { venue: "phoenix" as const, owner: f.vault, account: f.state.createKey,
    slot: f.state.slot, observedAt: now, valueUsd: "50", amount: "50000000" };
  f.reader.source.positionsWithEvidence = async () => ({
    positions: [], observedAt: now, idleEquity: [row, { ...row, owner, account: f.agentKey, amount: "0", valueUsd: "-50" }],
  });
  const card = TreasuryCardSchema.parse((await f.tools.get_treasury({ multisig: f.multisig }, f.context)).structuredContent);
  assert.equal(card.navUsd, "0");
  assert.deepEqual(card.allocation.map(item => [item.asset, item.valueUsd, item.sharePct]), [
    ["Phoenix margin · vault 0", "50", "0"], ["Phoenix debt · vault 255", "-50", "0"],
  ]);
});

test("Phoenix markets share collateral once, include signed funding and reject conflicting accounts", async () => {
  const f = fixture();
  const input = { multisig: f.multisig };
  const primary: PerpPosition = { ...f.leg, venue: "phoenix", accruedFeesUsd: "-2", equityUsd: "108" };
  const other = { ...primary, symbol: "BTC", unrealizedPnlUsd: "2", accruedFeesUsd: "1" };
  f.positions.push(primary, other);
  const card = TreasuryCardSchema.parse((await f.tools.get_treasury(input, f.context)).structuredContent);
  assert.equal(card.navUsd, "1608");
  assert.equal(card.allocation.find(a => a.asset === "Held at venues")?.valueUsd, "108");
  const exposure = (await f.tools.get_exposure(input, f.context)).structuredContent;
  assert.equal(exposure.navUsd, card.navUsd);
  assert.equal(exposure.exposure.find(row => row.asset === "SOL")?.perpUsd, "-200");
  assert.equal(exposure.exposure.find(row => row.asset === "BTC")?.perpUsd, "-200");
  assert.equal((await f.tools.get_positions(input, f.context)).structuredContent.positions.length, 2);
  for (const bad of [primary, { ...other, collateralUsd: "101" }, { ...other, equityUsd: "109" }, f.leg]) {
    f.positions[1] = bad;
    await assert.rejects(f.tools.get_treasury(input, f.context), refusal("incomplete"));
  }
});

test("Percolator markets can share one reported margin account without duplicating equity", async () => {
  const f = fixture();
  const input = { multisig: f.multisig };
  const primary: PerpPosition = { ...f.leg, venue: "percolator", accruedFeesUsd: undefined, equityUsd: "108" };
  const other = { ...primary, symbol: "BTC", unrealizedPnlUsd: "3" };
  f.positions.push(primary, other);
  const load = () => f.tools.get_treasury(input, f.context);
  const card = (await load()).structuredContent;
  assert.equal(card.navUsd, "1608");
  assert.equal(card.allocation.find(a => a.asset === "Held at venues")?.valueUsd, "108");
  assert.equal((await f.tools.get_positions(input, f.context)).structuredContent.positions.length, 2);
  for (const bad of [primary, { ...other, collateralUsd: "99" }, { ...other, equityUsd: "109" }, f.leg]) {
    f.positions[1] = bad;
    await assert.rejects(load(), refusal("incomplete"));
  }
  f.positions.splice(0, 2, { ...primary, equityUsd: undefined }, { ...other, equityUsd: undefined });
  await assert.rejects(load(), refusal("incomplete"));
});

test("every valuation uses completion time even when a price arrives during the request", async () => {
  const f = fixture();
  const input = { multisig: f.multisig };
  await signedPolicy(f);
  let clock = now;
  f.reader.now = () => clock;
  f.reader.source.balancesWithEvidence = async () => {
    const observedAt = ++clock;
    for (const balance of f.balances) balance.price!.observedAt = observedAt;
    return { balances: f.balances, observedAt };
  };
  const services = [f.tools.get_treasury, f.tools.get_exposure, f.tools.get_policies, f.tools.check_compliance];
  for (const method of services) {
    const value = (await method(input, f.context)).structuredContent;
    assert.equal(value.observedAt, clock);
  }
  assert.equal(clock, now + services.length);
  assert.equal(f.calls.includes("balances"), false);
});

test("account, mark and balance evidence must remain current through the last read", async () => {
  const f = fixture();
  const input = { multisig: f.multisig };
  const treasury = () => f.tools.get_treasury(input, f.context);
  const positions = () => f.tools.get_positions(input, f.context);
  let clock = now;
  f.reader.now = () => clock;
  let venue = { positions: [f.leg], observedAt: now, sourceAt: now - 60_000 };
  f.reader.source.positionsWithEvidence = async () => venue;
  f.reader.source.balancesWithEvidence = async () => ({ balances: [], observedAt: now });
  assert.equal((await treasury()).structuredContent.navUsd, "103");
  assert.equal(f.calls.includes("positions"), false);
  f.reader.source.proposals = async () => { clock = now + 1; return []; };
  await assert.rejects(treasury(), refusal("stale"));
  await assert.rejects(positions(), refusal("stale"));
  venue = { ...venue, sourceAt: now, observedAt: now + 2 };
  await assert.rejects(positions(), refusal("stale"));
  venue = { ...venue, observedAt: now };
  f.reader.source.balancesWithEvidence = async () => ({ balances: [], observedAt: now - 60_000 });
  await assert.rejects(treasury(), refusal("stale"));
  f.reader.source.balancesWithEvidence = async () => ({ balances: [], observedAt: now });
  f.reader.source.proposals = async () => { clock += 60_001; return []; };
  await assert.rejects(treasury(), refusal("stale"));
});

test("a fresh hedge quote cannot revive an expired treasury price", async () => {
  const f = fixture();
  let clock = now;
  f.reader.now = () => clock;
  f.balances[0]!.price!.sourceAt = now - 60_000;
  const quote = f.reader.quote;
  f.reader.quote = async request => ({ ...await quote(request), observedAt: ++clock });
  const simulation = f.tools.simulate_hedge({ multisig: f.multisig, symbol: "SOL", targetHedgePct: "25" }, f.context);
  await assert.rejects(simulation, refusal("stale"));
  assert(f.calls.includes("quote"));
});
test("proposal provenance requires a verified creator and a matching host run, never a copied memo", async () => {
  const f = fixture();
  const input = { multisig: f.multisig, index: f.proposal.index };
  const analyze = async () => ProposalCardSchema.parse((await f.tools.analyze_proposal(input, f.context)).structuredContent);
  const list = async () => (await f.tools.list_proposals({ multisig: f.multisig }, f.context)).structuredContent.proposals[0]!;
  assert.equal((await list()).byAgent, false);
  assert.equal((await analyze()).byAgent, false);
  f.reader.readAgent = async multisig => ({
    multisig, key: f.agentKey, label: "Agent", state: "active", mode: "rule", provider: "none",
    duties: ["watch"], proposalsCreated: 1, createdAt: now - 5000, rentLamports: "1000000",
  });
  assert.equal((await analyze()).runId, undefined);
  assert.equal((await list()).byAgent, false);
  f.proposal.creator = f.agentKey;
  assert.equal((await list()).byAgent, true);
  const run: AgentRunRecord = {
    multisig: f.multisig, runId: "run-23", trigger: "schedule", status: "proposed", at: now - 1000,
    policyHash: "0".repeat(64), inputsHash: "1".repeat(64), inputs: [], evaluations: [], options: [],
    proposal: { index: "4", sig: "1".repeat(64) },
  };
  f.reader.readRun = () => run;
  assert.equal((await analyze()).runId, undefined);
  run.proposal!.index = f.proposal.index;
  const card = await analyze();
  assert.equal(card.byAgent, true);
  assert.equal(card.runId, "run-23");
  assert.equal(card.link, appOrigin + "/s/" + f.multisig + "/proposals/5");
  assert.ok(card.findings.some(row => row.check === "proposal.attribution" && row.verdict === "review"));
  f.reader.readProposalRun = () => run;
  delete f.proposal.memo;
  const local = await analyze();
  assert.equal(local.runId, "run-23");
  assert.ok(local.findings.some(row => row.check === "proposal.attribution" && /service reports/.test(row.title)));
  for (const memo of ["unrelated", "agent:run-24", "agent:run-23 "]) {
    f.proposal.memo = memo;
    assert.equal((await analyze()).runId, undefined);
  }
  delete f.proposal.memo;
  f.reader.readProposalRun = () => ({ ...run, status: "advised" });
  assert.equal((await analyze()).runId, undefined);
  f.reader.readProposalRun = () => ({ ...run, multisig: f.vault });
  assert.equal((await analyze()).runId, undefined);
  f.reader.readProposalRun = () => run;
  f.proposal.creator = f.vault;
  assert.equal((await analyze()).runId, undefined);
});

test("historical settings keep the creator and votes without inferring a former agent role or run from current membership", async () => {
  const { tools, reader, proposal, agentKey, key, context, multisig } = fixture();
  reader.readAgent = async () => ({
    multisig, key: agentKey, label: "Agent", state: "active", mode: "rule", provider: "none",
    duties: ["watch"], proposalsCreated: 1, createdAt: now - 5000, rentLamports: "1000000",
  });
  let lookups = 0;
  reader.readRun = () => {
    lookups++;
    return {
      multisig, runId: "run-23", trigger: "schedule", status: "proposed", at: now - 1000,
      policyHash: "0".repeat(64), inputsHash: "1".repeat(64), inputs: [], evaluations: [], options: [],
      proposal: { index: proposal.index, sig: "1".repeat(64) },
    };
  };
  proposal.kind = "config";
  proposal.creator = agentKey;
  proposal.approved = [key];
  proposal.actions = [{ kind: "config", op: "changeThreshold", before: "", after: "1 approval" }];
  proposal.executableAt = now + 60_000;
  const list = async () => (await tools.list_proposals({ multisig }, context)).structuredContent.proposals[0]!;
  const analyze = async () => ProposalCardSchema.parse((await tools.analyze_proposal({ multisig, index: proposal.index }, context)).structuredContent);
  for (const status of ["approved", "active", "executed", "rejected", "cancelled"] as const) {
    proposal.status = status;
    proposal.stale = status !== "cancelled";
    const obsolete = status === "approved" || status === "active";
    const item = await list();
    assert.equal(item.byAgent, false);
    assert.equal(item.creator, agentKey);
    assert.equal(item.approvals, 1);
    assert.equal(item.title.startsWith("No longer executable · "), obsolete);
    assert.doesNotMatch(item.title, /Stale/);
    const card = await analyze();
    assert.equal(card.creator, agentKey);
    assert.equal(card.approvals.approved, 1);
    assert.equal(card.byAgent, false);
    assert.equal(card.runId, undefined);
    assert.equal(card.executableAt, undefined);
    assert.deepEqual(card.actions, proposal.actions);
    assert.ok(card.findings.some(f => f.check === "agent.configProposal" && f.verdict === "review" && f.inputs.creatorKind === "unknown"));
    assert.equal(card.findings.some(f => f.check === "proposal.stale" && f.inputs.obsoleteConfig === "true"), obsolete);
  }
  assert.equal(lookups, 0);
  proposal.status = "approved";
  proposal.stale = false;
  proposal.actions = [{ kind: "config", op: "changeThreshold", before: "2 approvals of 3 voters", after: "1 approval of 3 voters" }];
  const current = await analyze();
  assert.equal(current.byAgent, true);
  assert.equal(current.runId, "run-23");
  assert.equal(current.executableAt, proposal.executableAt);
  assert.equal((await list()).byAgent, true);
  assert.ok(current.findings.some(f => f.check === "agent.configProposal" && f.verdict === "stop"));
  assert.equal(lookups, 1);
});

test("hosted and HTTP proposal reviews compare the payment against the same net treasury as the overview", async () => {
  const f = fixture();
  const { multisig } = f;
  f.balances[0]!.amount = "45000000000"; // $4,500 of SOL and $500 of USDC
  const transfer = f.proposal.actions[0]!;
  assert.equal(transfer.kind, "transfer");
  f.reader.source.positionsWithEvidence = async () => ({
    positions: f.positions, observedAt: now, sourceAt: now - 35_000,
  });
  const route = createIntelRouter({
    source: { ...f.reader.intel, ...f.reader.source }, market: f.reader.market, now: () => now,
  });
  const compareShare = async (amount: string, nav: string, pct: string, verdict: string) => {
    f.proposal.actions = [{ ...transfer, amount }];
    const card = (await f.tools.analyze_proposal({ multisig, index: "5" }, f.context)).structuredContent;
    const viaHttp = await withReadHttp(route, request => request(`/v1/squadrons/${multisig}/proposals/5/intel`));
    assert.equal(viaHttp.status, 200);
    const overview = (await f.tools.get_treasury({ multisig }, f.context)).structuredContent;
    assert.equal(overview.navUsd, nav);
    for (const findings of [card.findings, viaHttp.body as Finding[]]) {
      const check = findings.find(row => row.check === "treasury.share")!;
      assert.equal(check.inputs.sharePct, pct);
      assert.equal(check.verdict, verdict);
      assert.equal(check.sources[0]?.observedAt, now - 35_000);
      assert.ok(!findings.some(row => row.check === "balances.unavailable"));
    }
  };
  await compareShare("12.5", "5000", "25", "pass");
  f.positions.push({ ...f.leg, collateralUsd: "250", unrealizedPnlUsd: "-450", accruedFeesUsd: "50", equityUsd: "-250" });
  await compareShare("12.5", "4750", "26.3158", "review");
  f.positions.length = 0;
  await compareShare("15", "5000", "30", "review");
  f.positions.push({ ...f.leg, collateralUsd: "1300", unrealizedPnlUsd: "0", accruedFeesUsd: "50", equityUsd: "1250" });
  await compareShare("15", "6250", "24", "pass");
});

test("hosted reviews disclose incomplete venue or price evidence without silently dropping it from NAV", async () => {
  const f = fixture();
  const expectGap = async () => {
    const card = (await f.tools.analyze_proposal({ multisig: f.multisig, index: "5" }, f.context)).structuredContent;
    const check = card.findings.find(row => row.check === "treasury.share")!;
    assert.equal(check.verdict, "review");
    assert.equal(check.inputs.sharePct, undefined);
    assert.ok(card.findings.some(row => row.check === "balances.unavailable" && row.verdict === "review"));
    assert.doesNotMatch(JSON.stringify(card), /private-provider/);
  };
  f.positions.push({ ...f.leg, accruedFeesUsd: undefined, equityUsd: undefined });
  await expectGap();
  f.positions.length = 0;
  f.balances[1]!.price = undefined;
  await expectGap();
  f.balances[1]!.price = reading("1");
  f.reader.source.positionsWithEvidence = async () => { throw new Error("private-provider"); };
  await expectGap();
  let finished = now;
  f.reader.now = () => finished;
  f.reader.source.positionsWithEvidence = async () => ({ positions: [f.leg], observedAt: now, sourceAt: now - 59_000 });
  f.reader.intel.history = async () => {
    finished += 1_001;
    return { proposals: [f.proposal], unreadable: 0 };
  };
  await expectGap();
});

test("analysis treats stale history and balances as incomplete and redacts provider URLs", async () => {
  const f = fixture();
  const analyze = async () => (await f.tools.analyze_proposal({ multisig: f.multisig, index: "5" }, f.context)).structuredContent;
  f.proposal.read.endpoints = ["https://a.invalid/hidden?token=provider-secret", "https://b.invalid/hidden"];
  f.proposal.stale = true;
  f.balances[0]!.price!.sourceAt = now - 600_000;
  f.reader.intel.history = async () => ({ proposals: [], unreadable: 1 });
  const result = await analyze();
  assert.notEqual(result.verdict, "pass");
  for (const check of ["proposal.stale", "history.unavailable", "balances.unavailable"]) {
    assert.ok(result.findings.some(f => f.check === check && f.verdict === "review"));
  }
  assert.doesNotMatch(JSON.stringify(result), /hidden|provider-secret/);
  f.proposal.flags = [{ code: "VAULT_TAKEOVER", severity: "danger", evidence: {}, enforcement: "advisory" }];
  assert.equal((await analyze()).verdict, "stop");
});

test("an unsupported batch links to exact proposal review without fabricated decoded actions or a pass", async () => {
  const f = fixture();
  f.proposal.kind = "batch";
  f.reader.intel.proposal = async () => { throw new UnsupportedProposal("batch"); };
  const { structuredContent: card } = await f.tools.analyze_proposal({ multisig: f.multisig, index: "5" }, f.context);
  assert.deepEqual(card.actions, []);
  assert.equal(card.verdict, "review");
  assert.ok(card.findings.some(check => check.check === "proposal.incomplete"));
  assert.match(card.link, /\/proposals\/5$/);
});

test("proposal index mismatch and an unmatched or duplicate row cannot produce a misleading list", async () => {
  const f = fixture();
  const list = () => f.tools.list_proposals({ multisig: f.multisig }, f.context);
  await assert.rejects(f.tools.analyze_proposal({ multisig: f.multisig, index: "6" }, f.context), refusal("incomplete"));
  f.reader.source.proposals = async () => [f.proposal, f.proposal];
  await assert.rejects(list(), refusal("incomplete"));
  f.proposal.read.match = false;
  f.reader.source.proposals = async () => [f.proposal];
  await assert.rejects(list(), refusal("incomplete"));
  f.proposal.read.match = true;
  f.proposal.index = "18446744073709551615";
  await assert.rejects(list(), refusal("stale"));
  f.state.transactionIndex = f.proposal.index;
  assert.equal((await list()).structuredContent.proposals[0]!.index, "18446744073709551615");
});

test("a hedge targets net exposure, keeps a signed short and prices only the difference at Jupiter", async () => {
  const f = fixture();
  await signedPolicy(f);
  f.positions.push(f.leg);
  const simulate = async (targetHedgePct: string) => RiskCardSchema.parse((await f.tools.simulate_hedge({
    multisig: f.multisig, symbol: "SOL", targetHedgePct,
  }, f.context)).structuredContent);
  const card = await simulate("45");
  assert.equal(card.link, appOrigin + "/s/" + f.multisig + "/hedge");
  assert.deepEqual(card.hedge, {
    symbol: "SOL", venue: "jupiter", op: "open", side: "short", notionalUsd: "250", feeUsd: "0.37",
    band: { min: 25, max: 50 },
    before: { spotUsd: "1000", perpUsd: "-200", netUsd: "800", hedgePct: "20", inBand: false },
    after: { spotUsd: "1000", perpUsd: "-450", netUsd: "550", hedgePct: "45", inBand: true },
  });
  const close = (await simulate("0")).hedge!;
  assert.equal(close.op, "close");
  assert.equal(close.feeUsd, "0.27");
  assert.equal(close.after.perpUsd, "0");
  assert.equal(f.calls.filter(c => c === "quote").length, 1);
  await assert.rejects(simulate("10"), refusal("unavailableQuote"));
  await assert.rejects(simulate("20"), refusal("noAdjustment"));
});

test("a hedge discloses the resulting USD6 precision and refuses missing exposure or unsupported markets", async () => {
  const f = fixture();
  const base = { multisig: f.multisig, targetHedgePct: "25", symbol: "SOL" as const };
  f.balances[0]!.amount = "10000000001";
  const card = (await f.tools.simulate_hedge(base, f.context)).structuredContent;
  assert.equal(card.hedge!.notionalUsd, "250");
  assert.equal(card.hedge!.after.netUsd, "750.0000001");
  await assert.rejects(f.tools.simulate_hedge({ ...base, venue: "phoenix" }, f.context), refusal("unsupportedVenue"));
  await assert.rejects(f.tools.simulate_hedge({ ...base, symbol: "BTC" }, f.context), refusal("noExposure"));
  await assert.rejects(f.tools.simulate_hedge({ ...base, targetHedgePct: "101" }, f.context), refusal("invalidDraft"));
});

test("hedge estimates reject old or mismatched quotes and never leak upstream error text", async () => {
  const f = fixture();
  const simulate = () => f.tools.simulate_hedge({ multisig: f.multisig, symbol: "SOL", targetHedgePct: "25" }, f.context);
  const quote = f.reader.quote;
  f.reader.quote = async r => ({ ...await quote(r), observedAt: now - 60_001 });
  await assert.rejects(simulate(), refusal("stale"));
  f.reader.quote = async r => quote({ ...r, notionalUsd: "999" });
  await assert.rejects(simulate(), refusal("unavailableQuote"));
  f.reader.quote = async () => { throw new Error("unavailable-private-provider"); };
  await assert.rejects(simulate(), error => {
    assert.ok(!String(error).includes("private-provider"));
    return refusal("unavailableQuote")(error);
  });
});

test("native and token transfers preserve raw precision and user text in a wallet-only fragment", async () => {
  const f = fixture();
  f.reader.source.balances = async () => { throw new Error("An unrelated holding is unpriced"); };
  for (const [mint, amount] of [["SOL", "0.000000001"], [USDC_MINT, "4.000001"]] as const) {
    const args = { multisig: f.multisig, mint, to: f.key, amount, memo: "Invoice + tax & rent 🪴" };
    const draft = await f.tools.draft_transfer(args, f.context);
    draftReview(draft, { tool: "draft_transfer", args });
    const action = draft.actions[0]!;
    assert.equal(action.kind, "transfer");
    assert.equal(action.from, f.vault);
    assert.equal(action.to, f.key);
    assert.equal(action.amount, amount);
    assert.deepEqual(draft.actions[1], { kind: "memo", detail: args.memo });
    assert.doesNotMatch(new URL(draft.link).pathname, /Invoice|rent/);
    assert.equal(new URL(draft.link).search, "");
  }
  assert.equal(f.calls.includes("unexpected"), false);
});

test("invalid transfer requests cannot produce a card or capability", async () => {
  const f = fixture();
  const base = { multisig: f.multisig, mint: "SOL", to: f.key, amount: "1" };
  for (const change of [
    { vaultIndex: 4 }, { to: f.vault }, { to: f.multisig }, { to: "1".repeat(44) }, { to: "1".repeat(32) },
    { amount: "0" }, { amount: "-1" }, { amount: "0.0000000001" }, { amount: "10.000000001" },
    { mint: USDC_MINT, amount: "0.0000001" }, { amount: "18446744073709551616" },
  ]) await assert.rejects(f.tools.draft_transfer({ ...base, ...change }, f.context), refusal("invalidDraft"));
  f.reader.rpc.getSolBalance = async () => ({ value: "10000000000", observedAt: now, source: "chain", stale: false, slot: f.state.slot - 1 });
  await assert.rejects(f.tools.draft_transfer(base, f.context), refusal("stale"));
});

test("wallet transfers preserve UTF-8 through 64 code units and refuse any memo Send would edit or reject", async () => {
  const f = fixture();
  const base = { multisig: f.multisig, mint: "SOL", to: f.key, amount: "1" };
  for (const memo of [
    "x".repeat(65), "x".repeat(200), "x".repeat(63) + "🪴", " invoice", "invoice ", "invoice\u00a0", "  ",
    "a\u2028b", "a\u2029b", "a\ud83db", "a\udc00b", "a\nb", "a\tb", "a\u0082b", "swap\u202eUSD", "a\u2066b",
  ]) {
    await assert.rejects(f.tools.draft_transfer({ ...base, memo }, f.context), refusal("unsupportedTransferMemo"));
  }
  assert.deepEqual(f.calls, []);
  for (const memo of ["Café + tea 🪴 & 8% VAT", "ä".repeat(62) + "🪴", "a  b", "e\u0301", "abc\u00a0def"]) {
    const args = { ...base, memo };
    const card = await f.tools.draft_transfer(args, f.context);
    draftReview(card, { tool: "draft_transfer", args });
    assert.deepEqual(card.actions[1], { kind: "memo", detail: memo });
  }
});

test("transfer drafts reject mistaken vault addresses, token accounts and balances outside the source account", async () => {
  const f = fixture();
  const args = { multisig: f.multisig, mint: USDC_MINT, to: f.key, amount: "1" };
  const transfer = () => f.tools.draft_transfer(args, f.context);
  f.state.vaults[0]!.address = f.key;
  await assert.rejects(transfer(), refusal("invalidDraft"));
  f.state.vaults[0]!.address = f.vault;
  const load = f.reader.rpc.getTokenBalances;
  f.reader.rpc.getTokenBalances = async owner => (await load(owner)).map(row => ({ ...row, account: f.key }));
  await assert.rejects(transfer(), refusal("invalidDraft"));
  f.reader.rpc.getTokenBalances = load;
  const original = f.reader.rpc.readVerified;
  f.reader.rpc.readVerified = async addresses => {
    const result = await original(addresses);
    const data = Buffer.alloc(165);
    data[44] = 6; data[45] = 1;
    result.accounts[0]!.dataB64 = data.toString("base64");
    return result;
  };
  await assert.rejects(transfer(), refusal("invalidDraft"));
});

test("a gated Jupiter route is decoded with its exact minimum and checked against fresh prices", async () => {
  const f = fixture();
  // G-S1's recorded direct request, quote and response. Build locally with the production decoder.
  function fixtureJson(path: string) { return JSON.parse(readFileSync(new URL("../../../../" + path, import.meta.url), "utf8")); }
  const policy = parseSwapGate(fixtureJson("proof/gates/s1.json"));
  const quote = fixtureJson("tools/gates/s1/receipts/quote-direct.json");
  const swapInstructions = fixtureJson("tools/gates/s1/receipts/swap-ix-direct.json");
  const multisig = "3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi";
  const vault = "72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J";
  // Align the synthetic mint and balance reads with the recorded quote's newer slot.
  f.state.slot = quote.contextSlot;
  const state = { ...f.state, multisig, vaults: [{ index: 0, address: vault }], transactionIndex: "14" };
  f.reader.source.snapshot = async () => state;
  const context = { ...f.context, binding: { ...f.context.binding!, multisig } };
  f.reader.quoteSwap = async request => buildSwapPlanFromQuote({ policy, request, quote, swapInstructions });
  const args = { multisig, sellMint: USDC_MINT, buyMint: "SOL", sellAmount: "2", maxSlippageBps: 150 };
  const draft = await f.tools.draft_swap(args, context);
  draftReview(draft, { tool: "draft_swap", args });
  const action = draft.actions[0]!;
  assert.equal(action?.kind, "swap");
  assert.equal(action.minBuyAmount, "0.031952217");
  assert.ok(draft.findings.some(f => f.check === "market.swapMinimum" && f.verdict === "pass"));
  f.reader.market.prices = async () => ({ SOL: reading("20"), [USDC_MINT]: reading("1") });
  const stopped = await f.tools.draft_swap(args, context);
  assert.equal(stopped.verdict, "stop");
  assert.ok(stopped.findings.some(f => f.check === "market.swapMinimum" && f.verdict === "stop"));
  state.slot = ++f.state.slot;
  const expired = await f.tools.draft_swap(args, context);
  assert.deepEqual(expired.actions, []);
  assert.equal(expired.verdict, "review");
});

test("a missing swap quote offers only the exact request to reprice in the app", async () => {
  const f = fixture();
  const args = { multisig: f.multisig, sellMint: "SOL", buyMint: USDC_MINT, sellAmount: "2", maxSlippageBps: 40 };
  const draft = await f.tools.draft_swap(args, f.context);
  draftReview(draft, { tool: "draft_swap", args });
  assert.deepEqual(draft.actions, []);
  assert.ok(draft.findings.some(f => f.check === "swap.quote" && /fresh quote/.test(f.title)));
  await assert.rejects(f.tools.draft_swap({ ...args, buyMint: "SOL" }, f.context), refusal("invalidDraft"));
  await assert.rejects(f.tools.draft_swap({ ...args, maxSlippageBps: 2500 }, f.context), refusal("unsupportedSwapSlippage"));
});

test("wallet swap drafts reject unreviewable terms before reads and never change a refused quote", async () => {
  const f = fixture();
  const request = { multisig: f.multisig, sellMint: "SOL", buyMint: USDC_MINT, sellAmount: "0.25" };
  const attempts: (number | undefined)[] = [];
  f.reader.quoteSwap = async input => {
    attempts.push(input.maxSlippageBps);
    throw new Error("Provider does not support this limit");
  };
  for (const maxSlippageBps of [201, 500, 10000]) {
    await assert.rejects(f.tools.draft_swap({ ...request, maxSlippageBps }, f.context), refusal("unsupportedSwapSlippage"));
  }
  for (const bad of [-1, 0.5, 45.1, "45", null, NaN, Infinity]) {
    await assert.rejects(f.tools.draft_swap({ ...request, maxSlippageBps: bad as number }, f.context), refusal("invalidDraft"));
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(attempts, []);
  for (const limit of [0, 1, 10, 40, 45, 50, 100, 150, 199, 200, undefined]) {
    const args = limit === undefined ? request : { ...request, maxSlippageBps: limit };
    const card = await f.tools.draft_swap(args, f.context);
    draftReview(card, { tool: "draft_swap", args });
    assert.deepEqual(card.actions, []);
    assert.equal(card.findings.find(finding => finding.check === "swap.quote")?.inputs.maxSlippageBps, String(limit ?? 50));
  }
  assert.deepEqual(attempts, [0, 1, 10, 40, 45, 50, 100, 150, 199, 200, 50]);
});

test("perp review decodes a real Jupiter open and never invents collateral or slippage", async () => {
  const f = fixture();
  const args = { multisig: f.multisig, symbol: "SOL", venue: "jupiter", side: "short", op: "open", notionalUsd: "250" } as const;
  const request = await f.tools.draft_perp_order(args, f.context);
  draftReview(request, { tool: "draft_perp_order", args });
  assert.deepEqual(request.actions, []);
  assert.equal(f.calls.includes("quote"), false);
  const complete = { ...args, maxSlippageBps: 40, collateralUsd: "100" };
  const card = await f.tools.draft_perp_order(complete, f.context);
  draftReview(card, { tool: "draft_perp_order", args: complete });
  const action = card.actions[0]!;
  assert.equal(action.kind, "perp.open");
  assert.equal(action.limitPrice, "100");
  assert.equal(action.sizeUsd, "250");
  assert.equal(action.collateral?.amount, "100");
  assert.equal(action.settle, "keeper");
  assert.ok(card.findings.some(f => f.check === "market.perpLimit"));
  assert.equal(f.calls.includes("unexpected"), false);
});

test("unsupported perps, oversized closes and misplaced collateral are refused", async () => {
  const f = fixture();
  const args = { multisig: f.multisig, symbol: "SOL", side: "short", op: "close", notionalUsd: "250" } as const;
  f.positions.push(f.leg);
  await assert.rejects(f.tools.draft_perp_order({ ...args, venue: "percolator" }, f.context), refusal("unsupportedVenue"));
  await assert.rejects(f.tools.draft_perp_order(args, f.context), refusal("invalidDraft"));
  await assert.rejects(f.tools.draft_perp_order({ ...args, collateralUsd: "1" }, f.context), refusal("invalidDraft"));
  const smaller = { ...args, notionalUsd: "100" };
  const card = await f.tools.draft_perp_order(smaller, f.context);
  draftReview(card, { tool: "draft_perp_order", args: smaller });
  assert.deepEqual(card.actions, []);
  await assert.rejects(f.tools.submitProposal(card.request, f.context), refusal("invalidDraft"));
});

test("hosted proposal reads show whole transfers, source changes and repeated destinations", async () => {
  const { tools, context, multisig, proposal, key, vault, agentKey } = fixture();
  const list = async () => (await tools.list_proposals({ multisig }, context)).structuredContent.proposals[0]!;
  const analyze = async () => ProposalCardSchema.parse((await tools.analyze_proposal({ multisig, index: proposal.index }, context)).structuredContent);
  const send = proposal.actions[0]!;
  assert.ok(send.kind === "transfer");
  assert.match((await list()).title, /^Send 0\.1 SOL to /);
  const first = { ...send, amount: "0.000000001" };
  const second = { ...send, amount: "2.001", to: agentKey };
  const memo = { kind: "memo" as const, detail: "One payment" };
  proposal.actions = [memo, first, second];
  assert.equal((await list()).title, "2 transfers to 2 addresses · 2.001000001 SOL total");
  assert.deepEqual((await analyze()).actions, proposal.actions);
  proposal.stale = true;
  proposal.actions = [memo, first, { ...second, to: key }];
  assert.match((await list()).title, /^Stale · 2 transfers to 1 address · 2\.001000001 SOL total · A destination appears more than once/);
  proposal.stale = false;
  const token = { ...send, amount: "100.00", asset: { mint: USDC_MINT, decimals: 6, symbol: "Pretend" } };
  const setup = { kind: "token.account.create" as const, detail: "Associated with a celebrity" };
  proposal.actions = [setup, token, { ...token, amount: "0.000001", to: agentKey }];
  const title = (await list()).title;
  assert.match(title, /^2 transfers to 2 token accounts · 100\.000001 USDC total/);
  assert.doesNotMatch(title, /Pretend|celebrity/);
  const detail = await analyze();
  assert.deepEqual(detail.actions.map(a => a.kind), ["token.account.create", "transfer", "transfer"]);
  const payment = detail.actions[1]!;
  assert.ok(payment.kind === "transfer");
  assert.equal(payment.amount, "100.00");
  assert.deepEqual(payment.asset, { mint: USDC_MINT, decimals: 6 });
  assert.equal(token.asset.symbol, "Pretend");
  for (const extra of [token, { ...second, from: key }, { ...second, to: vault }, { kind: "unknown" as const, programId: key, accounts: [], dataHex: "ff" }]) {
    proposal.actions = [memo, first, extra];
    const title = (await list()).title;
    assert.doesNotMatch(title, /total|Pretend|One payment/);
    assert.ok(title.includes(first.amount));
    if (extra.kind === "transfer") assert.ok(title.includes(extra.amount));
    else assert.match(title, /and 1 other action/);
  }
});
