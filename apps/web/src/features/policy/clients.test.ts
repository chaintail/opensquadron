import { test } from "node:test";
import assert from "node:assert/strict";
import type { Policy } from "@opensquadron/contracts/agentic";
import { PolicyProblem, PolicyUnavailable } from "./client.ts";
import { serverClient } from "./serverClient.ts";
import { DEFAULT_POLICY } from "./model.ts";

const M = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const policy: Policy = { ...DEFAULT_POLICY, version: 2, hash: "a".repeat(64), signedBy: M, sig: "1".repeat(64) };

for (const [path, method, wrongCode] of [["policy", "read", "AGENT_NOT_FOUND"], ["agent", "agentReads", "POLICY_NOT_FOUND"]] as const) {
  test(`${path} distinguishes an unavailable server from a missing record`, async () => {
    for (const code of ["AGENT_NOT_OFFERED", wrongCode, "UNKNOWN", undefined]) {
      const body = code ? { error: { code } } : undefined;
      const f = fake({ [`GET https://s.example/v1/squadrons/${M}/${path}`]: { status: 404, body } });
      await assert.rejects(serverClient("https://s.example", f.fetcher)[method](M), (error: unknown) =>
        error instanceof PolicyUnavailable && error.notOffered === (code === "AGENT_NOT_OFFERED"),
      );
    }
  });
}

type Call = { url: string; init?: RequestInit | undefined };
function fake(answers: Record<string, { status: number; body?: unknown }>): { fetcher: (url: string, init?: RequestInit) => Promise<Response>; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetcher: async (url, init) => {
      calls.push({ url, init });
      const a = answers[`${init?.method ?? "GET"} ${url}`] ?? { status: 500 };
      return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
    },
  };
}

test("the server client reads the policy, and 404 POLICY_NOT_FOUND is no policy", async () => {
  const f = fake({ [`GET https://s.example/v1/squadrons/${M}/policy`]: { status: 200, body: policy } });
  assert.deepEqual(await serverClient("https://s.example", f.fetcher).read(M), policy);
  const none = fake({ [`GET https://s.example/v1/squadrons/${M}/policy`]: { status: 404, body: { error: { code: "POLICY_NOT_FOUND" } } } });
  assert.equal(await serverClient("https://s.example", none.fetcher).read(M), null);
  const broken = fake({});
  await assert.rejects(serverClient("https://s.example", broken.fetcher).read(M), /confirm the policy request/);
});

test("PUT uses an explicit member fetcher with no ambient credentials and checks the entire echo", async () => {
  const url = "PUT https://s.example/v1/squadrons/" + M + "/policy";
  const privateFetch = fake({ [url]: { status: 200, body: policy } });
  const publicFetch = fake({});
  const host = serverClient("https://s.example", publicFetch.fetcher);
  await host.write(M, policy, privateFetch.fetcher);
  const call = privateFetch.calls[0]!;
  assert.equal(call.init?.credentials, "omit");
  assert.equal(call.init?.cache, "no-store");
  assert.equal(call.init?.redirect, "error");
  assert.deepEqual(JSON.parse(String(call.init?.body)), policy);
  await assert.rejects(host.write(M, policy, undefined!), /Sign in/);
  assert.equal(publicFetch.calls.length, 0);
  for (const body of [{ ...policy, hash: "a".repeat(64), version: 3 }, { ...policy, extra: "unexpected" }, null]) {
    const changed = fake({ [url]: { status: 200, body } });
    await assert.rejects(host.write(M, policy, changed.fetcher), (e: unknown) => e instanceof PolicyProblem && e.uncertain);
  }
  const refused = fake({ [url]: { status: 403 } });
  await assert.rejects(host.write(M, policy, refused.fetcher), /voting member/);
});

test("unsafe hosts, paths, account keys and aborted requests never receive any requests", async () => {
  const f = fake({});
  for (const url of ["", "http://s.example", "https://foo@host.example", "https://s.example/x", "https://s.example?key=value"]) {
    await assert.rejects(serverClient(url, f.fetcher).read(M), /No server/);
    await assert.rejects(serverClient(url, f.fetcher).write(M, policy, f.fetcher));
  }
  const host = serverClient("https://s.example", f.fetcher);
  const c = new AbortController();
  c.abort();
  await assert.rejects(host.read(M, c.signal));
  await assert.rejects(host.runHash(M, "../private", f.fetcher));
  await assert.rejects(host.read("../private"));
  assert.equal(f.calls.length, 0);
});

test("only a member grant can fetch an agent run, and the run and squadron must match", async () => {
  const base = "https://s.example/v1/squadrons/" + M;
  const m = { multisig: M, key: M, label: "Local", state: "active", duties: ["watch"], mode: "rule", provider: "none",
    lastRunId: "r1", proposalsCreated: 0, rentLamports: "0", createdAt: 1 };
  const f = fake({ ["GET " + base + "/agent"]: { status: 200, body: m } });
  const host = serverClient("https://s.example", f.fetcher);
  assert.deepEqual(await host.agentReads(M), { key: M, lastRunId: "r1" });
  await assert.rejects(host.runHash(M, "r1", undefined!));
  assert.equal(f.calls.length, 1);
  assert.equal(new Headers(f.calls[0]?.init?.headers).has("Authorization"), false);
  const run = { runId: "r1", multisig: M, trigger: "schedule", at: 1, policyHash: "b".repeat(64), inputsHash: "a".repeat(64),
    inputs: [], evaluations: [], options: [], status: "advised" };
  const member = (body: unknown) => fake({ ["GET " + base + "/agent/runs/r1"]: { status: 200, body } }).fetcher;
  assert.equal(await host.runHash(M, "r1", member(run)), run.policyHash);
  await assert.rejects(host.runHash(M, "r1", member({ ...run, runId: "r2" })));
  await assert.rejects(host.runHash(M, "r1", member({ ...run, multisig: "1".repeat(32) })));
});

const waiting = {
  policyHash: policy.hash, version: policy.version, state: "waitingForSignatures", threshold: 2, validSignatures: 1,
  remainingSignatures: 1, signers: [policy.signedBy], signedBy: policy.signedBy, storedAt: 1, expiresAt: 2, message: "Waiting",
};

test("pending is a distinct public endpoint with bound version, owner and count checks", async () => {
  const url = "GET https://s.example/v1/squadrons/" + M + "/policy/pending";
  const read = (body: unknown, status = 200) => serverClient("https://s.example", fake({ [url]: { status, body } }).fetcher).pending(M);
  assert.equal((await read({ policy, approval: waiting }))?.policy.hash, policy.hash);
  for (const overrides of [{ policyHash: "1".repeat(64) }, { version: 4 }, { signedBy: "1".repeat(32) }, { signers: [] },
    { signers: [M, M], validSignatures: 2 }, { expiresAt: 1 }, { remainingSignatures: 2 }, { state: "approved" }]) {
    await assert.rejects(read({ policy, approval: { ...waiting, ...overrides } }));
  }
  assert.equal(await read({ error: { code: "PENDING_POLICY_NOT_FOUND" } }, 404), null);
  await assert.rejects(read({ error: { code: "POLICY_NOT_FOUND" } }, 404), PolicyUnavailable);
});

test("co-signing posts only the hash and signature, never an editable body", async () => {
  const url = "POST https://s.example/v1/squadrons/" + M + "/policy/signatures";
  const host = serverClient("https://s.example", fake({}).fetcher);
  const answer = fake({ [url]: { status: 201, body: waiting } });
  const result = await host.endorse(M, policy, answer.fetcher);
  assert.equal(result.state, "waitingForSignatures");
  const { signedBy, sig, hash } = policy;
  assert.deepEqual(JSON.parse(String(answer.calls[0]?.init?.body)), { signedBy, sig, hash });
  for (const body of [{ ...waiting, signers: ["1".repeat(32)] }, { ...waiting, policyHash: "b".repeat(64) }]) {
    await assert.rejects(host.endorse(M, policy, fake({ [url]: { status: 201, body } }).fetcher));
  }
});
