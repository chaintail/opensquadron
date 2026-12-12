import { test } from "node:test";
import assert from "node:assert/strict";
import type { Policy } from "@opensquadron/contracts/agentic";
import { PolicyUnavailable } from "./client.ts";
import { serverClient } from "./serverClient.ts";
import { createFixtureClient } from "./fixtureClient.ts";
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
  await assert.rejects(serverClient("https://s.example", broken.fetcher).read(M), /Server answered 500/);
});

test("the server client puts the signed policy with the member session and no key", async () => {
  const f = fake({ [`PUT https://s.example/v1/squadrons/${M}/policy`]: { status: 200, body: policy } });
  await serverClient("https://s.example", f.fetcher).write(M, policy);
  const call = f.calls[0]!;
  assert.equal(call.init?.credentials, "include");
  assert.deepEqual(JSON.parse(String(call.init?.body)), policy);
  const refused = fake({ [`PUT https://s.example/v1/squadrons/${M}/policy`]: { status: 403 } });
  await assert.rejects(serverClient("https://s.example", refused.fetcher).write(M, policy), /Server answered 403/);
});

test("with no server set, nothing is called", async () => {
  const f = fake({});
  await assert.rejects(serverClient("", f.fetcher).read(M), /No server is set/);
  assert.equal(f.calls.length, 0);
});

test("the agent's policy is the hash of its last run", async () => {
  const base = `https://s.example/v1/squadrons/${M}`;
  const f = fake({
    [`GET ${base}/agent`]: { status: 200, body: { lastRunId: "r1" } },
    [`GET ${base}/agent/runs/r1`]: { status: 200, body: { policyHash: "b".repeat(64) } },
  });
  assert.deepEqual(await serverClient("https://s.example", f.fetcher).agentReads(M), { hash: "b".repeat(64) });
  const never = fake({ [`GET ${base}/agent`]: { status: 200, body: {} } });
  assert.equal(await serverClient("https://s.example", never.fetcher).agentReads(M), null);
  const noAgent = fake({ [`GET ${base}/agent`]: { status: 404, body: { error: { code: "AGENT_NOT_FOUND" } } } });
  assert.equal(await serverClient("https://s.example", noAgent.fetcher).agentReads(M), null);
});

test("the local client keeps a policy across reads and refuses a version that does not rise", async () => {
  const store = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
  };
  const c = createFixtureClient();
  assert.equal(await c.read(M), null);
  await c.write(M, policy);
  assert.deepEqual(await createFixtureClient().read(M), policy); // a new page reads what the last one wrote
  await assert.rejects(c.write(M, policy), /VERSION_NOT_RISING/);
  await c.write(M, { ...policy, version: 3 });
  assert.equal((await c.read(M))?.version, 3);
  delete (globalThis as unknown as { window?: unknown }).window;
});
