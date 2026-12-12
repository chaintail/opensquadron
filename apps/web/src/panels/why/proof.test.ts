import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { inspectAgentProposal, verifyRunProposal } from "./proof.ts";
import { chain } from "./tests/chain.ts";

for (const mode of ["direct", "alt", "buffer", "both"] as const) {
  test("proposal and run independently prove equivalent " + mode + " creation", async () => {
    const { scope, run, view, counter, tx } = await chain(undefined, mode);
    const expected = { ok: true, runId: run.runId, index: view.index, signature: run.proposal!.sig, creator: view.creator, slot: tx.slot };
    assert.deepEqual(await verifyRunProposal({ ...scope, run }), expected);
    assert.equal(counter.history, 0);
    assert.equal(counter.transactions, 2);
    assert.equal(view.memo, undefined);
    const result = await inspectAgentProposal({ ...scope, proposal: view, readRun: async runId => runId === run.runId ? run : null });
    assert.deepEqual(result, { ...expected, record: run });
    assert.equal(counter.history, 2);
    assert.equal(counter.transactions, 4);
  });
}

type Fixture = Awaited<ReturnType<typeof chain>>;
const mutations: Record<string, (f: Fixture) => void> = {
  "same registrable domain": f => { f.scope.settings.rpcSecondary = f.scope.settings.rpcPrimary; },
  "wrong genesis": f => { f.options.genesis = "devnet"; },
  "stale clock": f => { f.options.now -= 151_000; },
  "future clock": f => { f.options.now += 152_000; },
  "agent not enrolled": f => { f.agent.state = "notMember"; },
  "wrong registration": f => { f.agent.key = f.scope.wallet; },
  "nonmember": f => { f.options.members = false; },
  "missing initiate permission": f => { f.options.mask = 0; },
  "agent can approve": f => { f.options.mask = 3; },
  "agent can execute": f => { f.options.mask = 5; },
  "account from another program": f => { f.options.owner = f.scope.wallet; },
  "unregistered creator": f => { f.options.creator = PublicKey.default; },
  "failed creation": f => { f.tx.meta!.err = "failed"; },
  "unsigned metadata": f => { f.tx.meta = null; },
  "wrong signature": f => { f.tx.transaction.signatures = ["1".repeat(64)]; },
  "extra signer": f => { f.tx.transaction.signatures.push("1".repeat(64)); },
  "different fee payer": f => { f.tx.transaction.message.accountKeys[0] = f.scope.wallet; },
  "creation PDA mismatch": f => { f.tx.transaction.message.instructions[2]!.accounts[1] = 0; },
  "proposal PDA mismatch": f => { f.tx.transaction.message.instructions[3]!.accounts[1] = 0; },
  "extra instruction": f => { f.tx.transaction.message.instructions.push(f.tx.transaction.message.instructions[3]!); },
  "nested memo alone": f => { f.tx.transaction.message.instructions.splice(2, 1); },
  "another run memo": f => { f.view.memo = "agent:other"; },
  "wrong displayed index": f => { f.view.index = "7"; },
  "wrong displayed transaction": f => { f.view.innerMessageB64 = "AA=="; },
  "wrong displayed transaction hash": f => { f.view.read.accounts[2]!.dataHash = "a".repeat(64); },
  "wrong displayed read": f => { f.view.read.match = false; },
};

for (const [label, mutate] of Object.entries(mutations)) {
  test(label + " cannot disclose a record", async () => {
    const fixture = await chain();
    mutate(fixture);
    let reads = 0;
    const result = await inspectAgentProposal({
      ...fixture.scope, proposal: fixture.view, readRun: async () => { reads++; return fixture.run; },
    });
    assert.equal(result.ok, false);
    assert.equal(reads, 0);
  });
}

const changes: Record<string, (f: Fixture) => void> = {
  "a different run": f => { f.run.runId = "other"; },
  "a different squadron": f => { f.run.multisig = f.scope.wallet; },
  "an incorrect claimed index": f => { f.run.proposal!.index = "1"; },
  "a different creation signature": f => { f.run.proposal!.sig = "1".repeat(64); },
  "an advisory record": f => { f.run.status = "advised"; },
  "an ambiguous choice": f => { f.run.options.push(f.chosen); },
  "uncommitted input changes": f => { f.run.inputs[0]!.value = "1000"; },
  "a different memo": f => { f.chosen.plan.memo = "agent:other"; },
  "a different vault": f => { f.chosen.plan.vaultIndex = 0; },
  "extra signers": f => { f.chosen.plan.ephemeralSigners = 1; },
  "changed instruction data": f => { f.chosen.plan.instructions[0]!.dataB64 = "AAAA"; },
  "changed recipient": f => { f.chosen.plan.instructions[0]!.keys[1]!.pubkey = f.scope.wallet; },
  "changed recipient permission": f => { f.chosen.plan.instructions[0]!.keys[1]!.isWritable = false; },
  "changed program": f => { f.chosen.plan.instructions[0]!.programId = f.scope.wallet; },
  "a different lookup entry": f => { f.tableData[57] = 88; },
  "an undeclared table": f => { f.chosen.plan.lookupTables = []; },
};

for (const [label, change] of Object.entries(changes)) {
  test(label + " cannot be linked to the vault message", async () => {
    const fixture = await chain(undefined, "alt");
    change(fixture);
    const { scope, run, view } = fixture;
    assert.equal((await verifyRunProposal({ ...scope, run })).ok, false);
    assert.equal((await inspectAgentProposal({ ...scope, proposal: view, readRun: async () => run })).ok, false);
  });
}

test("buffer transaction must name the agent’s actual transaction buffer", async () => {
  const { scope, tx, run } = await chain(undefined, "buffer");
  tx.transaction.message.instructions[2]!.accounts[5] = 0;
  assert.equal((await verifyRunProposal({ ...scope, run })).ok, false);
});

test("membership must survive the authenticated read", async () => {
  const { scope, options, run, view } = await chain();
  const result = await inspectAgentProposal({
    ...scope, proposal: view, readRun: async () => { options.members = false; return run; },
  });
  assert.deepEqual(result, { ok: false, reason: "membership" });
});

test("account dismissal while reading cannot release evidence", async () => {
  const { scope, run, view } = await chain();
  const controller = new AbortController();
  const result = await inspectAgentProposal({
    ...scope, proposal: view, signal: controller.signal, readRun: async () => { controller.abort(); return run; },
  });
  assert.deepEqual(result, { ok: false, reason: "unavailable" });
});

test("a paused agent with a historical proposal still has verifiable evidence", async () => {
  const { scope, run } = await chain();
  scope.agent.state = "paused";
  assert.equal((await verifyRunProposal({ ...scope, run })).ok, true);
});

test("no proposal is a distinct result with no chain request", async () => {
  const { scope, run, counter } = await chain();
  delete run.proposal;
  run.status = "advised";
  assert.deepEqual(await verifyRunProposal({ ...scope, run }), { ok: false, reason: "noProposal" });
  assert.equal(counter.requests, 0);
});
