import assert from "node:assert/strict";
import test from "node:test";
import type { Policy } from "@opensquadron/contracts/agentic";
import { preparePolicy } from "@opensquadron/policy";
import type { Settings } from "../../app/settings.ts";
import { base58Encode, DEFAULT_POLICY, signedPolicy } from "../policy/model.ts";
import { fixture, ENDPOINTS } from "./e2e/fixture.ts";
import { loadQuote } from "./quote.ts";
import { checkSwapPolicy, policyIdentity, swapPolicy } from "./policy.ts";

test("a verified policy is pinned through absence, invalidation, outages, new versions and server removal", async t => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
  const key = base58Encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const f = fixture(false, key);
  const quote = await loadQuote(f.rpc, f.input, f.client);
  const settings: Settings = { version: 1, rpcPrimary: ENDPOINTS[0]!, rpcSecondary: ENDPOINTS[1]!, serverUrl: "",
    network: "mainnet-beta", explorer: "solscan" };
  const remote = { ...settings, serverUrl: "https://policy.example" };
  let record: Policy | null = null;
  const sign = async (version: number, allowedPrograms?: string[]) => {
    const body = { ...DEFAULT_POLICY, version, ...(allowedPrograms ? { allowedPrograms } : {}) };
    const { hash, message } = await preparePolicy(f.multisig, body);
    const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message));
    return signedPolicy(body, hash, key, new Uint8Array(signature));
  };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const missing = (code: string) => Response.json({ error: { code } }, { status: 404 });
  let unavailable = false;
  globalThis.fetch = async input => {
    if (unavailable) throw new Error("Unavailable test server.");
    const suffix = String(input).split(f.multisig)[1];
    if (suffix === "/policy") return record ? Response.json(record) : missing("POLICY_NOT_FOUND");
    if (suffix === "/policy/pending") return missing("PENDING_POLICY_NOT_FOUND");
    assert.equal(suffix, "/agent");
    return missing("AGENT_NOT_FOUND");
  };
  assert.equal(await swapPolicy(settings, quote), null);
  assert.equal(await swapPolicy(remote, quote), null);
  const active = await sign(1);
  record = active;
  const pin = policyIdentity(await swapPolicy(remote, quote));
  assert.equal(pin, "1/" + active.hash);
  await checkSwapPolicy(remote, quote, pin);
  await assert.rejects(() => checkSwapPolicy(remote, quote, null), /changed/);
  unavailable = true;
  await assert.rejects(() => checkSwapPolicy(remote, quote, pin), /could not be verified/);
  unavailable = false;
  record = { ...active, maxPoolImpactBps: active.maxPoolImpactBps + 1 };
  await assert.rejects(() => checkSwapPolicy(remote, quote, pin), /could not be verified/);
  record = null;
  await assert.rejects(() => checkSwapPolicy(remote, quote, pin), /could not be verified/);
  await assert.rejects(() => checkSwapPolicy(settings, quote, null), /Reconnect/);
  record = await sign(2);
  await assert.rejects(() => checkSwapPolicy(remote, quote, pin), /changed/);
  record = await sign(3, [quote.built.plan.instructions[0]!.programId]);
  await assert.rejects(() => swapPolicy(remote, quote), /outside/);
  assert.equal(f.state.sent, 0);
});
