import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPeriod, PeriodError } from "../period.ts";
import { createPeriodFixture, providers, type Failure } from "./periodFixture.ts";

const start = 1_728_001_237;

function fixture() {
  const { chain, request } = createPeriodFixture(start + 86401);
  const snapshot = structuredClone(chain.snapshot);
  const check = (index = 0, local = chain.at * 1000, signal = new AbortController().signal) =>
    checkPeriod(providers, snapshot, snapshot.spendingLimits[index]!, signal, request, () => local);
  return { snapshot, chain, request, check };
}

test("each explicit check reads the exact group and limit twice per leg with new genesis and clock evidence", async () => {
  const { snapshot, chain, check } = fixture();
  assert.equal(chain.calls.length, 0);
  chain.skew = 3;
  for (let i = 1; i <= 2; i++) {
    const result = await check();
    assert.deepEqual(result, {
      lastReset: BigInt(start), firstEligible: BigInt(start + 86401), resets: true, capBeforeUse: "1500000000",
      checked: [chain.at, chain.at + 3], expiresAt: chain.at * 1000 + 60_000,
    });
    const keys = [snapshot.multisig, snapshot.spendingLimits[0]!.address];
    assert.equal(chain.calls.length, i * 6);
    for (const leg of [0, 1]) assert.deepEqual(chain.calls.filter(c => c.leg === leg).slice(-3), [
      { leg, method: "getGenesisHash" },
      { leg, method: "getMultipleAccounts", addresses: keys, floor: 100 },
      { leg, method: "getMultipleAccounts", addresses: [...keys, "SysvarC1ock11111111111111111111111111111111"], floor: 110 },
    ]);
  }
});

for (const [period, seconds] of [["day", 86400], ["week", 604800], ["month", 2592000]] as const) {
  test(period + " is anchored, strictly greater, exact and never accumulates", async () => {
    const { chain, snapshot, check } = fixture();
    const amount = "18446744073709551615";
    for (const group of [chain.snapshot, snapshot]) Object.assign(group.spendingLimits[0]!, { period, amount });
    for (const elapsed of [seconds - 1, seconds, seconds + 1, 2 * seconds, 47 * seconds + 86]) {
      chain.at = start + elapsed;
      // Move the device clock in the opposite direction to the entitlement.
      const result = await check(0, (chain.at + (elapsed > seconds ? -20 : 20)) * 1000);
      assert.equal(result.firstEligible, BigInt(start + seconds + 1));
      assert.equal(result.capBeforeUse, elapsed > seconds ? amount : "0");
      assert.equal(result.resets, elapsed > seconds);
    }
    for (const group of [chain.snapshot, snapshot]) group.spendingLimits[0]!.remaining = "11";
    chain.at = start + seconds;
    assert.equal((await check()).capBeforeUse, "11");
    chain.skew = 1;
    await assert.rejects(check(), { reason: "time" });
    chain.at = start + 2 * seconds - 1;
    await assert.rejects(check(), { reason: "time" });
  });
}

test("one-time exhaustion and unexpired raw U64 values survive decades and clock skew", async () => {
  const { chain, snapshot, check } = fixture();
  chain.lastReset = 1n;
  chain.skew = -1;
  const result = await check(1);
  assert.equal(result.firstEligible, null);
  assert.equal(result.resets, false);
  assert.equal(result.capBeforeUse, "0");
  for (const group of [chain.snapshot, snapshot]) group.spendingLimits[1]!.remaining = "18446744073709551614";
  assert.equal((await check(1)).capBeforeUse, "18446744073709551614");
});

for (const [mode, reason] of [
  ["missing", "missing"], ["diverge", "mismatch"], ["updated", "changed"], ["role", "changed"],
  ["mutated", "mismatch"], ["owner", "invalid"], ["pda", "invalid"], ["otherNetwork", "network"],
  ["straddle", "time"], ["noClock", "time"], ["badSlot", "time"], ["oldSlot", "unavailable"],
  ["stale", "stale"], ["failure", "unavailable"],
] as const satisfies readonly (readonly [Failure, PeriodError["reason"]])[]) {
  test("blocks " + mode + " and allows a fresh independent retry", async () => {
    const { chain, check } = fixture();
    chain.mode = mode;
    await assert.rejects(check(), (error: unknown) => {
      assert.ok(error instanceof PeriodError);
      assert.doesNotMatch(error.message, /SECRET|bravo|alpha/);
      assert.equal(error.reason, reason);
      return true;
    });
    chain.mode = "none";
    assert.equal((await check()).capBeforeUse, "1500000000");
  });
}

test("a local alias is immaterial, a changed recipient, spender, currency, scope or vault invalidates the read", async () => {
  const { snapshot, chain, check } = fixture();
  snapshot.members[0]!.label = "Local only";
  assert.equal((await check()).resets, true);
  const row = snapshot.spendingLimits[0]!;
  for (const fields of [{ destinations: [] }, { members: row.members.slice(1) }, { mint: row.members[0]! },
    { vaultIndex: 1 }, { period: "week" }, { amount: "2" }]) {
    snapshot.spendingLimits[0] = Object.assign({ ...row }, fields);
    await assert.rejects(check(), { reason: "changed" });
  }
  snapshot.spendingLimits = [row, row];
  await assert.rejects(check(), { reason: "invalid" });
  snapshot.spendingLimits = [row];
  chain.lastReset = BigInt(chain.at + 1);
  await assert.rejects(check(), { reason: "invalid" });
});

test("no projection on failed freshness or absent second endpoint and no cached fallback", async () => {
  const { snapshot, chain, check, request } = fixture();
  await assert.rejects(checkPeriod({ ...providers, rpcSecondary: null }, snapshot, snapshot.spendingLimits[0]!,
    new AbortController().signal, request), { reason: "pair" });
  assert.equal(chain.calls.length, 0);
  for (const offset of [-60000, 60000, Number.NaN]) {
    await assert.rejects(check(0, chain.at * 1000 + offset), { reason: "stale" });
  }
  chain.skew = 60;
  await assert.rejects(check(), { reason: "stale" });
});

test("cancels an interrupted read without replacing a later result", async () => {
  const { chain, check } = fixture();
  const controller = new AbortController();
  chain.mode = "hold";
  const pending = check(0, chain.at * 1000, controller.signal);
  while (chain.calls.length < 6) await new Promise(resolve => setTimeout(resolve, 2));
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(chain.aborted, 1);
  chain.mode = "none";
  assert.equal((await check()).resets, true);
});
