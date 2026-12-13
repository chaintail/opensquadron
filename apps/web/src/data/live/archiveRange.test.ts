import assert from "node:assert/strict";
import { test } from "node:test";
import { accounts } from "@sqds/multisig";
import type { ProposalRangeEvidence } from "@opensquadron/squads";
import { decodeMultisig, proposalPda, transactionPda } from "@opensquadron/squads";
import type { DataReadContext } from "../api/provider.ts";
import { readActivityRange } from "../api/range.ts";
import { context, LIVE_INDEX as highest, LIVE_MULTISIG as multisig, lookupFixture, testSource } from "./testsupport/source.ts";

const input = { multisig, from: String(BigInt(highest) - 2n), to: highest, highest };
const header = proposalPda(multisig, highest);
const body = transactionPda(multisig, highest);
function request(reports: ProposalRangeEvidence[], signal = context().signal): DataReadContext {
  return { signal, archiveRange: { from: input.from, to: input.to, highest, report: proof => reports.push(proof) } };
}

test("high, sparse intervals check every gap and decode only the selected row without a single list", async () => {
  const source = testSource({ proposalIndexPeer: undefined });
  source.denyQueries();
  const rows = await readActivityRange(source.provider, input, context().signal);
  assert.deepEqual(rows.map(row => row.index), [highest]);
  assert.equal(rows[0]!.actions[0]!.kind, "transfer");
  assert.deepEqual(source.verifiedCalls, [
    [multisig], [header, proposalPda(multisig, String(BigInt(highest) - 1n)), proposalPda(multisig, input.from)],
    [multisig, header, body], [multisig],
  ]);
  source.verifiedCalls.length = 0;
  const empty = { ...input, from: "1", to: "500" };
  assert.deepEqual(await readActivityRange(source.provider, empty, context().signal), []);
  assert.deepEqual(source.verifiedCalls.map(keys => keys.length), [1, ...Array(50).fill(10), 1]);
  assert.deepEqual(source.verifiedCalls.slice(1, -1).flat(), Array.from({ length: 500 }, (_, i) => proposalPda(multisig, String(500 - i))));
  // Range evidence must never fill a whole archive or a decision set.
  await assert.rejects(source.provider.read("useProposals", { multisig }, context()));
  await assert.rejects(source.provider.read("useProposals", { multisig }, { ...context(), decisionsOnly: true }));
});

test("ranges reject malformed bounds, mixed contexts and other reads before any RPC", async () => {
  const source = testSource();
  const reports: ProposalRangeEvidence[] = [];
  const ctx = request(reports);
  for (const extra of [
    { history: { beforeIndex: null, report() {} } }, { decisionsOnly: true }, { archiveProgress() {} },
    { batchReview: { first: 1, report() {} } }, { tokenAccounts() {} },
  ]) await assert.rejects(source.provider.read("useProposals", { multisig }, { ...ctx, ...extra }), /on its own/);
  for (const name of ["useOverview", "useSquadron", "useHealth"] as const) {
    await assert.rejects(source.provider.read(name, { multisig }, ctx), /on its own/);
  }
  await assert.rejects(source.provider.read("useProposal", { multisig, index: highest }, ctx), /on its own/);
  for (const bad of [{ from: "0" }, { to: "01" }, { from: "3", to: "2" }, { from: "1", to: "501" },
    { highest: "18446744073709551616" }, { highest: "1" }, { highest: undefined }, { report: undefined }]) {
    const archiveRange = { ...ctx.archiveRange!, ...bad } as NonNullable<DataReadContext["archiveRange"]>;
    await assert.rejects(source.provider.read("useProposals", { multisig }, { ...ctx, archiveRange }));
  }
  assert.equal(source.verifiedCalls.length, 0);
  assert.equal(reports.length, 0);
});

test("no coverage on a changed group, unknown gap, missing payload or failed decode", async () => {
  for (const failure of ["stale", "group", "gap", "missing", "lookup", "mismatch", "wrongHash"]) {
    const source = testSource();
    const reports: ProposalRangeEvidence[] = [];
    const ctx = request(reports);
    if (failure === "stale") ctx.archiveRange!.highest = String(BigInt(highest) + 1n);
    if (failure === "missing") source.store.delete(body);
    if (failure === "lookup") {
      const { template } = lookupFixture();
      const bytes = Buffer.from(template.dataB64, "base64");
      bytes.writeBigUInt64LE(BigInt(highest), 72);
      source.store.set(body, { ...template, address: body, dataB64: bytes.toString("base64") });
    }
    if (failure === "mismatch" || failure === "wrongHash") source[failure]();
    const original = source.rpc.readVerified.bind(source.rpc);
    source.rpc.readVerified = async (...args) => {
      const value = await original(...args);
      if (failure === "gap" && args[0][0] === header) value.read.accounts.pop();
      if (failure === "group" && args[0].includes(body)) {
        const group = source.store.get(multisig)!;
        group.dataB64 = accounts.Multisig.fromArgs({ ...decodeMultisig(group), threshold: 1 }).serialize()[0].toString("base64");
      }
      return value;
    };
    await assert.rejects(source.provider.read("useProposals", { multisig }, ctx), failure);
    assert.deepEqual(reports, [], failure);
  }
});

test("abort while the second source is outstanding never publishes a range, even on a late answer", async () => {
  const source = testSource();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const original = source.rpc.readVerified.bind(source.rpc);
  let observed: AbortSignal | undefined;
  source.rpc.readVerified = async (...args) => {
    const result = await original(...args);
    if (args[0].includes(body)) {
      if (args[1] && "signal" in args[1] && args[1].signal instanceof AbortSignal) observed = args[1].signal;
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  const reports: ProposalRangeEvidence[] = [];
  const pending = source.provider.read("useProposals", { multisig }, request(reports, controller.signal));
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(observed?.aborted, true);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports, []);
  assert.equal(source.verifiedCalls.length, 3);
});
