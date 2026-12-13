import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProposalView } from "@opensquadron/contracts";
import type { ProposalRangeEvidence } from "@opensquadron/squads";
import { createFixtureData, FIXTURE_MULTISIG } from "../fixture/index.ts";
import type { DataProvider, DataReadContext } from "./provider.ts";
import { readActivityRange } from "./range.ts";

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

