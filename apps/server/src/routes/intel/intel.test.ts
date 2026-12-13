import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { accounts } from "@sqds/multisig";
import { ApiErrorSchema, FindingSchema, ProposalViewSchema, SquadronSnapshotSchema, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@opensquadron/contracts";
import type { AccountInfo, Address, DecodedAction, Finding, PerpPosition, ProposalView, Reading, Rpc, RpcClient, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { TOKEN_2022_EXTENSION, createCmcTokenClient, encodeBase58 } from "@opensquadron/intel";
import { createCoinGecko } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import { decodeSquadsAccount, loadProposalHistory, loadSquadron, proposalPda, spendingLimitPda, transactionPda } from "@opensquadron/squads";
import { historyRpc, retainedRows } from "../../agent-host/runner/tests/history-rpc.ts";
import accountVectors from "@opensquadron/vectors/out/squads/accounts.json" with { type: "json" };
import messages from "@opensquadron/vectors/out/squads/message.json" with { type: "json" };
import { withReadHttp } from "../read/http-proof.ts";
import { createIntelRouter } from "./router.ts";
import { perpReferenceKey, proposalFindings, treasuryShare } from "./compute.ts";
import type { IntelMarket, IntelTokenClients } from "./compute.ts";
import { createIntelSource, decodeProposalView, readIntelTreasury, UnsupportedProposal } from "./source.ts";
import type { IntelSource } from "./source.ts";

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`../../../../../packages/contracts/fixtures/core/${name}.json`, import.meta.url), "utf8")) as unknown;
const snapshot = SquadronSnapshotSchema.parse(await fixture("snapshot"));
const fixtures = ProposalViewSchema.array().parse(await fixture("proposals"));
const instant = Date.parse("2026-12-04T12:00:00Z");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const vault = snapshot.vaults[0]!.address;
const byIndex = (index: string) => fixtures.find((p) => p.index === index)!;
const path = (index: string, query = "") => `/v1/squadrons/${snapshot.multisig}/proposals/${index}/intel${query}`;

function price(value: string, source: "cmc" | "coingecko" = "cmc", observedAt = instant - 5_000): Reading<string> {
  return { value, source, observedAt, sourceAt: observedAt, stale: false, endpoint: `https://${source}.example/quotes` };
}
function market(over: { prices?: Record<string, ReturnType<typeof price>>; fail?: boolean } = {}): IntelMarket {
  return {
    async prices(mints) {
      if (over.fail) throw new Error("https://secret.example/key/private");
      const all = over.prices ?? { SOL: price("100"), [USDC]: price("1") };
      return Object.fromEntries(mints.flatMap((m) => (all[m] ? [[m, { ...all[m]!, disagreement: { bps: 0, marked: false, limitBps: 100, compared: ["cmc", "coingecko"] }, readings: [all[m]!, price(all[m]!.value, "coingecko")] }]] : [])));
    },
    async pools() { return []; },
  };
}
function balances(): ValuedBalance[] {
  return [
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "100000000000", price: { value: "100", source: "cmc", observedAt: instant - 5_000, stale: false } },
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: USDC, symbol: "USDC", decimals: 6 }, amount: "100000000", price: { value: "1", source: "cmc", observedAt: instant - 5_000, stale: false } },
  ];
}
function source(over: Partial<Omit<IntelSource, "proposal">> & { proposal?: ProposalView } = {}): IntelSource {
  const { proposal, ...rest } = over;
  return {
    snapshot: async () => snapshot,
    proposal: async (_s, index) => (proposal && proposal.index === index ? proposal : fixtures.find((p) => p.index === index) ?? null),
    history: async () => ({ proposals: fixtures, unreadable: 0 }),
    balances: async () => balances(),
    positions: async () => [],
    ...rest,
  };
}
const swap = (minBuyAmount: string): DecodedAction => ({ kind: "swap", sell: { mint: USDC, symbol: "USDC", decimals: 6 }, buy: { mint: "SOL", symbol: "SOL", decimals: 9 }, sellAmount: "1000", minBuyAmount, route: "Jupiter: USDC > SOL" });
const withActions = (base: ProposalView, actions: DecodedAction[], index = "9"): ProposalView => ({ ...base, index, status: "active", actions, flags: [] });
const get = async (router: ReturnType<typeof createIntelRouter>, url: string) => withReadHttp(router, (fetchJson) => fetchJson(url));
const router = (over: Parameters<typeof source>[0] = {}, m: IntelMarket = market(), tokens?: IntelTokenClients, nowFn: () => number = () => instant) =>
  createIntelRouter({ source: source(over), market: m, ...(tokens ? { tokens } : {}), now: nowFn });
const named = (findings: Finding[], check: string) => findings.find((f) => f.check === check)!;

test("a fixture transfer proposal validates against the Finding schema with all nine transaction checks", async () => {
  const response = await get(router(), path("2"));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const findings = FindingSchema.array().parse(response.body);
  assert.deepEqual(findings.map((f) => f.check), ["recipient.novelty", "program.unknown", "authority.change", "treasury.share", "payment.duplicate", "data.stale", "simulation.verdict", "agent.configProposal", "endpoint.mismatch"]);
  assert.equal(named(findings, "recipient.novelty").verdict, "review");
  assert.equal(named(findings, "program.unknown").verdict, "pass");
  assert.equal(named(findings, "simulation.verdict").title, "Simulated as vault");
});

test("an unknown program is a Stop, and the endpoint mismatch Stop cannot be acknowledged", async () => {
  const findings = FindingSchema.array().parse((await get(router(), path("7"))).body);
  assert.equal(named(findings, "program.unknown").verdict, "stop");
  const mismatch = { ...byIndex("7"), read: { ...byIndex("7").read, match: false } };
  const stopped = FindingSchema.array().parse((await get(router({ proposal: mismatch }), path("7"))).body);
  assert.equal(named(stopped, "endpoint.mismatch").verdict, "stop");
  assert.equal(named(stopped, "endpoint.mismatch").inputs.acknowledgeable, "false");
});

test("a swap 1.9% under the reference with tolerance 0.5% is a Stop; 0.1% passes", async () => {
  const under = withActions(byIndex("5"), [swap("9.81")]);
  const stop = FindingSchema.array().parse((await get(router({ proposal: under }), path("9"))).body);
  assert.equal(named(stop, "market.swapMinimum").verdict, "stop");
  assert.equal(named(stop, "market.swapMinimum").code, "PRICE_TOLERANCE_EXCEEDED");
  assert.equal(named(stop, "market.swapMinimum").inputs.underReferencePct, "1.9");
  const near = withActions(byIndex("5"), [swap("9.99")]);
  const pass = FindingSchema.array().parse((await get(router({ proposal: near }), path("9"))).body);
  assert.equal(named(pass, "market.swapMinimum").verdict, "pass");
  assert.ok(named(pass, "market.swapMinimum").sources.some((s) => s.source === "coingecko") && named(pass, "market.swapMinimum").sources.some((s) => s.source === "cmc"));
});

test("toleranceBps and scope come from the query and are validated", async () => {
  const under = withActions(byIndex("5"), [swap("9.81")]);
  const wide = FindingSchema.array().parse((await get(router({ proposal: under }), path("9", "?toleranceBps=200"))).body);
  assert.equal(named(wide, "market.swapMinimum").verdict, "pass");
  const execute = FindingSchema.array().parse((await get(router(), path("2", "?scope=execute"))).body);
  assert.equal(named(execute, "simulation.verdict").verdict, "stop");
  for (const query of ["?toleranceBps=10001", "?toleranceBps=0.5", "?toleranceBps=-1", "?scope=other", "?scope=a&scope=b"]) {
    const response = await get(router(), path("2", query));
    assert.equal(response.status, 400, query);
    ApiErrorSchema.parse(response.body);
  }
});

test("a perp order is checked against the reference of its market", async () => {
  const findings = FindingSchema.array().parse((await get(router(), path("4"))).body);
  assert.equal(named(findings, "market.perpLimit").verdict, "pass"); // a short limited at 141.80 against a reference of 100
  const adverse = FindingSchema.array().parse((await get(router({}, market({ prices: { SOL: price("150"), [USDC]: price("1") } })), path("4"))).body);
  assert.equal(named(adverse, "market.perpLimit").verdict, "stop");
  assert.equal(perpReferenceKey("SOL-PERP"), "SOL");
  assert.equal(perpReferenceKey("btc"), "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh");
  assert.equal(perpReferenceKey("DOGE-PERP"), undefined);
});

test("an unavailable market answers Review, never a pass, and provider text never leaves", async () => {
  const response = await get(router({ proposal: withActions(byIndex("5"), [swap("9.99")]) }, market({ fail: true })), path("9"));
  assert.equal(response.status, 200);
  assert.ok(!JSON.stringify(response.body).includes("secret.example"));
  const findings = FindingSchema.array().parse(response.body);
  assert.equal(named(findings, "market.swapMinimum").verdict, "review");
  assert.equal(named(findings, "market.swapMinimum").code, "DATA_STALE");
});

test("endpoints in findings are origins: credentials in a path or query never appear", async () => {
  const keyed = { ...byIndex("2"), read: { ...byIndex("2").read, endpoints: ["https://api.mainnet-beta.solana.com/?api-key=SECRETKEY", "https://mainnet.helius-rpc.com/v1/SECRET2"] as [string, string] } };
  const response = await get(router({ proposal: keyed }), path("2"));
  const text = JSON.stringify(response.body);
  assert.ok(!text.includes("SECRET"));
  assert.ok(text.includes("https://mainnet.helius-rpc.com"));
  assert.equal(named(FindingSchema.array().parse(response.body), "endpoint.mismatch").verdict, "pass");
});

test("two endpoints on one host are a Stop even when only their paths differ", async () => {
  const same = { ...byIndex("2"), read: { ...byIndex("2").read, endpoints: ["https://rpc.example/a", "https://rpc.example/b"] as [string, string] } };
  const findings = FindingSchema.array().parse((await get(router({ proposal: same }), path("2"))).body);
  assert.equal(named(findings, "endpoint.mismatch").verdict, "stop");
});

test("an unreadable history window makes recipient and duplicate checks Review, not Pass", async () => {
  const response = await get(router({ history: async () => ({ proposals: [], unreadable: 2 }) }), path("2"));
  const findings = FindingSchema.array().parse(response.body);
  assert.equal(named(findings, "recipient.novelty").verdict, "review");
  assert.equal(named(findings, "payment.duplicate").verdict, "review");
});

test("treasury share: exact, rounded up, absent without a valuation, zero without payments", () => {
  const transfer = byIndex("2").actions[0]!;
  const share = treasuryShare([transfer], balances(), snapshot, instant);
  assert.equal(share?.value, "12.3763"); // 1250 of a 10100 NAV is 12.376237...%, rounded up
  assert.equal(share?.observedAt, instant - 5_000);
  assert.equal(treasuryShare([transfer], balances().map((b) => ({ ...b, price: undefined })), snapshot, instant), undefined);
  assert.equal(treasuryShare([transfer], undefined, snapshot, instant), undefined);
  assert.equal(treasuryShare([{ ...transfer, kind: "transfer", asset: { mint: "So11111111111111111111111111111111111111112", decimals: 9 } } as DecodedAction], balances(), snapshot, instant), undefined);
  assert.equal(treasuryShare([], balances(), snapshot, instant)?.value, "0");
});

test("errors: bad address and index, unknown proposal, unsupported kind, upstream failure", async () => {
  for (const url of [`/v1/squadrons/bad/proposals/2/intel`, `/v1/squadrons/${"z".repeat(44)}/proposals/2/intel`, path("02"), path("-1"), path("1.5")]) {
    const response = await get(router(), url);
    assert.equal(response.status, 400, url);
    ApiErrorSchema.parse(response.body);
  }
  assert.equal((await get(router(), path("99"))).status, 404);
  const unsupported = createIntelRouter({ source: { ...source(), proposal: async () => { throw new UnsupportedProposal("batch"); } }, market: market(), now: () => instant });
  const batch = await get(unsupported, path("2"));
  assert.equal(batch.status, 422);
  const down = await get(router({ snapshot: async () => { throw new Error("https://secret.example/key/private"); } }), path("2"));
  assert.equal(down.status, 503);
  assert.ok(!JSON.stringify(down.body).includes("secret"));
  ApiErrorSchema.parse(down.body);
});

test("a failed balance read leaves the share unavailable and the rest of the findings intact", async () => {
  const findings = FindingSchema.array().parse((await get(router({ balances: async () => { throw new Error("x"); } }), path("2"))).body);
  assert.equal(named(findings, "treasury.share").verdict, "review");
  assert.equal(findings.length, 9);
});

const margin: PerpPosition = {
  venue: "jupiter", account: snapshot.multisig, owner: vault, side: "short", symbol: "SOL",
  sizeBase: "50", notionalUsd: "5000", entryPrice: "95", markPrice: "100",
  collateralUsd: "1550", unrealizedPnlUsd: "-250", accruedFeesUsd: "50",
  equityUsd: "1250", closeFeeUsd: "8", liquidationPrice: "125", leverage: "4", health: "0.8",
};

test("a payment's 25% threshold uses net venue equity, including losses and accrued fees exactly once", async () => {
  const payment = byIndex("2").actions[0]!;
  assert.equal(payment.kind, "transfer");
  const holdings = balances();
  holdings[0]!.amount = "49000000000"; // 49 SOL at $100 and 100 USDC
  const share = async (amount: string, positions: PerpPosition[]) => {
    const proposal = withActions(byIndex("2"), [{ ...payment, amount }]);
    const response = await get(router({
      proposal, balances: async () => holdings,
      positionsWithEvidence: async () => ({ positions, observedAt: instant, sourceAt: instant - 35_000 }),
    }), path("9"));
    assert.equal(response.status, 200);
    return named(FindingSchema.array().parse(response.body), "treasury.share");
  };
  const exact = await share("12.5", []);
  assert.equal(exact.verdict, "pass");
  assert.equal(exact.inputs.sharePct, "25");
  const loss = await share("12.5", [{ ...margin, unrealizedPnlUsd: "-1750", equityUsd: "-250" }]);
  assert.equal(loss.verdict, "review");
  assert.equal(loss.inputs.sharePct, "26.3158");
  assert.equal(loss.sources[0]?.observedAt, instant - 35_000);
  assert.equal((await share("15", [])).verdict, "review");
  const gain = await share("15", [margin]);
  assert.equal(gain.verdict, "pass");
  assert.equal(gain.inputs.sharePct, "24");
});

test("idle margin and signed debt affect a payment threshold without creating positions", async () => {
  const payment = byIndex("2").actions[0]!;
  assert.equal(payment.kind, "transfer");
  const proposal = withActions(byIndex("2"), [{ ...payment, amount: "12.5" }]);
  const holdings = balances();
  holdings[0]!.amount = "49000000000";
  const row = { venue: "phoenix" as const, account: snapshot.createKey, owner: vault, slot: snapshot.slot,
    observedAt: instant - 35_000, amount: "1250000000", valueUsd: "1250" };
  const share = async (idleEquity: typeof row[]) => {
    const response = await get(router({ proposal, balances: async () => holdings,
      positionsWithEvidence: async () => ({ positions: [], idleEquity, observedAt: instant }),
    }), path("9"));
    assert.equal(response.status, 200);
    return named(FindingSchema.array().parse(response.body), "treasury.share");
  };
  const gain = await share([row]);
  assert.equal(gain.inputs.sharePct, "20");
  assert.equal(gain.verdict, "pass");
  assert.equal(gain.sources[0]?.observedAt, row.observedAt);
  const loss = await share([{ ...row, amount: "0", valueUsd: "-250" }]);
  assert.equal(loss.inputs.sharePct, "26.3158");
  assert.equal(loss.verdict, "review");
  for (const gap of [[row, row], [{ ...row, slot: snapshot.slot - 1 }], [{ ...row, observedAt: instant - 60_001 }]]) {
    const result = await share(gap);
    assert.equal(result.verdict, "review");
    assert.equal(result.inputs.sharePct, undefined);
  }
});

test("missing venue coverage, unsupported equity, unrelated unpriced holdings and expired evidence all require review", async () => {
  const stale = instant - 60_001;
  const unknown = { ...margin, equityUsd: undefined, accruedFeesUsd: undefined };
  const gaps: Parameters<typeof source>[0][] = [
    { positions: undefined },
    { positions: async () => { throw new Error("private venue response"); } },
    { positions: async () => [unknown] },
    { positions: async () => [{ ...margin, owner: snapshot.multisig }] },
    { positions: async () => [{ ...margin, equityUsd: "1251" }] },
    { positionsWithEvidence: async () => ({ positions: [margin], observedAt: instant, sourceAt: stale }) },
    { positionsWithEvidence: async () => ({ positions: [], observedAt: instant + 1 }) },
    { balancesWithEvidence: async () => ({ balances: balances(), observedAt: stale }) },
    { balances: async () => balances().map(b => b.asset.mint === USDC ? { ...b, price: undefined } : b) },
    { balances: async () => balances().map(b => b.asset.mint === USDC ? { ...b, price: price("1", "cmc", stale) } : b) },
  ];
  for (const gap of gaps) {
    const response = await get(router(gap), path("2"));
    assert.equal(response.status, 200);
    assert.ok(!JSON.stringify(response.body).includes("private venue"));
    const findings = FindingSchema.array().parse(response.body);
    const share = named(findings, "treasury.share");
    assert.equal(share.verdict, "review");
    assert.equal(share.inputs.sharePct, undefined);
    assert.equal(named(findings, "program.unknown").verdict, "pass");
  }
});

test("a slow market lookup cannot renew an old venue mark", async () => {
  const proposal = withActions(byIndex("2"), [byIndex("2").actions[0]!, swap("9.9")]);
  let now = instant;
  const slow = market();
  slow.pools = async () => { now += 1_002; return []; };
  const response = await get(router({
    proposal, positionsWithEvidence: async () => ({ positions: [margin], observedAt: now, sourceAt: now - 59_000 }),
  }, slow, undefined, () => now), path("9"));
  const findings = FindingSchema.array().parse(response.body);
  assert.equal(now, instant + 1_002);
  assert.equal(named(findings, "treasury.share").verdict, "review");
  assert.equal(named(findings, "treasury.share").inputs.sharePct, undefined);
});

test("the chain-backed intel adapter uses the snapshot and both timestamped account reads without a second lookup", async () => {
  const fail = async (): Promise<never> => { throw new Error("unexpected fallback"); };
  const adapter = createIntelSource({} as RpcClient, {
    snapshot: fail, balances: fail, positions: fail,
    balancesWithEvidence: async s => {
      assert.equal(s, snapshot);
      return { balances: balances(), observedAt: instant - 25_000 };
    },
    positionsWithEvidence: async s => {
      assert.equal(s, snapshot);
      return { positions: [margin], observedAt: instant - 1_000, sourceAt: instant - 29_000 };
    },
  });
  const treasury = await readIntelTreasury(adapter, snapshot, instant - 2_000, () => instant);
  assert.equal(treasury.observedAt, instant - 29_000);
  assert.deepEqual(treasury.positions, [margin]);
  assert.deepEqual(treasury.balances, balances());
});

// ---- decoding vault messages and config transactions as the source does ----

const b64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
const account = (address: string, owner: string, data: Uint8Array): AccountInfo => ({ address, owner, lamports: "1", executable: false, dataB64: Buffer.from(data).toString("base64"), slot: snapshot.slot } as AccountInfo);
const vaultView = (hex: string): ProposalView => ({ ...byIndex("2"), index: "11", kind: "vault", actions: [], flags: [], innerMessageB64: b64(hex) });

test("chain detail reads the exact PDA for sparse indexes through the maximum u64", async () => {
  const high = 18_446_744_073_709_551_615n;
  const lower = 9_007_199_254_740_993n;
  const f = historyRpc(high, [[lower, "approved"], [high, "active"]]);
  const source = createIntelSource(f.rpc, { snapshot: address => loadSquadron(f.rpc, address), balances: async () => [] });
  const state = await source.snapshot(f.multisig);
  // Even a successful empty listing cannot hide the requested account.
  f.rpc.getProgramAccounts = async () => { f.calls.listings++; return []; };
  for (const index of [lower, high]) {
    const detail = await source.proposal(state, String(index));
    assert.equal(detail?.index, String(index));
    assert.equal(detail?.pdas.proposal, proposalPda(f.multisig, String(index)));
    assert.equal(detail?.actions[0]?.kind, "transfer");
  }
  assert.equal(await source.proposal(state, String(lower - 1n)), null);
  assert.equal(await source.proposal(state, "0"), null);
  assert.deepEqual(f.reads.map(r => r.keys.length), [1, 3, 1, 3, 1, 3]);
  assert.ok(f.reads.every(r => r.options?.minContextSlot === state.slot));
  await assert.rejects(source.proposal({ ...state, transactionIndex: "1" }, String(high)), /index changed/);
  const paired = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = async (keys, options) => {
    const result = await paired(keys, options);
    if (keys.length > 1) result.read.match = false;
    return result;
  };
  await assert.rejects(source.proposal(state, String(high)), /Stop/);
  assert.deepEqual(f.calls, { listings: 0, forbidden: 0 });
});

test("decodeProposalView decodes a stored vault transfer without lookup tables", async () => {
  const vector = messages.cases.find((c) => c.name === "transfer_no_lookup")!;
  const rpc = { getAccounts: async () => { throw new Error("no lookup table is read"); } } as unknown as RpcClient;
  const view = await decodeProposalView(rpc, snapshot, vaultView(vector.expected.compactHex));
  await assert.rejects(decodeProposalView(rpc, snapshot, vaultView(vector.expected.storedBorshHex)));
  assert.equal(view.actions[0]?.kind, "transfer");
  assert.equal(view.actions.length, 1);
});

function installTransaction(f: ReturnType<typeof historyRpc>, index: string, name: string) {
  const key = transactionPda(f.multisig, index);
  const data = Buffer.from(accountVectors.cases.find(row => row.name === name)!.input.dataHex, "hex");
  data.writeBigUInt64LE(BigInt(index), 72);
  const tx = { ...f.bank.get(key)!, dataB64: data.toString("base64") };
  f.bank.set(key, tx);
  return tx;
}

async function selectedView(name: string) {
  const f = historyRpc(11n, [[11n, "approved"]]);
  const tx = installTransaction(f, "11", name);
  const state = await loadSquadron(f.rpc, f.multisig);
  const [row] = await loadProposalHistory(f.rpc, f.multisig, { mode: { index: "11" } });
  assert.ok(row);
  f.rpc.getAccount = f.rpc.getAccounts = async () => { throw new Error("Unpaired proposal context"); };
  return { ...f, tx, state, row };
}

test("the intel route reports immutable settings terms without assigning today's creator role to a past vote", async () => {
  const f = historyRpc(7n, [[1n, "executed"], [2n, "approved"], [3n, "executed"], [4n, "approved"],
    [5n, "cancelled"], [6n, "rejected"], [7n, "active"]]);
  const grant = installTransaction(f, "1", "config_AddSpendingLimit_4");
  const body = decodeSquadsAccount(grant, "ConfigTransaction");
  const action = body.actions[0];
  assert.ok(action?.__kind === "AddSpendingLimit");
  const revoked = spendingLimitPda(f.multisig, action.createKey.toBase58());
  const removal = installTransaction(f, "3", "config_RemoveSpendingLimit_5");
  const bytes = accounts.ConfigTransaction.fromArgs({
    ...decodeSquadsAccount(removal, "ConfigTransaction"), actions: [{ __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(revoked) }],
  }).serialize()[0];
  removal.dataB64 = bytes.toString("base64");
  for (const i of ["2", "4", "5", "6", "7"]) installTransaction(f, i, "config_ChangeThreshold_2");
  const state = await loadSquadron(f.rpc, f.multisig);
  assert.equal(state.spendingLimits.length, 0);
  const source = createIntelSource(f.rpc, { snapshot: async () => state, balances: async () => [] });
  const route = createIntelRouter({ source, market: market(), now: () => instant });
  const query = (index: string) => get(route, `/v1/squadrons/${f.multisig}/proposals/${index}/intel`);
  const history = await source.history(state);
  assert.equal(history.unreadable, 0);
  assert.equal(history.proposals.length, 7);
  for (const row of history.proposals) {
    const response = await query(row.index);
    assert.equal(response.status, 200);
    const findings = FindingSchema.array().parse(response.body);
    const change = named(findings, "authority.change");
    assert.equal(change.verdict, "review");
    assert.deepEqual(JSON.parse(change.inputs.changes!), row.actions);
    const role = named(findings, "agent.configProposal");
    const term = row.actions[0];
    assert.ok(term?.kind === "config");
    if (row.index === "4" || row.index === "7") {
      assert.equal(role.verdict, "pass");
      assert.match(term.before, /2 approvals/);
      assert.match(term.after, /1 approval of/);
      continue;
    }
    assert.equal(role.verdict, "review");
    assert.equal(role.inputs.creatorKind, "unknown");
    assert.equal(term.before, "");
    assert.match(change.title, /Recorded request/);
    assert.ok(change.sources.some(s => s.value.includes(row.status)));
    if (row.index === "1") {
      assert.ok(term.after.includes("18446744073709551615 raw units of " + action.mint.toBase58()));
      for (const value of [revoked, "every 30 days", "vault 255", ...action.members, ...action.destinations]) {
        assert.ok(term.after.includes(String(value)));
      }
    } else if (row.index === "3") assert.equal(term.after, revoked);
    else assert.equal(term.after, "1 approval");
    if (row.index === "2") assert.ok(change.sources.some(s => s.value.includes("approved but can no longer execute")));
  }
  const owner = removal.owner;
  removal.owner = f.multisig;
  assert.equal((await query("3")).status, 503);
  removal.owner = owner;
  const wrongGroup = Buffer.from(removal.dataB64, "base64");
  PublicKey.default.toBuffer().copy(wrongGroup, 8);
  removal.dataB64 = wrongGroup.toString("base64");
  assert.equal((await query("3")).status, 503);
  assert.equal(f.calls.forbidden, 0);
});

test("the exact config body is paired at the snapshot floor and rejects any change to the selected evidence", async () => {
  const f = await selectedView("config_ChangeThreshold_2");
  const source = createIntelSource(f.rpc, { snapshot: async () => f.state, balances: async () => [] });
  const detail = await source.proposal(f.state, f.row.index);
  const action = detail?.actions[0];
  assert.ok(action?.kind === "config");
  assert.equal(action.op, "changeThreshold");
  assert.deepEqual(detail?.read.accounts.map(r => r.address), [f.multisig, f.row.pdas.proposal, f.tx.address]);
  assert.equal(f.reads.at(-1)?.options?.minContextSlot, f.state.slot);
  await assert.rejects(decodeProposalView(f.rpc, { ...f.state, slot: f.state.slot + 1 }, f.row), /slot/);
  await assert.rejects(decodeProposalView(f.rpc, f.state, { ...f.row, pdas: { ...f.row.pdas, transaction: f.multisig } }), /PDA/);
  installTransaction(f, "11", "config_SetTimeLock_3");
  await assert.rejects(decodeProposalView(f.rpc, f.state, f.row), /context changed/);
  assert.equal(f.calls.forbidden, 0);
});

test("decodeProposalView rechecks the program table alongside its verified proposal and refuses changed evidence", async () => {
  const f = await selectedView("vault_transaction_one_lookup_program_loaded");
  const vector = messages.cases.find(c => c.name === "one_lookup_program_loaded")!;
  const { key, addresses } = vector.input.lookupTables[0]!;
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1, 0);
  header.writeBigUInt64LE(0xffffffffffffffffn, 4);
  const data = Buffer.concat([header, ...addresses.map(a => new PublicKey(a).toBuffer())]);
  const table = { ...account(key, "AddressLookupTab1e1111111111111111111111111", data), slot: f.state.slot };
  f.bank.set(key, table);
  const view = await decodeProposalView(f.rpc, f.state, f.row);
  assert.ok(view.actions.length > 0);
  assert.deepEqual(view.read.accounts.map(r => r.address), [f.multisig, f.row.pdas.proposal, f.tx.address, key]);
  assert.equal(f.reads.at(-1)?.options?.minContextSlot, f.state.slot);
  f.bank.set(key, { ...table, owner: f.multisig });
  await assert.rejects(decodeProposalView(f.rpc, f.state, f.row));
  f.bank.delete(key);
  await assert.rejects(decodeProposalView(f.rpc, f.state, f.row));
  f.bank.set(key, table);
  const paired = f.rpc.readVerified;
  f.rpc.readVerified = async (keys, opts) => {
    const result = await paired(keys, opts);
    result.read.match = false;
    return result;
  };
  await assert.rejects(decodeProposalView(f.rpc, f.state, f.row), /Stop/);
  assert.equal(f.calls.forbidden, 0);
});

test("recent comparisons keep 50 rows ordered, bound concurrent context reads and mark any failed decode", async () => {
  const f = historyRpc(51n, retainedRows(51));
  for (let i = 1; i <= 51; i++) installTransaction(f, String(i), "config_ChangeThreshold_2");
  const state = await loadSquadron(f.rpc, f.multisig);
  const failed = transactionPda(f.multisig, "47");
  const paired = f.rpc.readVerified;
  let active = 0, peak = 0, reads = 0;
  f.rpc.readVerified = async (keys, opts) => {
    if (keys.length !== 3) return paired(keys, opts);
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    const result = await paired(keys, opts);
    if (keys.includes(failed)) result.read.match = false;
    return result;
  };
  const source = createIntelSource(f.rpc, { snapshot: async () => state, balances: async () => [] });
  const history = await source.history(state);
  assert.equal(history.unreadable, 1);
  assert.deepEqual(history.proposals.map(p => p.index), Array.from({ length: 50 }, (_, i) => String(51 - i)).filter(i => i !== "47"));
  assert.equal(reads, 50);
  assert.equal(peak, 3);
});

test("decodeProposalView refuses a batch rather than reporting it as decoded", async () => {
  await assert.rejects(decodeProposalView({} as RpcClient, snapshot, { ...byIndex("2"), kind: "batch", innerMessageB64: undefined }), /not decoded/);
});

test("proposalFindings reads the same inputs without HTTP", async () => {
  const findings = await proposalFindings({ snapshot: snapshot as SquadronSnapshot, proposal: byIndex("4"), history: { value: fixtures, source: "chain", observedAt: instant, stale: false }, balances: balances(), market: market(), now: instant, maxAgeMs: 120_000, scope: "innerAsVault" });
  FindingSchema.array().parse(findings);
  assert.ok(findings.some((f) => f.check === "market.providerSpread"));
});

test("createRouter builds from the server environment with no keys and registers the intelligence path", async () => {
  const { createRouter } = await import("./index.ts");
  const { loadConfig } = await import("../../core/index.ts");
  const config = loadConfig({ PORT: "1", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "http://localhost" });
  const built = createRouter({ config } as never, {});
  const paths = built.stack.map((layer) => (layer as { route?: { path: string } }).route?.path);
  assert.deepEqual(paths, ["/squadrons/:multisig/proposals/:index/intel"]);
  assert.throws(() => createRouter({ config } as never, { COINGECKO_API_KEY: "k", COINGECKO_PLAN: "other" }), /COINGECKO_PLAN/);
  assert.throws(() => createRouter({ config } as never, { READ_VAULT_INDEXES: "300" }), /READ_VAULT_INDEXES/);

  const dir = await mkdtemp(join(tmpdir(), "intel-gate-"));
  try {
    const badM2 = join(dir, "bad-m2.json");
    await writeFile(badM2, "{not-json");
    assert.throws(() => createRouter({ config } as never, { COINGECKO_GATE_FILE: badM2 }), /COINGECKO_GATE_FILE/);
    const okMissing = createRouter({ config } as never, { COINGECKO_GATE_FILE: join(dir, "missing.json"), CMC_GATE_FILE: join(dir, "missing-m1.json") });
    assert.equal(okMissing.stack.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- token security and holder checks wired through inspectProposalTokens ----

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const TOKEN_NOW = Date.parse("2026-12-04T23:04:30.000Z");
const RPC_PRIMARY = "https://rpc-primary.example.org/?api-key=KEY_PRIMARY";
const RPC_SECONDARY = "https://rpc-secondary.example.net/?api-key=KEY_SECOND";
const FREEZE_AUTH_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const FREEZE_AUTH_ADDR = encodeBase58(FREEZE_AUTH_BYTES);
const HOOK_PROG_BYTES = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
const HOOK_PROG_ADDR = encodeBase58(HOOK_PROG_BYTES);

const tokenFixture = async (name: string) =>
  readFile(new URL(`../../../../../packages/intel/src/token/fixtures/${name}.json`, import.meta.url), "utf8");
const realM1Gate = JSON.parse(await readFile(new URL("../../../../../proof/gates/m1.json", import.meta.url), "utf8")) as unknown;
const realM2Gate = JSON.parse(await readFile(new URL("../../../../../proof/gates/m2.json", import.meta.url), "utf8")) as unknown;

function buildMintBytes(opts: {
  mintAuthority?: Uint8Array | null;
  freezeAuthority?: Uint8Array | null;
  decimals?: number;
  extensions?: { type: number; data: Uint8Array }[];
} = {}): Uint8Array {
  const exts = opts.extensions ?? [];
  const hasTlv = exts.length > 0;
  const tlvLen = exts.reduce((acc, e) => acc + 4 + e.data.length, 0);
  const out = new Uint8Array(hasTlv ? 166 + tlvLen : 82);
  const view = new DataView(out.buffer);
  if (opts.mintAuthority) {
    view.setUint32(0, 1, true);
    out.set(opts.mintAuthority, 4);
  }
  view.setBigUint64(36, 1_000_000_000n, true);
  out[44] = opts.decimals ?? 6;
  out[45] = 1;
  if (opts.freezeAuthority) {
    view.setUint32(46, 1, true);
    out.set(opts.freezeAuthority, 50);
  }
  if (hasTlv) {
    out[165] = 1;
    let off = 166;
    for (const ext of exts) {
      view.setUint16(off, ext.type, true);
      view.setUint16(off + 2, ext.data.length, true);
      out.set(ext.data, off + 4);
      off += 4 + ext.data.length;
    }
  }
  return out;
}

function buildTransferFeeData(olderBps: number, newerBps: number): Uint8Array {
  const buf = new Uint8Array(108);
  const view = new DataView(buf.buffer);
  buf.set(FREEZE_AUTH_BYTES, 0);
  view.setBigUint64(72, 600n, true);
  view.setBigUint64(80, 1_000_000n, true);
  view.setUint16(88, olderBps, true);
  view.setBigUint64(90, 650n, true);
  view.setBigUint64(98, 1_000_000n, true);
  view.setUint16(106, newerBps, true);
  return buf;
}

function buildTransferHookData(programId: Uint8Array): Uint8Array {
  const buf = new Uint8Array(64);
  buf.set(FREEZE_AUTH_BYTES, 0);
  buf.set(programId, 32);
  return buf;
}

function twoEndpointMintRpc(
  resolveAccount: (origin: string, mint: Address) => { owner: Address; data: Uint8Array } | null,
): Rpc {
  const offlineFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const origin = new URL(url).origin;
    const req = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params: [string[]] };
    assert.equal(req.method, "getMultipleAccounts");
    const values = req.params[0].map((key) => {
      const info = resolveAccount(origin, key);
      if (!info) return null;
      return { owner: info.owner, lamports: 1461600, executable: false, data: [Buffer.from(info.data).toString("base64"), "base64"] };
    });
    return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: snapshot.slot + 10 }, value: values } });
  };
  return new SolanaRpc([RPC_PRIMARY, RPC_SECONDARY], { fetch: offlineFetch, retries: 0 });
}

function fixtureCmcClient(mode: "bonk" | "usdc" | "down") {
  const fetchCmc: typeof fetch = async (input) => {
    if (mode === "down") return new Response("service down", { status: 503 });
    const url = String(input);
    if (url.includes("/v1/dex/security/detail")) return new Response(await tokenFixture(`cmc-security-${mode}`), { status: 200 });
    if (url.includes("/v1/dex/holders/list")) return new Response(await tokenFixture(`cmc-holders-list-${mode}`), { status: 200 });
    if (url.includes("/v1/dex/holders/count")) return new Response(await tokenFixture(`cmc-holders-count-${mode}`), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  return createCmcTokenClient({ gate: realM1Gate, apiKey: "offline-cmc-key", fetch: fetchCmc, now: () => TOKEN_NOW });
}

function fixtureCoinGecko(mode: "bonk" | "usdc" | "down") {
  const fetchCg: typeof fetch = async (input) => {
    if (mode === "down") return new Response("upstream down", { status: 503 });
    const url = String(input);
    if (url.includes("/info")) return new Response(await tokenFixture(`cg-token-info-${mode}`), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  return createCoinGecko({ plan: "pro", apiKey: "offline-cg-key", fetch: fetchCg, now: () => TOKEN_NOW });
}

const tokenTransfer = (mint: Address, symbol = "TKN"): DecodedAction => ({
  kind: "transfer",
  asset: { mint, symbol, decimals: 6 },
  from: vault,
  to: "GUj1t7yjREx1fWnxoMLhT8MDXdxrf7Ryd5kEeXnpuAQP",
  amount: "10",
});

test("token security check marks a proposal touching a mint with an active freeze authority as Review with reason in panel data", async () => {
  const frozenMint = buildMintBytes({ freezeAuthority: FREEZE_AUTH_BYTES });
  const tokens: IntelTokenClients = {
    rpc: twoEndpointMintRpc(() => ({ owner: TOKEN_PROGRAM_ID, data: frozenMint })),
    coingecko: fixtureCoinGecko("usdc"),
    coingeckoGate: realM2Gate,
    cmc: fixtureCmcClient("usdc"),
  };
  const proposal = withActions(byIndex("2"), [tokenTransfer(USDC, "USDC")], "20");
  const response = await get(router({ proposal }, market(), tokens, () => TOKEN_NOW), path("20"));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const rawText = JSON.stringify(response.body);
  assert.ok(!rawText.includes("KEY_PRIMARY") && !rawText.includes("KEY_SECOND"), "RPC credentials must not leak into findings");
  const findings = FindingSchema.array().parse(response.body);
  const sec = named(findings, "token.security");
  assert.ok(sec, "expected token.security finding");
  assert.equal(sec.verdict, "review");
  assert.equal(sec.code, "TOKEN_SECURITY");
  assert.equal(sec.inputs.freezeAuthority, FREEZE_AUTH_ADDR);
  assert.equal(sec.inputs.reason, "freezeAuthorityActive");
  assert.ok(JSON.parse(sec.inputs.reasons!).includes("freezeAuthorityActive"));
});

test("token security check marks Token-2022 transfer fee and transfer hook mints as Review with reasons in panel data", async () => {
  const feeMint = buildMintBytes({
    extensions: [{ type: TOKEN_2022_EXTENSION.TransferFeeConfig, data: buildTransferFeeData(150, 250) }],
  });
  const feeProposal = withActions(byIndex("2"), [tokenTransfer(BONK, "FEE")], "21");
  const feeTokens: IntelTokenClients = {
    rpc: twoEndpointMintRpc(() => ({ owner: TOKEN_2022_PROGRAM_ID, data: feeMint })),
    coingecko: fixtureCoinGecko("bonk"),
    coingeckoGate: realM2Gate,
    cmc: fixtureCmcClient("bonk"),
  };
  const feeRes = await get(router({ proposal: feeProposal }, market(), feeTokens, () => TOKEN_NOW), path("21"));
  assert.equal(feeRes.status, 200);
  const feeSec = named(FindingSchema.array().parse(feeRes.body), "token.security");
  assert.equal(feeSec.verdict, "review");
  assert.equal(feeSec.code, "TOKEN_SECURITY");
  assert.ok(JSON.parse(feeSec.inputs.reasons!).includes("token2022TransferFee"));
  assert.equal(feeSec.inputs.transferFeeOlderBps, "150");
  assert.equal(feeSec.inputs.transferFeeNewerBps, "250");

  const hookMint = buildMintBytes({
    extensions: [{ type: TOKEN_2022_EXTENSION.TransferHook, data: buildTransferHookData(HOOK_PROG_BYTES) }],
  });
  const hookProposal = withActions(byIndex("2"), [tokenTransfer(BONK, "HOOK")], "22");
  const hookTokens: IntelTokenClients = {
    rpc: twoEndpointMintRpc(() => ({ owner: TOKEN_2022_PROGRAM_ID, data: hookMint })),
    coingecko: fixtureCoinGecko("bonk"),
    coingeckoGate: realM2Gate,
    cmc: fixtureCmcClient("bonk"),
  };
  const hookRes = await get(router({ proposal: hookProposal }, market(), hookTokens, () => TOKEN_NOW), path("22"));
  assert.equal(hookRes.status, 200);
  const hookSec = named(FindingSchema.array().parse(hookRes.body), "token.security");
  assert.equal(hookSec.verdict, "review");
  assert.equal(hookSec.code, "TOKEN_SECURITY");
  assert.ok(JSON.parse(hookSec.inputs.reasons!).includes("token2022TransferHook"));
  assert.equal(hookSec.inputs.transferHookProgram, HOOK_PROG_ADDR);
});

test("token security and holder checks pass for a clean SPL mint with fresh proved providers and fail closed to Review when any provider is down", async () => {
  const cleanMint = buildMintBytes({ decimals: 5 });
  const proposal = withActions(byIndex("2"), [tokenTransfer(BONK, "BONK")], "23");

  // Clean mint + fresh proved CoinGecko and CMC fixtures -> Pass.
  const okTokens: IntelTokenClients = {
    rpc: twoEndpointMintRpc(() => ({ owner: TOKEN_PROGRAM_ID, data: cleanMint })),
    coingecko: fixtureCoinGecko("bonk"),
    coingeckoGate: realM2Gate,
    cmc: fixtureCmcClient("bonk"),
  };
  const okFindings = FindingSchema.array().parse((await get(router({ proposal }, market(), okTokens, () => TOKEN_NOW), path("23"))).body);
  assert.equal(named(okFindings, "token.security").verdict, "pass");
  assert.equal(named(okFindings, "token.holders").verdict, "pass");

  // CoinGecko down (HTTP 503) -> Review with reason, never Pass.
  const cgDown: IntelTokenClients = { ...okTokens, coingecko: fixtureCoinGecko("down") };
  const cgDownSec = named(FindingSchema.array().parse((await get(router({ proposal }, market(), cgDown, () => TOKEN_NOW), path("23"))).body), "token.security");
  assert.equal(cgDownSec.verdict, "review");
  assert.equal(cgDownSec.code, "DATA_STALE");
  assert.match(cgDownSec.inputs.reasons ?? "", /coingecko:http_503/);

  // CoinGecko auto-detection failure -> Review with reason, never Pass.
  const cgPlanDown: IntelTokenClients = {
    ...okTokens,
    coingecko: async () => { throw new Error("https://secret-cg.example/key"); },
  };
  const cgPlanRes = await get(router({ proposal }, market(), cgPlanDown, () => TOKEN_NOW), path("23"));
  assert.ok(!JSON.stringify(cgPlanRes.body).includes("secret-cg.example"));
  const cgPlanSec = named(FindingSchema.array().parse(cgPlanRes.body), "token.security");
  assert.equal(cgPlanSec.verdict, "review");
  assert.match(cgPlanSec.inputs.reasons ?? "", /coingecko:providerDown/);

  // CMC down (HTTP 503) -> Review with reason, never Pass.
  const cmcDown: IntelTokenClients = { ...okTokens, cmc: fixtureCmcClient("down") };
  const cmcDownSec = named(FindingSchema.array().parse((await get(router({ proposal }, market(), cmcDown, () => TOKEN_NOW), path("23"))).body), "token.security");
  assert.equal(cmcDownSec.verdict, "review");
  assert.match(cmcDownSec.inputs.reasons ?? "", /cmc:http_503/);

  // RPC down -> Review with reason, never Pass.
  const rpcDown: IntelTokenClients = {
    ...okTokens,
    rpc: { readVerified: async () => { throw new Error("https://secret-rpc.example/key"); } },
  };
  const rpcDownRes = await get(router({ proposal }, market(), rpcDown, () => TOKEN_NOW), path("23"));
  assert.ok(!JSON.stringify(rpcDownRes.body).includes("secret-rpc.example"));
  const rpcDownSec = named(FindingSchema.array().parse(rpcDownRes.body), "token.security");
  assert.equal(rpcDownSec.verdict, "review");
  assert.match(rpcDownSec.inputs.reasons ?? "", /chain:rpcReadFailed/);

  // Two RPC endpoints disagreeing on mint bytes -> unacknowledgeable Stop.
  const mismatchTokens: IntelTokenClients = {
    ...okTokens,
    rpc: twoEndpointMintRpc((origin) => ({
      owner: TOKEN_PROGRAM_ID,
      data: origin.includes("primary") ? cleanMint : buildMintBytes({ freezeAuthority: FREEZE_AUTH_BYTES, decimals: 5 }),
    })),
  };
  const mismatchSec = named(FindingSchema.array().parse((await get(router({ proposal }, market(), mismatchTokens, () => TOKEN_NOW), path("23"))).body), "token.security");
  assert.equal(mismatchSec.verdict, "stop");
  assert.equal(mismatchSec.code, "ENDPOINT_MISMATCH");
  assert.equal(mismatchSec.inputs.acknowledgeable, "false");
});
