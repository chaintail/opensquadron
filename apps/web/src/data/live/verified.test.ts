import assert from "node:assert/strict";
import { test } from "node:test";
import { SolanaRpc } from "@opensquadron/solana";
import { proposalPda } from "@opensquadron/squads";
import { LIVE_MULTISIG } from "./testsupport/source.ts";
import { verified } from "./verified.ts";

const primary = "https://rpc-a.test";
const secondary = "https://solana-rpc.publicnode.com";
const keys = Array.from({ length: 151 }, (_, i) => proposalPda(LIVE_MULTISIG, String(i + 1)));

function pair(mismatch = false) {
  const calls = { primary: [] as number[], secondary: [] as number[] };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)).origin;
    const { method, params: [addresses, options], id } = JSON.parse(String(init?.body));
    assert.equal(method, "getMultipleAccounts");
    assert.ok(url === primary || url === secondary);
    assert.ok(options.minContextSlot === 100 || (mismatch && options.minContextSlot === 111));
    const side = url === primary ? "primary" : "secondary";
    assert.ok(addresses.length <= (side === "primary" ? 100 : 10));
    calls[side].push(addresses.length);
    const value = addresses.map((key: string) =>
      mismatch && side === "secondary" && key === keys[50]
        ? { owner: LIVE_MULTISIG, data: ["AQ==", "base64"], space: 1, lamports: 1, executable: false, rentEpoch: 0 }
        : null);
    return Response.json({ jsonrpc: "2.0", result: { context: { slot: 111 }, value }, id });
  };
  const rpc = new SolanaRpc([primary, secondary], { batchSize: 1, projectionReads: true, fetch });
  return { calls, rpc };
}

for (const count of [51, 151]) {
  test(`verifying ${count} addresses uses each provider's own limit and preserves absence receipts`, async () => {
    const { calls, rpc } = pair();
    const addresses = keys.slice(0, count);
    const result = await verified(rpc, addresses, { minContextSlot: 100 });
    assert.deepEqual(result.accounts, addresses.map(() => null));
    assert.deepEqual(result.read?.accounts.map(row => row.address), addresses);
    assert.equal(result.read?.match, true);
    assert.deepEqual(calls.primary, count === 51 ? [51] : [100, 51]);
    assert.equal(calls.secondary.length, Math.ceil(count / 10));
    assert.equal(calls.secondary.reduce((a,b) => a + b, 0), count);
  });
}

test("a disagreement on the final key of a smaller provider chunk blocks the entire read", async () => {
  const { rpc } = pair(true);
  await assert.rejects(verified(rpc, keys.slice(0, 51), { minContextSlot: 100 }), /did not match/);
});
