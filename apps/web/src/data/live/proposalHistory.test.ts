import assert from "node:assert/strict";
import { test } from "node:test";
import { accounts } from "@sqds/multisig";
import { accountFilters, SQUADS_PROGRAM_ID, decodeMultisig, decodeSquadsAccount, proposalPda, transactionPda } from "@opensquadron/squads";
import { combineHistory, historyPage, readDecisions, readRoster } from "../api/windows.ts";
import { context, LIVE_INDEX, LIVE_MULTISIG as multisig, LIVE_VAULT, testSource } from "./testsupport/source.ts";

function ledger(size: number, maxProposalPages?: number) {
  const source = testSource({ maxProposalPages });
  const { store, provider } = source;
  const base = store.get(multisig)!;
  const first = store.get(proposalPda(multisig, LIVE_INDEX))!;
  const payload = store.get(transactionPda(multisig, LIVE_INDEX))!;
  const m = decodeMultisig(base);
  const proposal = decodeSquadsAccount(first, "Proposal");
  store.delete(first.address);
  store.delete(payload.address);
  store.set(multisig, { ...base, dataB64: accounts.Multisig.fromArgs({ ...m, transactionIndex: size, staleTransactionIndex: 2 })
    .serialize()[0].toString("base64") });
  for (let number = 1; number <= size; number++) {
    const index = String(number);
    const address = proposalPda(multisig, index);
    const transaction = transactionPda(multisig, index);
    const data = accounts.Proposal.fromArgs({ ...proposal, transactionIndex: number,
      status: number === 1 || number === size ? proposal.status : { __kind: "Executed", timestamp: 1796385590 },
    }).serialize()[0];
    store.set(address, { ...first, address, dataB64: data.toString("base64") });
    const bytes = Buffer.from(payload.dataB64, "base64");
    bytes.writeBigUInt64LE(BigInt(index), 72);
    store.set(transaction, { ...payload, address: transaction, dataB64: bytes.toString("base64") });
  }
  return { ...source, list: () => provider.read("useSquadrons", {}, context()),
    page: (before: string | null = null) => historyPage(provider, multisig, before, context().signal) };
}

test("exact page boundaries keep the roster and stale approved vault decision visible", async () => {
  const data = ledger(50, 1);
  assert.equal((await data.list())[0]!.pendingCount, 2);
  assert.equal((await data.page()).before, null);
  assert.equal((await data.provider.read("useProposals", { multisig }, context())).length, 50);
});

test("the treasury count includes a stale approved vault even without a page boundary", async () => {
  const data = ledger(4);
  assert.equal((await data.list())[0]!.pendingCount, 2);
  assert.equal((await data.provider.read("useOverview", { multisig }, context())).pendingCount, 2);
});

test("a failed second discovery is never presented as zero pending decisions", async () => {
  const data = testSource({ squadrons: [multisig, LIVE_VAULT] });
  const roster = await readRoster(data.provider, context().signal);
  assert.deepEqual(roster.rows.map(row => row.multisig), [multisig]);
  assert.deepEqual(roster.unavailable, [LIVE_VAULT]);
  await assert.rejects(data.provider.read("useSquadrons", {}, context()));
});

for (const size of [999, 1000, 1001]) {
  test(`history of ${size} proposals keeps exact counts and brings the oldest approval forward`, async () => {
    const data = ledger(size, size === 1001 ? undefined : 20);
    const count = await data.list();
    assert.equal(count[0]!.pendingCount, 2);
    // No archive transaction payloads in the roster.
    assert.ok(data.verifiedCalls.flat().includes(transactionPda(multisig, "1")));
    assert.ok(!data.verifiedCalls.flat().includes(transactionPda(multisig, "2")));
    data.verifiedCalls.length = 0;
    const first = await data.page();
    assert.equal(first.rows.length, 51);
    assert.equal(first.rows.at(-1)?.index, "1");
    assert.equal(first.before, String(size - 49));
    assert.equal(first.checkedOpen, false);
    assert.ok(!data.verifiedCalls.flat().includes(transactionPda(multisig, "2")));
    const next = await data.page(first.before);
    assert.equal(next.rows[0]?.index, String(size - 50));
    assert.equal(next.before, String(size - 99));
    const last = await data.page("2");
    assert.equal(last.before, null);
    assert.equal(combineHistory([first, next, last]).length, 101);
    const all = await data.provider.read("useProposals", { multisig }, context());
    assert.equal(all.length, size);
    assert.equal(all[0]?.index, String(size));
    assert.equal(all.at(-1)?.index, "1");
    assert.ok(data.verifiedCalls.every(keys => keys.length <= 10));
  });
}

test("an explicit archive limit rejects only an actual overflow", async () => {
  const data = ledger(1001, 20);
  await assert.rejects(data.provider.read("useProposals", { multisig }, context()), /history limit/);
  assert.equal((await data.page()).before, "952");
});

test("a sparse window can be empty without being the end of a non-indexed history", async () => {
  const data = ledger(121);
  for (let i = 72; i <= 121; i++) data.store.delete(proposalPda(multisig, String(i)));
  data.denyQueries();
  const first = await data.page();
  assert.deepEqual(first.rows, []);
  assert.equal(first.before, "72");
  assert.equal(first.checkedOpen, false);
  const next = await data.page(first.before);
  assert.equal(next.rows.length, 50);
  assert.equal(next.before, "22");
  const last = await data.page(next.before);
  assert.equal(last.checkedOpen, true);
  assert.equal(last.before, null);
  assert.equal(combineHistory([first, next, last]).length, 71);
});

test("the non-indexed cursor does not round on the far side of 2^53", async () => {
  const data = testSource();
  data.denyQueries();
  const head = await historyPage(data.provider, multisig, null, context().signal);
  assert.equal(head.rows[0]?.index, LIVE_INDEX);
  assert.equal(head.before, String(BigInt(LIVE_INDEX) - 49n));
  assert.equal(head.checkedOpen, false);
});

test("one endpoint reporting a finished header cannot clear an approved transfer", async () => {
  const data = ledger(5);
  const list = data.rpc.getProgramAccounts.bind(data.rpc);
  data.rpc.getProgramAccounts = async (...args) => (await list(...args)).map(info => {
    if (info.address !== proposalPda(multisig, "1")) return info;
    const proposal = decodeSquadsAccount(info, "Proposal");
    return { ...info, dataB64: accounts.Proposal.fromArgs({ ...proposal, status: { __kind: "Executed", timestamp: 1796385590 } })
      .serialize()[0].toString("base64") };
  });
  assert.equal((await data.list())[0]?.pendingCount, 2);
});

test("an abort, mismatched verification, corrupt owner or duplicated listing cannot become an empty page", async () => {
  const data = ledger(5);
  const signal = AbortSignal.abort();
  await assert.rejects(historyPage(data.provider, multisig, null, signal), { name: "AbortError" });
  const list = data.rpc.getProgramAccounts.bind(data.rpc);
  data.rpc.getProgramAccounts = async (...args) => {
    const rows = await list(...args);
    return [...rows, rows[0]!];
  };
  await assert.rejects(data.page(), /Duplicate proposal/);
  data.rpc.getProgramAccounts = async (...args) => (await list(...args)).map(row => ({ ...row, owner: LIVE_VAULT }));
  await assert.rejects(data.page());
  data.rpc.getProgramAccounts = list;
  data.mismatch();
  await assert.rejects(data.page());
});

test("opening an exact proposal skips whole-program discovery and never substitutes another index", async () => {
  const data = ledger(55);
  let calls = 0;
  const list = data.rpc.getProgramAccounts.bind(data.rpc);
  data.rpc.getProgramAccounts = async (...args) => { ++calls; return list(...args); };
  const exact = () => data.provider.read("useProposal", { multisig, index: "1" }, context());
  assert.equal((await exact()).index, "1");
  data.store.delete(proposalPda(multisig, "1"));
  await assert.rejects(exact(), /not found/i);
  assert.equal(calls, 0);
});

test("all pending decisions load without fetching unrelated closed transaction bodies", async () => {
  const data = ledger(56);
  data.store.delete(transactionPda(multisig, "37"));
  const decisions = await readDecisions(data.provider, multisig, context().signal);
  assert.deepEqual(decisions.map(row => [row.index, row.stale]), [["56", false], ["1", true]]);
  assert.ok(!data.verifiedCalls.flat().includes(transactionPda(multisig, "37")));
  data.wrongHash();
  await assert.rejects(readDecisions(data.provider, multisig, context().signal));
});

test("a proposal closed during paired discovery invalidates the old decision read", async () => {
  const data = ledger(56);
  const fetch = data.rpc.readVerified.bind(data.rpc);
  const first = proposalPda(multisig, "1");
  data.rpc.readVerified = async (...args) => {
    const found = await fetch(...args);
    if (args[0].includes(first) && !args[0].includes(multisig)) data.store.delete(first);
    return found;
  };
  await assert.rejects(readDecisions(data.provider, multisig, context().signal), /changed/);
  const decisions = await readDecisions(data.provider, multisig, context().signal);
  assert.deepEqual(decisions.map(row => row.index), ["56"]);
});

test("a supplied 20-page ceiling applies to complete reads without limiting active decisions", async () => {
  const data = ledger(51, 1);
  assert.equal((await readDecisions(data.provider, multisig, context().signal)).length, 2);
  await assert.rejects(data.provider.read("useProposals", { multisig }, context()), /history limit/);
});

test("an omitted program listing cannot remove an open proposal from the roster or complete export", async () => {
  const data = ledger(52);
  const list = data.rpc.getProgramAccounts.bind(data.rpc);
  data.rpc.getProgramAccounts = async (...args) =>
    (await list(...args)).filter(x => x.address !== proposalPda(multisig, "1"));
  assert.equal((await data.list())[0]?.pendingCount, 2);
  const all = await data.provider.read("useProposals", { multisig }, context());
  assert.equal(all.length, 52);
  const older = await data.page("3");
  assert.deepEqual(older.rows.map(p => p.index), ["2", "1"]);
  assert.equal(older.checkedOpen, true);
});

test("an empty indexed reply alone can never certify an empty history", async () => {
  const data = ledger(6);
  data.rpc.getProgramAccounts = async () => [];
  const first = await data.page();
  assert.equal(first.rows.length, 6);
  assert.equal(first.checkedOpen, true);
  assert.equal((await readDecisions(data.provider, multisig, context().signal)).length, 2);
});

test("a discrepant pair of indexes cannot certify an oversized sparse archive", async () => {
  const data = testSource();
  data.rpc.getProgramAccounts = async () => [];
  await assert.rejects(data.provider.read("useProposals", { multisig }, context()), /disagree/);
  const exact = await data.provider.read("useProposal", { multisig, index: LIVE_INDEX }, context());
  assert.equal(exact.index, LIVE_INDEX);
  const unpaired = testSource({ proposalIndexPeer: undefined });
  await assert.rejects(unpaired.provider.read("useProposals", { multisig }, context()), /indexed connections/);
  assert.equal((await historyPage(unpaired.provider, multisig, null, context().signal)).rows[0]!.index, LIVE_INDEX);
});


test("a single usable index still allows a scoped roster and overview, never a strict decision", async () => {
  const { provider, rpc } = testSource({ proposalIndexPeer: undefined });
  const list = rpc.getProgramAccounts.bind(rpc);
  rpc.getProgramAccounts = async (...args) => {
    if (args[0] === SQUADS_PROGRAM_ID) assert.notDeepEqual(args[1], accountFilters("Proposal", multisig));
    return list(...args);
  };
  const [squadron] = await provider.read("useSquadrons", {}, context());
  const overview = await provider.read("useOverview", { multisig }, context());
  for (const summary of [squadron!, overview]) {
    assert.equal(summary.pendingCount, 1);
    assert.equal("pendingScope" in summary && summary.pendingScope, "recent");
  }
  await assert.rejects(provider.read("useHealth", { multisig }, context()), /indexed connections/);
  await assert.rejects(readDecisions(provider, multisig, context().signal), /indexed connections/);
});

test("only full Activity reads report paired scan work, including sparse archives", async () => {
  for (const data of [ledger(55), testSource()]) {
    const phases: string[] = [];
    const ctx = { ...context(), archiveProgress: (step: { phase: string }) => { phases.push(step.phase); } };
    await data.provider.read("useProposals", { multisig }, { ...ctx, decisionsOnly: true });
    assert.equal(phases.length, 0);
    await data.provider.read("useProposals", { multisig }, ctx);
    assert.ok(phases.includes("transactions"));
    assert.equal(phases.at(-1), "final");
    const aborter = new AbortController();
    await assert.rejects(data.provider.read("useProposals", { multisig }, {
      signal: aborter.signal, archiveProgress: () => aborter.abort(new Error("User stopped history")),
    }), /User stopped history/);
  }
});
