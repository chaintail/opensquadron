import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { canonicalJson } from "@opensquadron/contracts/agentic";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import sample from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import note from "@opensquadron/contracts/fixtures/core/v1-3/briefing.json" with { type: "json" };
import { AgentIssue, agentClient, createdProfile, profile, sameDuties, validateBriefing, validateRun } from "./client.ts";
import { balanceLevel, blocker, briefingPath, membershipChange, permission, rent, trigger, words } from "./model.ts";

const squad = snapshot as SquadronSnapshot;
const m = squad.multisig;
const key = squad.members.find(entry => entry.kind === "agent")!.key;
const base = "https://local.example";
const raw = {
  key, label: "Test agent", multisig: m, state: "active", mode: "rule", provider: "none",
  duties: ["watch", "audit"], createdAt: 123, rentLamports: "18104446700000", proposalsCreated: 3,
  policyApproval: { state: "approved", message: "Local", version: 1, policyHash: "a".repeat(64), threshold: 2, remainingSignatures: 0,
    validSignatures: 2, signers: squad.members.slice(0, 2).map(x => x.key) },
};
const agent = profile(raw, m);
const run = { ...sample, multisig: m, inputsHash: createHash("sha256").update(canonicalJson(sample.inputs)).digest("hex") };
const briefing = { ...note, multisig: m };
const signal = new AbortController().signal;
const issue = (expected: string) => (error: unknown) => error instanceof AgentIssue && error.issue === expected;

test("service profile belongs to this squadron and uses an unambiguous mode, key, label and creation time", () => {
  assert.equal(agent.key, key);
  for (const invalid of [{ multisig: key }, { key: m }, { mode: "model" }, { provider: "anthropic" },
    { label: "Hidden\u202e!" }, { label: " " }, { model: "a\u0000b" }, { duties: ["audit", "audit"] },
    { lastRunAt: 9e15 }, { createdAt: 0 }, { policyApproval: { ...raw.policyApproval, signers: [key, key] } }]) {
    assert.throws(() => profile({ ...raw, ...invalid }, m), issue("invalid"));
  }
});

test("a created key must be off-chain, with precisely the proposed initiate bit", () => {
  const member = { key, initiate: true, vote: false, execute: false, kind: "agent" };
  const subject = { agent: { ...raw, state: "notMember" }, addMember: { op: "addMember", newMember: member } };
  assert.equal(createdProfile(subject, m).key, key);
  for (const change of [{ vote: true }, { execute: true }, { initiate: false }, { key: m }]) {
    assert.throws(() => createdProfile({ ...subject, addMember: { ...subject.addMember, newMember: { ...member, ...change } } }, m));
  }
  assert.throws(() => createdProfile({ ...subject, agent: raw }, m));
});

test("current permissions include all spending limits and the configuration authority", () => {
  assert.equal(permission(squad, agent).ok, true);
  assert.equal(blocker(squad, agent), null);
  for (const invalid of [
    { spendingLimits: [{ ...squad.spendingLimits[0]!, members: [key] }] },
    { members: squad.members.map(member => member.key === key ? { ...member, vote: true } : member) },
    { members: squad.members.map(member => member.key === key ? { ...member, execute: true } : member) },
    { configAuthority: key },
  ]) {
    assert.equal(permission({ ...squad, ...invalid }, agent).elevated, true);
    assert.ok(blocker({ ...squad, ...invalid }, agent));
  }
  assert.ok(blocker({ ...squad, threshold: 1 }, agent));
  assert.ok(blocker({ ...squad, members: squad.members.slice(1) }, agent));
  assert.ok(blocker({ ...squad, multisig: key }, agent));
  assert.ok(blocker(squad, { ...agent, approval: { state: "noPolicy" } }));
});

test("a membership request can neither silently approve nor name a protected key", () => {
  const without = { ...squad, members: squad.members.filter(member => member.key !== key) };
  const addition = membershipChange("add", key, without)!;
  assert.equal(addition.alsoApprove, false);
  assert.equal(addition.shown.length, 1);
  const first = addition.shown[0]!;
  assert.ok(first.op === "addMember" && first.newMember.key === key && first.newMember.initiate &&
    !first.newMember.execute && !first.newMember.vote);
  assert.equal(membershipChange("add", key, squad), null);
  assert.equal(membershipChange("add", without.vaults[0]!.address, without), null);
  assert.equal(membershipChange("add", m, without), null);
  assert.equal(membershipChange("add", key, { ...without, configAuthority: m }), null);
  assert.equal(membershipChange("remove", key, squad)?.entered[0]?.op, "removeMember");
});

test("records bind the id, exact input digest, available option, timestamps and output", async () => {
  assert.equal((await validateRun(run, m, run.runId)).inputsHash, run.inputsHash);
  for (const bad of [{ multisig: key }, { at: 9e15 }, { inputsHash: "0".repeat(64) }, { status: "advised" },
    { chosen: { ...run.chosen, id: "mystery" } }, { options: [...run.options, run.options[0]] }, { proposal: undefined },
    { inputs: run.inputs.map(i => ({ ...i, value: "0" })) }]) {
    await assert.rejects(validateRun({ ...run, ...bad }, m), issue("invalid"));
  }
  await assert.rejects(validateRun(run, m, "different"), issue("invalid"));
});

test("briefing row links must agree with their displayed records and never leave the squadron", () => {
  const b = validateBriefing(briefing, m, briefing.id);
  const prefix = "/s/" + m;
  for (const row of [...b.changes, ...b.pending, ...b.breaches, ...b.agent]) {
    assert.ok(briefingPath(prefix, row.link).startsWith(prefix + "/"));
  }
  for (const k of ["pending", "agent", "breaches", "changes"] as const) {
    assert.ok(briefing[k].length);
    for (const row of briefing[k]) assert.throws(() => validateBriefing({
      ...briefing, [k]: [{ ...row, link: { to: "proposal", transactionIndex: "999999" } }],
    }, m), issue("invalid"));
  }
  for (const invalid of [{ multisig: key }, { id: "../a" }, { at: 9e15 }, { previousAt: briefing.at }])
    assert.throws(() => validateBriefing({ ...briefing, ...invalid }, m), issue("invalid"));
});

test("the policy profile read is public, private history requires an explicit grant", async () => {
  let count = 0;
  const client = agentClient(base, m, undefined, async (url, init) => {
    count++;
    assert.equal(url, base + "/v1/squadrons/" + m + "/agent");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.referrerPolicy, "no-referrer");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    return Response.json(raw);
  });
  assert.equal((await client.status(signal))?.key, key);
  await assert.rejects(client.runs(signal), issue("signIn"));
  await assert.rejects(client.briefing("item", signal), issue("signIn"));
  await assert.rejects(client.update(agent, { paused: true }, signal), issue("signIn"));
  assert.equal(count, 1);
});

test("cursor reads cannot change the URL origin or repeat earlier records", async () => {
  let count = 0;
  const client = agentClient(base, m, async url => {
    count++;
    assert.ok(url.startsWith(base + "/v1/squadrons/" + m + "/agent/"));
    return Response.json([run]);
  });
  for (const cursor of ["../", "bad?", "%2e", "#", "\n", "https://bad.invalid/"]) {
    await assert.rejects(client.runs(signal, cursor), issue("invalid"));
    await assert.rejects(client.briefings(signal, cursor), issue("invalid"));
  }
  assert.equal(count, 0);
  await assert.rejects(client.runs(signal, run.runId), issue("invalid"));
  assert.equal((await client.runs(signal))[0]?.runId, run.runId);
});

test("read-only statuses distinguish no key, missing offer, outage, denied membership and throttling", async () => {
  const err = (status: number, code: string) => async () => Response.json({ error: { code } }, { status });
  assert.equal(await agentClient(base, m, undefined, err(404, "AGENT_NOT_FOUND")).status(signal), null);
  for (const [status, code, kind] of [[404, "AGENT_NOT_OFFERED", "notOffered"], [503, "AGENT_UNAVAILABLE", "unconfigured"],
    [503, "SQUADRON_UNAVAILABLE", "rpc"], [403, "ignored", "member"], [429, "ignored", "limited"]] as const)
    await assert.rejects(agentClient(base, m, undefined, err(status, code)).status(signal), issue(kind));
  await assert.rejects(agentClient(base, m, undefined, async () => new Response("{}")).status(signal), issue("invalid"));
});

test("initialization and mutation never overwrite a changed agent, approvals or duties", async () => {
  let writes = 0;
  for (const fields of [{}, { label: "other" }, { createdAt: 456 }, { key: squad.members[0]!.key }, { duties: ["watch"] },
    { policyApproval: { ...raw.policyApproval, policyHash: "b".repeat(64) } }]) {
    const client = agentClient(base, m, async () => { writes++; return Response.json(raw); },
      async () => Response.json({ ...raw, ...fields }));
    await assert.rejects(client.create({ label: "Test" }, signal), issue("changed"));
    if (Object.keys(fields).length) await assert.rejects(client.update(agent, { runNow: true }, signal), issue("changed"));
    await assert.rejects(client.update(agent, { paused: false, runNow: true }, signal), issue("invalid"));
  }
  assert.equal(writes, 0);
});

test("pause needs no public read and accepts no ambiguous service response", async () => {
  const patches: unknown[] = [];
  const client = agentClient(base, m, async (_, init) => {
    patches.push(JSON.parse(String(init?.body)));
    return Response.json({ ...raw, state: "paused" });
  }, async () => { throw new Error("offline"); });
  assert.equal((await client.update(agent, { paused: true }, signal)).state, "paused");
  await client.pauseDuringOutage(signal);
  assert.deepEqual(patches, [{ paused: true }, { paused: true }]);
  for (const response of [async () => Response.json(raw), async () => new Response("ok"), async () => { throw Error("unknown"); }]) {
    await assert.rejects(agentClient(base, m, response).pauseDuringOutage(signal), issue("uncertain"));
  }
});

test("amounts and copy preserve exact precision and handle untrusted trigger names", () => {
  assert.equal(rent("18446744073709551615"), "18446744073.709551615 SOL");
  assert.deepEqual(["3999999","4000000","9999999","10000000"].map(balanceLevel), ["low","watch","watch","ok"]);
  assert.equal(trigger("constructor"), "Agent check");
  assert.equal(trigger("__proto__"), "Agent check");
  assert.equal(trigger("watcher.balance:SOL"), "Balance change");
  assert.equal(words("singleAsset:\u202eSOL"), "Single Asset  SOL");
  assert.equal(sameDuties(["watch", "watch"], ["watch", "audit"]), false);
  assert.equal(sameDuties(["watch", "audit"], ["audit", "watch"]), true);
});

test("a manual check is attributed by its own receipt, including when later status could not be read", async () => {
  const receipt = { state: "recorded", runId: "requested-run", at: 1234, statusRead: "after" };
  const body = { ...raw, lastRunId: receipt.runId, lastRunAt: receipt.at, runReceipt: receipt };
  let calls = 0;
  const make = (response: () => Response) => agentClient(base, m, async () => {
    calls++;
    return response();
  }, async () => Response.json(raw));
  for (const statusRead of ["after", "before"]) {
    const runReceipt = { ...receipt, statusRead };
    const c = make(() => Response.json({ ...body, runReceipt, ...(statusRead === "before" && { policyApproval: undefined }) }));
    const next = await c.update(agent, { runNow: true }, signal);
    assert.deepEqual(next.runReceipt, runReceipt);
  }
  for (const data of [
    { ...body, runReceipt: undefined }, { ...body, lastRunId: "scheduled-run" }, { ...body, lastRunAt: 1222 },
    { ...body, runReceipt: { ...receipt, state: "queued" } }, { ...body, runReceipt: { ...receipt, statusRead: "unknown" } },
    { ...body, key: squad.members[0]!.key },
  ]) await assert.rejects(make(() => Response.json(data)).update(agent, { runNow: true }, signal), issue("runUncertain"));
  const c = make(() => Response.json({ error: { code: "AGENT_RUN_UNCERTAIN" } }, { status: 503 }));
  await assert.rejects(c.update(agent, { runNow: true }, signal), issue("runUncertain"));
  assert.equal(calls, 9);
});
