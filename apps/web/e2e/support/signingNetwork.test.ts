import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { installSigningNetwork } from "./signingNetwork.ts";

// A reload replaces window.fetch, but the harness keeps the same stored endpoint pair.
function fixture(initial = "{}") {
  let settings = initial;
  const localStorage = {
    getItem: () => settings,
    setItem: (_: string, value: string) => { settings = value; },
  };
  function load() {
    const window = { fetch: async () => { throw new Error("Unexpected external request"); } } as unknown as Window;
    runInNewContext(`(${installSigningNetwork.toString()})()`, { window, localStorage, Request, Response });
    return window.fetch;
  }
  return { load, read: () => JSON.parse(settings) };
}

test("a fixture reload still answers both cluster probes locally", async () => {
  const page = fixture('{"theme":"dark"}');
  for (let i = 0; i < 2; i++) {
    const rpc = page.load();
    const { rpcPrimary, rpcSecondary, theme } = page.read();
    assert.equal(theme, "dark");
    for (const endpoint of [rpcPrimary, rpcSecondary]) {
      const result = await rpc(endpoint, { method: "POST", body: JSON.stringify({ id: 123, method: "getGenesisHash" }) });
      assert.equal((await result.json()).id, 123);
      await assert.rejects(rpc(endpoint, { method: "POST", body: '{"method":"sendTransaction"}' }), /Unexpected fixture RPC/);
    }
  }
});

test("the fixture responder never supplies a network for a custom or partial pair", async () => {
  for (const settings of [{ rpcPrimary: "https://private.example" }, { rpcSecondary: "https://test-vault-b.invalid" },
    { rpcPrimary: "https://test-vault-a.invalid", rpcSecondary: "https://custom.example" }]) {
    const page = fixture(JSON.stringify(settings));
    const rpc = page.load();
    assert.deepEqual(page.read(), settings);
    await assert.rejects(rpc("https://test-vault-a.invalid"), /Unexpected external request/);
  }
});
