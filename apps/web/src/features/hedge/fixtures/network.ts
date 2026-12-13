/** Node tests only. Use the same paired genesis checks as the browser against two isolated providers. */
import assert from "node:assert/strict";
import { beforeEach } from "node:test";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { defaultSettings } from "../../../app/settings.ts";

export const settings = {
  ...defaultSettings({ serverUrl: "" }),
  rpcPrimary: "https://test-vault-a.invalid", rpcSecondary: "https://test-vault-b.invalid",
};
export const providers = { checks: 0, wrongAt: Infinity, unavailable: false };

beforeEach(t => {
  assert.ok("mock" in t);
  Object.assign(providers, { checks: 0, wrongAt: Infinity, unavailable: false });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    assert.equal(method, "getGenesisHash");
    assert.ok(url === settings.rpcPrimary || url === settings.rpcSecondary);
    const secondary = url === settings.rpcSecondary;
    if (secondary && providers.unavailable) throw new Error("offline");
    const network = secondary && ++providers.checks >= providers.wrongAt ? "devnet" : "mainnet-beta";
    return Response.json({ jsonrpc: "2.0", id, result: GENESIS_HASH[network] });
  });
});
