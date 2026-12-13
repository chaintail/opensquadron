import test from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH, requestVerifiedSignature, sameConnection, SigningNetworkError, verifySigningNetwork } from "./cluster.ts";
import { applyPatch, defaultSettings, endpointPair, primaryEndpoint, proxyEndpoint, PUBLIC_RPC } from "./settings.ts";
import type { Settings } from "./settings.ts";

const main = defaultSettings({ serverUrl: "https://our.proxy.example" });
const dev: Settings = { ...main, network: "devnet", rpcSecondary: "https://devnet.other.example" };
const reason = (code: string) => (e: unknown) => e instanceof SigningNetworkError && e.reason === code;
function reply(init: RequestInit | undefined, hash: unknown, override: Record<string, unknown> = {}): Response {
  const msg = JSON.parse(String(init?.body));
  assert.equal(msg.method, "getGenesisHash");
  assert.deepEqual(msg.params, []);
  assert.equal(init?.credentials, "omit");
  assert.equal(init?.cache, "no-store");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.referrerPolicy, "no-referrer");
  assert.deepEqual(init?.headers, { "content-type": "application/json" });
  return Response.json({ jsonrpc: "2.0", id: msg.id, result: hash, ...override });
}

test("an independent pair must each confirm the complete expected genesis for each signature", async () => {
  for (const settings of [main, dev]) {
    const urls: string[] = [], ids: string[] = [];
    const request: typeof fetch = async (input, init) => {
      urls.push(String(input));
      ids.push(JSON.parse(String(init?.body)).id);
      return reply(init, GENESIS_HASH[settings.network]);
    };
    for (let n = 0; n < 2; n++) {
      const signature = await requestVerifiedSignature(settings, () => true, async () => {
        assert.equal(urls.length, (n + 1) * 2);
        return "signature";
      }, request);
      assert.equal(signature, "signature");
    }
    assert.equal(new Set(urls).size, 2);
    assert.equal(new Set(ids).size, 4);
  }
});

test("a single incorrect endpoint, even both agreeing on a different cluster, prevents wallet launch", async () => {
  for (const signatures of [[GENESIS_HASH.devnet, GENESIS_HASH["mainnet-beta"]], [GENESIS_HASH.devnet, GENESIS_HASH.devnet],
    [GENESIS_HASH["mainnet-beta"], GENESIS_HASH.devnet], [GENESIS_HASH["mainnet-beta"].slice(0, 32), GENESIS_HASH["mainnet-beta"]]]) {
    let wallet = 0;
    await assert.rejects(requestVerifiedSignature(main, () => true, async () => ++wallet,
      async (_, init) => reply(init, signatures.shift())), reason("wrongCluster"));
    assert.equal(wallet, 0);
  }
});

test("malformed RPC data, unauthorized responses, late replies and errors reveal no provider URL", async () => {
  const settings = { ...main, rpcPrimary: "https://private.provider.xyz/path?api-key=secret" };
  for (const fail of [
    async () => { throw new Error(settings.rpcPrimary); },
    async () => new Response("denied", { status: 401 }),
    async () => new Response("not-json"),
    async () => new Response("x".repeat(6000)),
    async () => Response.json({ result: GENESIS_HASH["mainnet-beta"] }),
    async (init?: RequestInit) => reply(init, GENESIS_HASH["mainnet-beta"], { id: "old" }),
    async (init?: RequestInit) => reply(init, GENESIS_HASH["mainnet-beta"], { error: { code: 0 } }),
    async (init?: RequestInit) => reply(init, null),
  ]) {
    await assert.rejects(verifySigningNetwork(settings, async (_, init) => fail(init)), (error: unknown) =>
      reason("unavailable")(error) && !String(error).includes("secret"));
  }
});

test("old wallet callbacks stop before verification, after network checks, or after a wallet changes", async () => {
  const request: typeof fetch = async (_, init) => reply(init, GENESIS_HASH["mainnet-beta"]);
  for (const failAt of [1, 2, 3]) {
    let checks = 0, wallet = 0;
    await assert.rejects(requestVerifiedSignature(main, () => ++checks !== failAt, async () => ++wallet, request), reason("session"));
    assert.equal(wallet, failAt === 3 ? 1 : 0);
  }
  assert.equal(sameConnection(main, { ...main, theme: "day" }), true);
  assert.equal(sameConnection(main, { ...main, rpcSecondary: "https://new.example" }), false);
  assert.equal(sameConnection(main, { ...main, network: "devnet" }), false);
});

test("Devnet cannot inherit hosted Mainnet RPCs after switching", async () => {
  const changed = applyPatch({ ...main, rpcPrimary: "https://private.rpc.xyz", rpcSecondary: "https://rpc.other.org" }, { network: "devnet" });
  assert.ok(changed.ok);
  assert.equal(changed.settings.rpcPrimary, null);
  assert.equal(changed.settings.rpcSecondary, null);
  assert.equal(proxyEndpoint(changed.settings), null);
  assert.equal(primaryEndpoint(changed.settings), PUBLIC_RPC.devnet);
  assert.equal(endpointPair(changed.settings).ok, false);
  await assert.rejects(verifySigningNetwork(changed.settings, async () => { throw new Error("unexpected request"); }), reason("providers"));
  assert.equal(endpointPair(dev).ok, true);
  assert.equal(endpointPair({ ...dev, rpcPrimary: "https://rpc.custom.xyz", rpcSecondary: null }).ok, true);
});
