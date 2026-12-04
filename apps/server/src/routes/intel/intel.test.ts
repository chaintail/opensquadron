import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { AddressLookupTableAccount, PublicKey } from "@solana/web3.js";
import { ApiErrorSchema, FindingSchema, ProposalViewSchema, SquadronSnapshotSchema } from "@opensquadron/contracts";
import type { AccountInfo, Address, DecodedAction, Finding, ProposalView, Reading, RpcClient, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import messages from "@opensquadron/vectors/out/squads/message.json" with { type: "json" };
import { withReadHttp } from "../read/http-proof.ts";
import { createIntelRouter } from "./router.ts";
import { perpReferenceKey, proposalFindings, treasuryShare } from "./compute.ts";
import type { IntelMarket } from "./compute.ts";
import { decodeProposalView, UnsupportedProposal } from "./source.ts";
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
    ...rest,
  };
}
const swap = (minBuyAmount: string): DecodedAction => ({ kind: "swap", sell: { mint: USDC, symbol: "USDC", decimals: 6 }, buy: { mint: "SOL", symbol: "SOL", decimals: 9 }, sellAmount: "1000", minBuyAmount, route: "Jupiter: USDC > SOL" });
const withActions = (base: ProposalView, actions: DecodedAction[], index = "9"): ProposalView => ({ ...base, index, status: "active", actions, flags: [] });
const get = async (router: ReturnType<typeof createIntelRouter>, url: string) => withReadHttp(router, (fetchJson) => fetchJson(url));
const router = (over: Parameters<typeof source>[0] = {}, m: IntelMarket = market()) => createIntelRouter({ source: source(over), market: m, now: () => instant });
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

// ---- decoding vault messages and config transactions as the source does ----

const b64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
const account = (address: string, owner: string, data: Uint8Array): AccountInfo => ({ address, owner, lamports: "1", executable: false, dataB64: Buffer.from(data).toString("base64"), slot: snapshot.slot } as AccountInfo);
const vaultView = (hex: string): ProposalView => ({ ...byIndex("2"), index: "11", kind: "vault", actions: [], flags: [], innerMessageB64: b64(hex) });

test("decodeProposalView decodes a stored vault transfer without lookup tables", async () => {
  const vector = messages.cases.find((c) => c.name === "transfer_no_lookup")!;
  const rpc = { getAccounts: async () => { throw new Error("no lookup table is read"); } } as unknown as RpcClient;
  const view = await decodeProposalView(rpc, snapshot, vaultView(vector.expected.storedBorshHex));
  assert.equal(view.actions[0]?.kind, "transfer");
  assert.equal(view.actions.length, 1);
});

test("decodeProposalView resolves a program through its lookup table and refuses a wrong account", async () => {
  const vector = messages.cases.find((c) => c.name === "one_lookup_program_loaded")!;
  const tableKey = vector.input.lookupTables[0]!.key;
  const addresses = vector.input.lookupTables[0]!.addresses.map((a: string) => new PublicKey(a));
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1, 0);
  header.writeBigUInt64LE(0xffffffffffffffffn, 4);
  const data = Buffer.concat([header, ...addresses.map((a: PublicKey) => a.toBuffer())]);
  assert.equal(AddressLookupTableAccount.deserialize(data).addresses.length, addresses.length);
  const good = { getAccounts: async (keys: Address[]) => keys.map((k) => account(k, "AddressLookupTab1e1111111111111111111111111", data)) } as unknown as RpcClient;
  const view = await decodeProposalView(good, snapshot, vaultView(vector.expected.storedBorshHex));
  assert.ok(view.actions.length > 0);
  const wrong = { getAccounts: async (keys: Address[]) => keys.map((k) => account(k, "11111111111111111111111111111111", data)) } as unknown as RpcClient;
  await assert.rejects(decodeProposalView(wrong, snapshot, vaultView(vector.expected.storedBorshHex)));
  const missing = { getAccounts: async (keys: Address[]) => keys.map(() => null) } as unknown as RpcClient;
  await assert.rejects(decodeProposalView(missing, snapshot, vaultView(vector.expected.storedBorshHex)));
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
});
