import assert from "node:assert/strict";
import test from "node:test";
import type { ConfigAction, SquadronSnapshot } from "@opensquadron/contracts";
import sample from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { AGENT_GRANT, grantProblem, readRoles, roleScope, ROLE_UNAVAILABLE, withAgentKeys } from "./agentAuthority.ts";

const snapshot = sample as SquadronSnapshot;
const { multisig } = snapshot;
const key = snapshot.members.find(m => m.kind === "agent")!.key;
const human = snapshot.members.find(m => m.kind === "human")!.key;
const app = "https://app.local.example";
const api = "https://api.local.example";
const scope = roleScope({ network: "mainnet-beta", serverUrl: api }, multisig, app, api);
const signal = new AbortController().signal;
const raw = { key, label: "Squadron assistant", multisig, state: "paused", mode: "rule", provider: "none",
  duties: ["watch"], createdAt: 123, rentLamports: "3000000", proposalsCreated: 3 };
const member = (key: string, vote = false, execute = false): ConfigAction =>
  ({ op: "addMember", newMember: { key, initiate: true, vote, execute } });
const spend = (members: string[]): ConfigAction => ({ op: "addSpendingLimit", members, destinations: [],
  vaultIndex: 0, createKey: human, mint: "SOL", period: "day", amount: "50" });

test("only the Mainnet app or its configured service may be queried for agent identity", async () => {
  assert.equal(scope.origin, api);
  assert.equal(roleScope({ network: "mainnet-beta", serverUrl: app }, multisig, app, api).origin, app);
  const domains = [
    roleScope({ network: "devnet", serverUrl: api }, multisig, app, api),
    roleScope({ network: "mainnet-beta", serverUrl: "" }, multisig, app, api),
    roleScope({ network: "mainnet-beta", serverUrl: "https://custom.local" }, multisig, app, api),
    roleScope({ network: "mainnet-beta", serverUrl: api }, "not-a-key", app, api),
  ];
  for (const entry of domains) {
    const result = await readRoles(entry, signal, () => assert.fail("No service request expected"));
    assert.equal(result.state, "standalone");
  }
});

test("only a structurally valid matching public profile can mark a chain member as a registered agent", async () => {
  const original: SquadronSnapshot = { ...snapshot, members: snapshot.members.map(m => ({ ...m, kind: "human" })) };
  for (const invalid of [{ ...raw, multisig: human }, { ...raw, key: multisig }, { ...raw, mode: "model" }]) {
    const result = await readRoles(scope, signal, async () => Response.json(invalid));
    assert.deepEqual(result, { state: "unavailable", keys: [] });
  }
  const seen: string[] = [];
  const read = await readRoles(scope, signal, async (url, init) => {
    seen.push(url);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return Response.json(raw);
  });
  assert.deepEqual(seen, [api + "/v1/squadrons/" + multisig + "/agent"]);
  assert.deepEqual(read, { state: "checked", keys: [key] });
  assert.deepEqual(withAgentKeys(original, read.keys), snapshot);
  assert.equal(original.members.every(m => m.kind === "human"), true);
  assert.equal((await readRoles({ ...scope, network: "devnet" }, signal)).keys.length, 0);
});

test("previously identified keys remain restricted during a service outage and when disabled", async () => {
  const checked = await readRoles(scope, signal, async () => Response.json(raw));
  assert.deepEqual(checked.keys, [key]);
  for (const [status, code, state] of [[503, "SQUADRON_UNAVAILABLE", "unavailable"], [404, "AGENT_NOT_OFFERED", "standalone"],
    [404, "AGENT_NOT_FOUND", "checked"], [503, "AGENT_UNAVAILABLE", "standalone"]] as const) {
    const read = await readRoles(scope, signal, async () => Response.json({ error: { code } }, { status }));
    assert.deepEqual(read, { state, keys: [key] });
  }
  const off = await readRoles({ ...scope, origin: "" }, signal);
  assert.deepEqual(off, { state: "standalone", keys: [key] });
});

test("an agent may be proposed with Initiate alone, never as voter, executor or direct spender", async () => {
  const blocked = [member(key, true), member(key, false, true), spend([human, key])];
  const current = async () => ({ state: "checked" as const, keys: [key] });
  for (const action of blocked) {
    assert.equal(await grantProblem([member(human), action], [key]), AGENT_GRANT);
    assert.equal(await grantProblem([action], [], current), AGENT_GRANT);
  }
  assert.equal(await grantProblem([member(key), { op: "removeMember", oldMember: key }], [key],
    () => assert.fail("removing power cannot need remote approval")), null);
  assert.equal(await grantProblem([member(human, true), spend([human])], [], current), null);
});

test("registration changes and unavailable profiles block a grant on fresh recheck", async () => {
  let calls = 0;
  const reader = async () => ({ state: "checked" as const, keys: calls++ ? [key] : [] });
  assert.equal(await grantProblem([spend([key])], [], reader), null);
  assert.equal(await grantProblem([spend([key])], [], reader), AGENT_GRANT);
  assert.equal(await grantProblem([spend([human])], [], async () => ({ state: "unavailable", keys: [] })), ROLE_UNAVAILABLE);
  const aborted = AbortSignal.abort();
  await assert.rejects(readRoles(scope, aborted, () => assert.fail("aborted request")), { name: "AbortError" });
});
