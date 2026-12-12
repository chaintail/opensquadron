import { test } from "node:test";
import assert from "node:assert/strict";
import type { PoolLiquidity } from "@opensquadron/contracts";
import type { MarketInputs } from "@opensquadron/intel";
import { USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { DEFAULT_POLICY, signedPolicy } from "../policy/model.ts";
import { SOL, USDC } from "../swap/model.ts";
import { sameSigningRisk, signingGate } from "./swapMarket.ts";

const now = 1_796_385_600_000;
const policy = signedPolicy(DEFAULT_POLICY, "a".repeat(64), WSOL_MINT, new Uint8Array(64));
const pool: PoolLiquidity = {
  pool: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", dex: "Orca", baseMint: WSOL_MINT, quoteMint: USDC_MINT,
  reserveUsd: "100000", volume24hUsd: "9000000", source: "coingecko", observedAt: now,
};
function quote(value: string, bps = 50): MarketInputs["prices"][string] {
  const reading = { value, source: "cmc" as const, observedAt: now, stale: false };
  return { ...reading, readings: [reading, { ...reading, source: "coingecko" }],
    disagreement: { bps, marked: bps > 100, limitBps: 100, compared: ["cmc", "coingecko"] } };
}
const inputs: Parameters<typeof signingGate>[0] = {
  action: { kind: "swap", sell: SOL, buy: USDC, sellAmount: "1", minBuyAmount: "99.75", route: "Jupiter via 1DEX" },
  device: { state: "pass", key: "", message: "" }, personal: 100, localOnly: false, policy,
  prices: { SOL: quote("100"), [USDC_MINT]: quote("1") }, pools: [pool], now,
};

test("a verified policy binds the received floor to the price of the exact amount paid", () => {
  const reviewed = signingGate(inputs);
  assert.equal(reviewed.state, "pass");
  assert.ok(sameSigningRisk(reviewed, signingGate(inputs)));
  for (const changed of [
    { prices: {} }, { now: now + 61_000 }, { localOnly: true }, { policy: undefined },
    { action: { ...inputs.action, sellAmount: "1.02" } },
    { action: { ...inputs.action, minBuyAmount: "99.499999" } },
    { prices: { ...inputs.prices, [USDC_MINT]: quote("0.95") } },
    { policy: { ...policy, maxExecutionDiscountBps: 20 } },
  ]) {
    const next = signingGate({ ...inputs, ...changed });
    assert.ok(next.blocked);
    assert.ok(!sameSigningRisk(reviewed, next));
  }
  assert.ok(!sameSigningRisk(reviewed, signingGate({ ...inputs, policy: { ...policy, version: policy.version + 1 } })));
  assert.ok(!sameSigningRisk(reviewed, signingGate({ ...inputs, policy: null })));
});

test("depth, provider and local warnings cannot disappear under a passing refreshed price", () => {
  const reviewed = signingGate(inputs);
  for (const patch of [
    { pools: [] }, { pools: [{ ...pool, reserveUsd: "100" }] },
    { prices: { ...inputs.prices, SOL: quote("100", 101) } },
    { policy: { ...policy, maxProviderSpreadBps: 49 } },
    { policy: { ...policy, maxPoolImpactBps: 9 } },
    { device: { state: "review" as const, key: "changed", message: "Check price" } },
  ]) {
    const warning = signingGate({ ...inputs, ...patch });
    assert.equal(warning.state, "review");
    assert.ok(!sameSigningRisk(reviewed, warning));
    assert.ok(!sameSigningRisk(warning, reviewed));
    assert.ok(sameSigningRisk(warning, signingGate({ ...inputs, ...patch })));
  }
  const local = signingGate({ ...inputs, localOnly: true, policy: null });
  assert.equal(local.state, "pass");
  assert.match(local.message, /No server connected/);
  assert.ok(!sameSigningRisk(local, reviewed));
});
