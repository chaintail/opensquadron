import { test } from "node:test";
import assert from "node:assert/strict";
import { CORE_SCHEMAS, DATA_HOOKS, DATA_HOOK_NAMES, SettlementSchema } from "@opensquadron/contracts";
import type { DataHookName, DataHookParams, PerpsVenue, SettlementBaseline, SettlementOptions, SettlementV14 } from "@opensquadron/contracts";
import { QueryClient } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import { proposalPda, transactionPda } from "@opensquadron/squads";
import { createFixtureProvider } from "../fixture/provider.ts";
import { fixtureParams } from "../fixture/cases.ts";
import { FIXTURE_USDC } from "../fixture/data.ts";
import { dataQueryOptions } from "../api/query.ts";
import { createLiveProvider } from "./provider.ts";
import { createFixtureData } from "../fixture/data.ts";
import { verifiedRpc } from "./verified.ts";
import { findExecutionSignature, liveTreasuryProjection, liveVenueBalances } from "./startup.ts";
import { compare, sum } from "@opensquadron/risk";
import { createVenueRegistry } from "@opensquadron/venues";
import { context, LIVE_INDEX, LIVE_MULTISIG, LIVE_VAULT, testSource, TOKEN_ACCOUNT } from "./testsupport/source.ts";

export const liveParams = Object.fromEntries(DATA_HOOK_NAMES.map(name => [name, {
  ...fixtureParams[name], ...("multisig" in fixtureParams[name] ? { multisig: LIVE_MULTISIG } : {}),
  ...("index" in fixtureParams[name] ? { index: LIVE_INDEX } : {}),
  ...(name === "useVenueStatus" ? { venue: "jupiter" } : {}),
}])) as { [N in DataHookName]: DataHookParams<N> };

for (const providerName of ["fixture", "live"] as const) {
  test(`${providerName}: all 18 hook results satisfy the frozen contracts through Query`, async () => {
    const provider = providerName === "fixture" ? createFixtureProvider() : testSource().provider;
    const params = providerName === "fixture" ? fixtureParams : liveParams;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    try {
      for (const name of DATA_HOOK_NAMES) {
        const value = await client.fetchQuery(dataQueryOptions(provider, name, params[name]));
        const result = DATA_HOOKS[name].result;
        const schema = CORE_SCHEMAS[result.replace(/[\[\]{}?]/g, "") as keyof typeof CORE_SCHEMAS];
        if (result.endsWith("[]")) schema.array().parse(value);
        else if (result.endsWith("{}")) Object.values(value as object).forEach(v => schema.parse(v));
        else if (result.endsWith("?")) schema.nullable().parse(value);
        else schema.parse(value);
      }
    } finally { client.clear(); }
  });
}

test("verified bytes supply snapshot, proposals and exact SOL/SPL balances", async () => {
  const source = testSource(); const p = source.provider;
  assert.equal((await p.read("useSquadron", liveParams.useSquadron, context())).multisig, LIVE_MULTISIG);
  const proposals = await p.read("useProposals", liveParams.useProposals, context());
  assert.equal(proposals.length, 1); assert.equal(proposals[0]!.index, LIVE_INDEX);
  assert.equal(proposals[0]!.actions[0]!.kind, "transfer"); assert.equal(proposals[0]!.read.match, true);
  const balances = await p.read("useBalances", liveParams.useBalances, context());
  assert.deepEqual(balances.map(b => b.amount), ["1000000001", "9007199254740993"]);
  assert.equal(balances[1]!.valueUsd, "9007199254.740993");
  for (const address of [LIVE_MULTISIG, LIVE_VAULT, FIXTURE_USDC, TOKEN_ACCOUNT]) assert.ok(source.verifiedCalls.some(call => call.includes(address)));
});

test("mismatches and invalid receipts stop snapshot, proposal and balance hooks", async () => {
  for (const corruption of ["mismatch", "wrongHash"] as const) {
    const source = testSource(); source[corruption]();
    for (const name of ["useSquadron", "useProposals", "useBalances"] as const) {
      await assert.rejects(source.provider.read(name, liveParams[name], context()), { code: corruption === "mismatch" ? "ENDPOINT_MISMATCH" : "INVALID_DATA" });
    }
  }
});

test("query keys isolate providers and missing indexes or vaults do not select neighbours", async () => {
  const a = testSource(); const b = testSource();
  assert.notDeepEqual(dataQueryOptions(a.provider, "useSquadron", liveParams.useSquadron).queryKey, dataQueryOptions(b.provider, "useSquadron", liveParams.useSquadron).queryKey);
  await assert.rejects(a.provider.read("useProposal", { multisig: LIVE_MULTISIG, index: "9007199254740992" }, context()), { code: "NOT_FOUND" });
  await assert.rejects(a.provider.read("useBalances", { multisig: LIVE_MULTISIG, vaultIndex: 255 }, context()), { code: "NOT_FOUND" });
  await assert.rejects(a.provider.read("useRisk", { multisig: LIVE_MULTISIG, monthlySpendUsd: "-1" }, context()), /negative/);
  assert.equal((await a.provider.read("useRisk", { multisig: LIVE_MULTISIG, monthlySpendUsd: "0" }, context())).runwayMonths, undefined);
});

test("cancellation rejects immediately before and during a pending read", async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(testSource().provider.read("useSquadron", liveParams.useSquadron, { signal: controller.signal }), { name: "AbortError" });
  const source = testSource();
  source.rpc.readVerified = () => new Promise(() => {});
  const active = new AbortController();
  const pending = source.provider.read("useSquadron", liveParams.useSquadron, { signal: active.signal });
  active.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("venue positions preserve owner, failures propagate and gate evidence stays authoritative", async () => {
  const source = testSource();
  const status = await source.provider.read("useVenueStatus", { venue: "jupiter" }, context());
  assert.equal(status.tradable, false); assert.ok(status.reasons.some(r => r.includes("G-J1")));
  source.venue.positions = async () => { throw new Error("Venue read failed"); };
  await assert.rejects(source.provider.read("usePositions", liveParams.usePositions, context()), /Venue read failed/);
  assert.equal((await source.provider.read("useVenueStatus", { venue: "phoenix" }, context())).tradable, false);
});

test("unconnected readers fail explicitly and no production fixture fallback is selected", async () => {
  const source = testSource({ intel: undefined });
  await assert.rejects(source.provider.read("useIntel", liveParams.useIntel, context()), { code: "UNAVAILABLE" });
  assert.throws(() => createLiveProvider({ ...source.options, rpc: undefined }), /RPC/);
  assert.throws(() => createLiveProvider({ ...source.options, rpcEndpoints: ["https://same.test/a", "https://same.test/b"] }), /independent/);
});

test("public RPC verification stays within ten accounts and a mismatch in any chunk stops the group", async () => {
  const source = testSource();
  const rpc = verifiedRpc(source.rpc, context().signal);
  const addresses = Array.from({ length: 23 }, () => LIVE_MULTISIG);
  assert.equal((await rpc.getAccounts(addresses)).length, 23);
  assert.ok(source.verifiedCalls.every(call => call.length <= 10));
  const original = source.rpc.readVerified;
  let count = 0;
  source.rpc.readVerified = async (...args) => {
    const result = await original(...args);
    if (++count === 2) result.read.match = false;
    return result;
  };
  await assert.rejects(rpc.getAccounts(addresses), { code: "ENDPOINT_MISMATCH" });
});

test("positions route every imported vault through the registry and incomplete equity stops risk", async () => {
  const source = testSource({ vaultIndexes: [1] });
  const owners: string[] = [];
  const position = createFixtureData().positions.find(p => p.venue === "jupiter")!;
  source.venue.positions = async (_context, owner) => { owners.push(owner); return [{ ...position, owner, account: owner }]; };
  const positions = await source.provider.read("usePositions", liveParams.usePositions, context());
  assert.equal(positions.length, 2); assert.equal(new Set(owners).size, 2);
  assert.ok(positions.every(p => p.venue === "jupiter"));
  await assert.rejects(source.provider.read("useRisk", liveParams.useRisk, context()), { code: "UNAVAILABLE" });
  source.venue.positions = async () => [{ ...position, owner: LIVE_MULTISIG }];
  await assert.rejects(source.provider.read("usePositions", liveParams.usePositions, context()), { code: "INVALID_DATA" });
});

test("fresh on-chain token bytes validate the vault owner and mint program", async () => {
  const source = testSource();
  source.store.get(FIXTURE_USDC)!.owner = "11111111111111111111111111111111";
  await assert.rejects(source.provider.read("useBalances", liveParams.useBalances, context()), { code: "INVALID_DATA" });
});

test("a live config proposal is decoded from its ConfigTransaction and an Initiate-only proposer is flagged (QA-03a BLOCKER-4b)", async () => {
  const source = testSource();
  const multisig = source.store.get(LIVE_MULTISIG)!;
  const [m] = squads.accounts.Multisig.fromAccountInfo({ data: Buffer.from(multisig.dataB64, "base64") } as never);
  const agent = m.members[1]!.key;
  // The second member keeps Initiate only; the first alone votes.
  const [data] = squads.accounts.Multisig.fromArgs({ ...m, threshold: 1, members: [m.members[0]!, { key: agent, permissions: { mask: 1 } }] }).serialize();
  multisig.dataB64 = data.toString("base64");
  const added = new PublicKey(Uint8Array.from({ length: 32 }, () => 21));
  const address = transactionPda(LIVE_MULTISIG, LIVE_INDEX);
  const [config] = squads.accounts.ConfigTransaction.fromArgs({ multisig: new PublicKey(LIVE_MULTISIG), creator: agent, index: BigInt(LIVE_INDEX) as never,
    bump: 255, actions: [{ __kind: "AddMember", newMember: { key: added, permissions: { mask: 7 } } }] }).serialize();
  source.store.set(address, { ...source.store.get(address)!, dataB64: config.toString("base64") });
  const view = await source.provider.read("useProposal", liveParams.useProposal, context());
  assert.equal(view.kind, "config");
  assert.equal(view.actions.length, 1);
  const action = view.actions[0]!;
  assert.equal(action.kind, "config");
  assert.match(action.kind === "config" ? action.after : "", /2 members|3 members/);
  assert.ok(view.flags.some(f => f.code === "AGENT_CONFIG_PROPOSAL" && f.evidence.creator === agent.toBase58()));
  assert.ok(!view.flags.some(f => f.code === "UNKNOWN_PROGRAM"));
});

function executedPerpSource(overrides: Parameters<typeof testSource>[0] = {}) {
  const execSig = "5".repeat(64);
  const position = new PublicKey(Uint8Array.from({ length: 32 }, () => 41)).toBase58();
  const request = new PublicKey(Uint8Array.from({ length: 32 }, () => 42)).toBase58();
  const source = testSource({
    executionSignature: async () => execSig,
    settlementRecheckDelayMs: 0,
    ...overrides,
  });
  // Mark the stored proposal as executed and make the venue decode its instruction as a keeper perp.open.
  const propAddr = proposalPda(LIVE_MULTISIG, LIVE_INDEX);
  const propAcc = source.store.get(propAddr)!;
  const [prop] = squads.accounts.Proposal.fromAccountInfo({ data: Buffer.from(propAcc.dataB64, "base64") } as never);
  const [executedBytes] = squads.accounts.Proposal.fromArgs({
    ...prop,
    status: { __kind: "Executed", timestamp: 1796385590n as never },
  }).serialize();
  source.store.set(propAddr, { ...propAcc, dataB64: executedBytes.toString("base64") });
  source.venue.decode = () => ({
    kind: "perp.open",
    venue: "jupiter",
    market: "SOL",
    side: "short",
    sizeUsd: "11",
    limitPrice: "130",
    settle: "keeper",
    account: position,
  });
  return { source, execSig, position, request };
}

test("live useSettlement treats notObserved and retryable failures as pending with re-check, never as failed", async () => {
  // 1) Persistent notObserved: performs a re-check and projects to pending with the request PDA.
  {
    const { source, request } = executedPerpSource();
    let calls = 0;
    source.venue.settlement = async (): Promise<SettlementV14> => {
      calls++;
      return { state: "notObserved", request, retryable: true, reason: "Settlement not yet observed on chain" };
    };
    const result = await source.provider.read("useSettlement", liveParams.useSettlement, context());
    assert.equal(calls, 2);
    assert.ok(result && result.state === "pending");
    assert.equal(result.request, request);
    assert.ok(result.expiresAt >= 1796385600000);
    assert.equal(SettlementSchema.safeParse(result).success, true);
  }

  // 2) Slow keeper observed on re-check: resolves directly to filled.
  {
    const { source, request } = executedPerpSource();
    const fillSig = "6".repeat(64);
    let calls = 0;
    source.venue.settlement = async (): Promise<SettlementV14> => {
      calls++;
      return calls === 1
        ? { state: "notObserved", request, retryable: true }
        : { state: "filled", fillSig };
    };
    const result = await source.provider.read("useSettlement", liveParams.useSettlement, context());
    assert.equal(calls, 2);
    assert.deepEqual(result, { state: "filled", fillSig });
  }

  // 3) Retryable failed result (e.g. endpoint disagreement): re-checks and projects to pending, never failed.
  {
    const { source, position } = executedPerpSource();
    let calls = 0;
    source.venue.settlement = async (): Promise<SettlementV14> => {
      calls++;
      return { state: "failed", code: "SETTLEMENT_ENDPOINT_MISMATCH", retryable: true };
    };
    const result = await source.provider.read("useSettlement", liveParams.useSettlement, context());
    assert.equal(calls, 2);
    assert.ok(result && result.state === "pending");
    assert.equal(result.request, position);
    assert.equal(SettlementSchema.safeParse(result).success, true);
  }

  // 4) Non-retryable failed result: no re-check and surfaces failed directly.
  {
    const { source } = executedPerpSource();
    let calls = 0;
    source.venue.settlement = async (): Promise<SettlementV14> => {
      calls++;
      return { state: "failed", code: "EXECUTION_FAILED:6015", retryable: false };
    };
    const result = await source.provider.read("useSettlement", liveParams.useSettlement, context());
    assert.equal(calls, 1);
    assert.deepEqual(result, { state: "failed", code: "EXECUTION_FAILED:6015", retryable: false });
  }

  // 5) Baseline option forwards through the venue registry, and abort cancels during re-check delay.
  {
    const baseline: SettlementBaseline = {
      slot: 100,
      position: TOKEN_ACCOUNT,
      custody: LIVE_VAULT,
      positionState: null,
    };
    let seenOptions: SettlementOptions | undefined;
    const { source } = executedPerpSource({
      settlementBaseline: async () => baseline,
    });
    source.venue.settlement = async (_c, _t, _sig, opts) => {
      seenOptions = opts;
      return { state: "filled" };
    };
    assert.deepEqual(await source.provider.read("useSettlement", liveParams.useSettlement, context()), { state: "filled" });
    assert.deepEqual(seenOptions, { baseline });

    const slow = executedPerpSource({ settlementRecheckDelayMs: 5_000 });
    slow.source.venue.settlement = async () => ({ state: "notObserved", request: slow.request, retryable: true });
    const controller = new AbortController();
    const pending = slow.source.provider.read("useSettlement", liveParams.useSettlement, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(pending, { name: "AbortError" });
  }
});

test("verifiedRpc forwards verified history methods and suppresses payloads on endpoint mismatch", async () => {
  const source = testSource();
  const sig = "7".repeat(64);
  source.rpc.getSignaturesForAddressVerified = async () => ({
    signatures: [{ signature: sig, slot: 101, err: null }],
    read: { match: true, endpoints: ["https://rpc-a.test", "https://rpc-b.test"] },
  });
  source.rpc.getTransactionVerified = async () => ({
    transaction: {
      slot: 101,
      meta: { err: null },
      transaction: { signatures: [sig], message: { accountKeys: [LIVE_MULTISIG], instructions: [] } },
    },
    read: { match: true, endpoints: ["https://rpc-a.test", "https://rpc-a.test"] },
  });
  const rpc = verifiedRpc(source.rpc, context().signal);
  const hist = await rpc.getSignaturesForAddressVerified!(LIVE_MULTISIG);
  assert.equal(hist.read.match, true);
  assert.equal(hist.signatures.length, 1);

  const mismatchedTx = await rpc.getTransactionVerified!(sig);
  assert.equal(mismatchedTx.read.match, false);
  assert.equal(mismatchedTx.transaction, null);
});

test("verifiedRpc does not expose history methods the underlying Rpc lacks (fails closed, no single-endpoint fallback)", async () => {
  const source = testSource();
  delete source.rpc.getSignaturesForAddressVerified;
  delete source.rpc.getTransactionVerified;
  const rpc = verifiedRpc(source.rpc, context().signal);
  assert.equal(rpc.getSignaturesForAddressVerified, undefined);
  assert.equal(rpc.getTransactionVerified, undefined);
  assert.equal("getSignaturesForAddressVerified" in rpc, false);
  assert.equal("getTransactionVerified" in rpc, false);
});

test("SPL balances resolve verified symbols, keep unknown mints unnamed, and liquid reserves count verified stablecoins only", async () => {
  const source = testSource();
  const unknownMint = new PublicKey(Uint8Array.from({ length: 32 }, () => 77)).toBase58();
  const unknownAta = new PublicKey(Uint8Array.from({ length: 32 }, () => 78)).toBase58();
  const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const mintBytes = Buffer.alloc(82); mintBytes[44] = 6; mintBytes[45] = 1;
  const ataBytes = Buffer.alloc(165);
  new PublicKey(unknownMint).toBuffer().copy(ataBytes, 0);
  new PublicKey(LIVE_VAULT).toBuffer().copy(ataBytes, 32);
  ataBytes.writeBigUInt64LE(5_000_000n, 64); ataBytes[108] = 1;
  source.store.set(unknownMint, { address: unknownMint, owner: tokenProgram, lamports: "1", executable: false, dataB64: mintBytes.toString("base64"), slot: 100 });
  source.store.set(unknownAta, { address: unknownAta, owner: tokenProgram, lamports: "1", executable: false, dataB64: ataBytes.toString("base64"), slot: 100 });
  const baseTokenBalances = source.rpc.getTokenBalances;
  source.rpc.getTokenBalances = async (owner, opts) => [
    ...(await baseTokenBalances(owner, opts)),
    ...(owner === LIVE_VAULT ? [{ account: unknownAta, mint: unknownMint, owner, tokenProgram, amount: { value: "5000000", source: "chain" as const, observedAt: 1, stale: false } }] : []),
  ];
  const basePrices = source.options.market!.prices;
  const provider = createLiveProvider({
    ...source.options,
    market: {
      ...source.options.market!,
      async prices(mints) {
        const res = await basePrices(mints);
        if (mints.includes(unknownMint)) {
          res[unknownMint] = { value: "1", source: "jupiter", observedAt: 1796385600000, stale: false, endpoint: "https://price.test" };
        }
        return res;
      },
    },
  });
  const balances = await provider.read("useBalances", liveParams.useBalances, context());
  const usdc = balances.find(b => b.asset.mint === FIXTURE_USDC)!;
  const unknown = balances.find(b => b.asset.mint === unknownMint)!;
  assert.equal(usdc.asset.symbol, "USDC");
  assert.equal(unknown.asset.symbol, undefined);

  const overview = await provider.read("useOverview", liveParams.useOverview, context());
  // Liquid reserves must equal vault USDC only (excluding SOL and the unknown $5 token).
  assert.equal(overview.liquidReservesUsd, usdc.valueUsd);
});

test("findExecutionSignature fails closed on endpoint mismatch and liveVenueBalances deduplicates shared portfolio accounts", async () => {
  const source = testSource();
  const data = createFixtureData();
  const executed = { ...data.proposals[0]!, status: "executed" as const, kind: "vault" as const };
  source.rpc.getSignaturesForAddressVerified = async () => ({
    signatures: [],
    read: { match: false, endpoints: ["https://rpc-a.test", "https://rpc-b.test"] },
  });
  source.rpc.getTransactionVerified = async () => ({
    transaction: null,
    read: { match: true, endpoints: ["https://rpc-a.test", "https://rpc-b.test"] },
  });
  await assert.rejects(
    findExecutionSignature(verifiedRpc(source.rpc, context().signal), executed),
    { code: "ENDPOINT_MISMATCH" },
  );

  // Two Percolator legs on the same shared portfolio account count portfolio equity once.
  const sharedAccount = new PublicKey(Uint8Array.from({ length: 32 }, () => 88)).toBase58();
  const snap = { ...data.snapshot, vaults: [{ index: 0, address: LIVE_VAULT }] };
  const legA = {
    venue: "percolator" as const, symbol: "BTC" as const, side: "short" as const, account: sharedAccount, owner: LIVE_VAULT,
    sizeBase: "0.001", notionalUsd: "50", entryPrice: "50000", markPrice: "50000",
    collateralUsd: "25", unrealizedPnlUsd: "0", equityUsd: "25", liquidationPrice: "60000", leverage: "2", health: "5",
  };
  const legB = { ...legA, symbol: "ETH" as const, notionalUsd: "50" };
  const rows = liveVenueBalances(snap, [legA, legB], 1796385600000, "https://rpc-a.test");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.holder, "percolator");
  assert.equal(rows[0]!.valueUsd, "25");
});

test("a squadron with an empty vault (just created, nothing funded) reads as an overview at zero NAV", async () => {
  const source = testSource();
  // A newly created squadron: the vault PDA holds no lamports, so the account does not exist yet.
  source.store.delete(LIVE_VAULT);
  source.rpc.getTokenBalances = async () => [];
  const provider = createLiveProvider(source.options);
  const overview = await provider.read("useOverview", liveParams.useOverview, context());
  assert.equal(overview.snapshot.multisig, LIVE_MULTISIG);
  assert.equal(overview.navUsd, "0");
  assert.deepEqual(overview.exposure, []);
  assert.deepEqual(overview.balances.map(b => [b.asset.mint, b.amount, b.sharePct]), [["SOL", "0", "0"]]);
  const risk = await provider.read("useRisk", liveParams.useRisk, context());
  assert.equal(risk.navUsd, "0");
  assert.deepEqual(risk.exposure, []);
  const listed = await provider.read("useSquadrons", {}, context());
  assert.deepEqual(listed.map(s => s.multisig), [LIVE_MULTISIG]);
});

for (const quote of ["missing", "stale"] as const) {
  test(`a ${quote} SOL price permits only the provably empty new vault, never even one lamport`, async () => {
    const source = testSource();
    const vault = source.store.get(LIVE_VAULT)!;
    source.store.delete(LIVE_VAULT);
    const list = source.rpc.getTokenBalances;
    source.rpc.getTokenBalances = async () => [];
    const provider = createLiveProvider({
      ...source.options,
      treasury: async input => liveTreasuryProjection(input),
      market: { ...source.options.market!, async prices() {
        if (quote === "missing") throw new Error("No price service");
        return { SOL: { value: "12", source: "pyth", observedAt: 1, stale: true, endpoint: "https://price.test" } };
      } },
    });
    const empty = await provider.read("useOverview", liveParams.useOverview, context());
    assert.equal(empty.navUsd, "0");
    assert.deepEqual(empty.exposure, []);
    assert.deepEqual(empty.balances.map(b => [b.asset.mint, b.amount, b.valueUsd, b.sharePct]), [["SOL", "0", undefined, undefined]]);
    assert.equal((await provider.read("useRisk", liveParams.useRisk, context())).navUsd, "0");

    source.store.set(LIVE_VAULT, { ...vault, lamports: "1" });
    await assert.rejects(provider.read("useOverview", liveParams.useOverview, context()), /Fresh prices/);
    await assert.rejects(provider.read("useRisk", liveParams.useRisk, context()), /Fresh prices/);
    source.store.delete(LIVE_VAULT);
    source.rpc.getTokenBalances = list;
    await assert.rejects(provider.read("useOverview", liveParams.useOverview, context()), /Fresh prices/);
    source.rpc.getTokenBalances = async () => { throw new Error("Token discovery failed"); };
    await assert.rejects(provider.read("useOverview", liveParams.useOverview, context()), /Token discovery failed/);
    source.rpc.getTokenBalances = async () => [];
    source.venue.positions = async () => { throw new Error("Position discovery failed"); };
    await assert.rejects(provider.read("useOverview", liveParams.useOverview, context()), /Position discovery failed/);
  });
}

/** Adds a vault token account of an unlisted mint (the rehearsal squadron's OTK) to a test source. */
function withUnlistedToken(source: ReturnType<typeof testSource>) {
  const mint = new PublicKey(Uint8Array.from({ length: 32 }, () => 91)).toBase58();
  const ata = new PublicKey(Uint8Array.from({ length: 32 }, () => 92)).toBase58();
  const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const mintBytes = Buffer.alloc(82); mintBytes[44] = 9; mintBytes[45] = 1;
  const ataBytes = Buffer.alloc(165);
  new PublicKey(mint).toBuffer().copy(ataBytes, 0);
  new PublicKey(LIVE_VAULT).toBuffer().copy(ataBytes, 32);
  ataBytes.writeBigUInt64LE(10_366_566_968_542n, 64); ataBytes[108] = 1;
  source.store.set(mint, { address: mint, owner: tokenProgram, lamports: "1", executable: false, dataB64: mintBytes.toString("base64"), slot: 100 });
  source.store.set(ata, { address: ata, owner: tokenProgram, lamports: "1", executable: false, dataB64: ataBytes.toString("base64"), slot: 100 });
  const base = source.rpc.getTokenBalances;
  source.rpc.getTokenBalances = async (owner, opts) => [
    ...(await base(owner, opts)),
    ...(owner === LIVE_VAULT ? [{ account: ata, mint, owner, tokenProgram, amount: { value: "10366566968542", source: "chain" as const, observedAt: 1, stale: false } }] : []),
  ];
  return mint;
}

test("FIX-S20: a vault token without a fresh price reads without a dollar value and never blocks overview or risk", async () => {
  for (const priced of ["none", "stale"] as const) {
    // The production wiring (startup.ts) hands the treasury projection the same input.
    for (const treasury of [undefined, async (input: Parameters<typeof liveTreasuryProjection>[0]) => liveTreasuryProjection(input)]) {
      const source = testSource();
      const mint = withUnlistedToken(source);
      const basePrices = source.options.market!.prices;
      const provider = createLiveProvider({
        ...source.options,
        ...(treasury ? { treasury } : {}),
        market: { ...source.options.market!, async prices(mints) {
          const res = await basePrices(mints);
          if (priced === "stale" && mints.includes(mint)) res[mint] = { value: "0.0009", source: "jupiter", observedAt: 1, stale: true, endpoint: "https://price.test" };
          return res;
        } },
      });
      const label = `${priced} price, ${treasury ? "production treasury" : "no treasury"}`;
      const overview = await provider.read("useOverview", liveParams.useOverview, context());
      const token = overview.balances.find(b => b.asset.mint === mint);
      assert.ok(token, label);
      assert.equal(token.amount, "10366566968542", label);
      assert.equal(token.valueUsd, undefined, label);
      assert.equal(token.sharePct, undefined, label);
      const others = overview.balances.filter(b => b.asset.mint !== mint);
      assert.ok(others.every(b => b.valueUsd !== undefined && b.sharePct !== undefined), label);
      assert.equal(compare(overview.navUsd, sum(others.map(b => b.valueUsd!))), 0, label);
      assert.ok(overview.exposure.some(e => e.asset === "SOL"), label);
      const risk = await provider.read("useRisk", liveParams.useRisk, context());
      assert.equal(compare(risk.navUsd, overview.navUsd), 0, label);
      assert.ok(!risk.concentration.some(c => c.asset === mint), label);
    }
  }
});

test("FIX-S20: one venue's failed market read leaves the other venues' markets", async () => {
  const source = testSource();
  const broken: PerpsVenue = { ...source.venue, id: "percolator",
    async markets() { throw new Error("Missing or mismatched account: FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ"); } };
  const provider = createLiveProvider({ ...source.options,
    venues: createVenueRegistry({ venues: [source.venue, broken], readGateFile: async () => null }) });
  const markets = await provider.read("useVenueMarkets", {}, context());
  assert.ok(markets.length > 0);
  assert.ok(markets.every(m => m.venue === "jupiter"));
  await assert.rejects(provider.read("useVenueMarkets", { venue: "percolator" }, context()), /Missing or mismatched account/);
  const down: PerpsVenue = { ...source.venue, async markets() { throw new Error("Jupiter read failed"); } };
  const none = createLiveProvider({ ...source.options,
    venues: createVenueRegistry({ venues: [down, broken], readGateFile: async () => null }) });
  await assert.rejects(none.read("useVenueMarkets", {}, context()), /Jupiter read failed/);
});

test("an imported vault with no spending limit is included by index in every new read", async () => {
  let additional = [7, 255, 7];
  const source = testSource({ vaultIndexes: [0], vaultIndexesBySquadron: (multisig: string) => {
    assert.equal(multisig, LIVE_MULTISIG);
    return additional;
  } });
  const vault = (index: number) => squads.getVaultPda({ multisigPda: new PublicKey(LIVE_MULTISIG), index })[0].toBase58();
  const read = () => source.provider.read("useSquadron", liveParams.useSquadron, context());
  assert.deepEqual((await read()).vaults, [0, 7, 255].map(index => ({ address: vault(index), index })));
  source.store.set(vault(7), { ...source.store.get(LIVE_VAULT)!, address: vault(7), lamports: "9000017" });
  const rows = await source.provider.read("useBalances", { multisig: LIVE_MULTISIG, vaultIndex: 7 }, context());
  assert.equal(rows.find(row => row.owner === vault(7) && row.asset.mint === "SOL")?.amount, "9000017");
  additional = [];
  assert.deepEqual((await read()).vaults.map(v => v.index), [0]);
  await assert.rejects(source.provider.read("useBalances", { multisig: LIVE_MULTISIG, vaultIndex: 7 }, context()), { code: "NOT_FOUND" });
});
