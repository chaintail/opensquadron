import { test } from "node:test";
import assert from "node:assert/strict";
import { CORE_SCHEMAS, DATA_HOOKS, DATA_HOOK_NAMES } from "@opensquadron/contracts";
import type { DataHookName, DataHookParams } from "@opensquadron/contracts";
import { QueryClient } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import { transactionPda } from "@opensquadron/squads";
import { createFixtureProvider } from "../fixture/provider.ts";
import { fixtureParams } from "../fixture/cases.ts";
import { FIXTURE_USDC } from "../fixture/data.ts";
import { dataQueryOptions } from "../api/query.ts";
import { createLiveProvider } from "./provider.ts";
import { createFixtureData } from "../fixture/data.ts";
import { verifiedRpc } from "./verified.ts";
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
