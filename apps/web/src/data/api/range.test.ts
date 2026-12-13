import assert from "node:assert/strict";
import { test } from "node:test";
import { verifiedDataHash, type ProposalView } from "@opensquadron/contracts";
import type { ProposalRangeEvidence } from "@opensquadron/squads";
import { createFixtureData, createFixtureProvider, FIXTURE_MULTISIG } from "../fixture/index.ts";
import type { DataProvider, DataReadContext } from "./provider.ts";
import { readActivityGroup, readActivityRange } from "./range.ts";

const signal = new AbortController().signal;
const input = { multisig: FIXTURE_MULTISIG, from: "9007199254740993", to: "9007199254740995", highest: "18446744073709551615" };
const evidence: ProposalRangeEvidence = {
  ...input, checked: 3, retained: [input.to, input.from], endpoints: ["https://primary.test", "https://independent.test"],
};
const records = createFixtureData().proposals.slice(0, 2).map((p, i): ProposalView => ({
  ...p, index: evidence.retained[i]!, read: { match: true, endpoints: [...evidence.endpoints],
    accounts: [p.multisig, p.pdas.proposal, p.pdas.transaction].map(address => ({ address, slot: 210, dataHash: "a".repeat(64) })) },
}));

function source(answer: (ctx: DataReadContext) => unknown): DataProvider {
  return { async read(name, params, ctx) {
    assert.equal(name, "useProposals");
    assert.deepEqual(params, { multisig: input.multisig });
    assert.deepEqual(Object.keys(ctx).sort(), ["archiveRange", "signal"]);
    const { report: _, ...bounds } = ctx.archiveRange!;
    assert.deepEqual(bounds, { from: input.from, to: input.to, highest: input.highest });
    return await answer(ctx) as never;
  } };
}

function result(rows: unknown, ...proofs: ProposalRangeEvidence[]) {
  return source(ctx => {
    for (const proof of proofs) ctx.archiveRange!.report(proof);
    return rows;
  });
}

test("a range detaches the exact input and returned records, including verified gaps", async () => {
  const copy = structuredClone(input);
  const pending = readActivityRange(result(records, evidence), copy, signal);
  copy.from = "1";
  const rows = await pending;
  assert.deepEqual(rows, records);
  assert.notEqual(rows[0]!.read, records[0]!.read);
  assert.deepEqual(await readActivityRange(result([], { ...evidence, retained: [] }), input, signal), []);
});

test("bad activity bounds and a cancelled request never reach a provider", async () => {
  let called = false;
  const provider = source(() => { called = true; });
  for (const bad of [
    { multisig: "" }, { from: "0" }, { from: "9007199254740996" }, { from: "09007199254740993" },
    { to: "9007199254741493" }, { highest: "18446744073709551616" }, { highest: input.from }, { to: 12 },
  ]) await assert.rejects(readActivityRange(provider, { ...input, ...bad } as typeof input, signal), /consecutive/);
  await assert.rejects(readActivityRange(provider, input, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(called, false);
});

test("ordinary data, double reports and mismatched scope never imply verified coverage", async () => {
  for (const provider of [createFixtureProvider(), result(records), result(undefined, { ...evidence, retained: [] }),
    result(records, evidence, evidence), result([], evidence), result(records.slice(0, 1), evidence)]) {
    await assert.rejects(readActivityRange(provider, input, signal));
  }
  for (const bad of [
    { multisig: records[0]!.creator }, { from: input.to }, { to: input.from }, { highest: input.to }, { checked: 2 },
    { retained: evidence.retained.slice().reverse() },
    { endpoints: ["https://primary.test", "https://primary.test.:443/"] as [string, string] },
  ]) await assert.rejects(readActivityRange(result(records, { ...evidence, ...bad }), input, signal), /verified/);
  for (const endpoints of [["a", "b"], ["https://ab.test", "https://AB.TEST.:8080"], ["http://a.test"]]) {
    const empty = { ...evidence, endpoints: endpoints as [string, string], retained: [] };
    await assert.rejects(readActivityRange(result([], empty), input, signal), /verified/);
  }
});

test("a repeated, unsorted or out-of-window row and contradictory account evidence fail as a whole", async () => {
  const absent = await verifiedDataHash(null);
  for (const alter of [
    (p: ProposalView) => { p.multisig = p.creator; },
    (p: ProposalView) => { p.index = input.to; },
    (p: ProposalView) => { p.index = "9007199254740992"; },
    (p: ProposalView) => { p.index = "9007199254740996"; },
    (p: ProposalView) => { p.read.match = false; },
    (p: ProposalView) => { p.read.endpoints.reverse(); },
    (p: ProposalView) => { p.read.accounts.pop(); },
    (p: ProposalView) => { p.read.accounts.push(p.read.accounts[0]!); },
    (p: ProposalView) => { p.read.accounts[0]!.dataHash = "b".repeat(64); },
    (p: ProposalView) => { p.read.accounts[2]!.dataHash = absent; },
  ]) {
    const rows = structuredClone(records);
    alter(rows[1]!);
    await assert.rejects(readActivityRange(result(rows, { ...evidence, retained: rows.map(p => p.index) }), input, signal), /verified/);
  }
  const reversed = records.slice().reverse();
  await assert.rejects(readActivityRange(result(reversed, { ...evidence, retained: reversed.map(p => p.index) }), input, signal));
});

test("abort is immediate even if the provider ignores it or reports after cancellation", async () => {
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const controller = new AbortController();
  const provider = source(async ctx => {
    entered.resolve();
    await late.promise;
    ctx.archiveRange!.report(evidence);
    return records;
  });
  const pending = readActivityRange(provider, input, controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  late.resolve();
});

test("an explicit group check is an isolated, cancelable useSquadron read with an exact scope", async () => {
  const snapshot = createFixtureData().snapshot;
  let response: unknown = snapshot;
  let calls = 0;
  const provider: DataProvider = { async read(name, params, ctx) {
    ++calls;
    assert.equal(name, "useSquadron");
    assert.deepEqual(params, { multisig: input.multisig });
    assert.deepEqual(ctx, { signal, activityGroup: true });
    return response as never;
  } };
  const group = await readActivityGroup(provider, input.multisig, signal);
  assert.deepEqual(group, snapshot);
  assert.notEqual(group, snapshot);
  response = { ...snapshot, multisig: snapshot.members[0]!.key };
  await assert.rejects(readActivityGroup(provider, input.multisig, signal), /different/);
  response = undefined;
  await assert.rejects(readActivityGroup(provider, input.multisig, signal), /incomplete/);
  await assert.rejects(readActivityGroup(provider, input.multisig, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(readActivityGroup(provider, "", signal), /Invalid/);
  assert.equal(calls, 3);
});
