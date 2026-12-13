import { test } from "node:test";
import assert from "node:assert/strict";
import { EndpointUnavailableError, RateLimitedError } from "@opensquadron/solana";
import { LiveDataError, MarketNotConfiguredError } from "../data/live/errors.ts";
import { rereadDelay, retryRead, retryReadDelay } from "./readError.ts";

const NOW = 1_800_000_000_000;
const rpcLimit = (seconds?: number) => new RateLimitedError("rpc.example", seconds === undefined ? undefined : seconds * 1000, "RATE_LIMITED", NOW);
const wrapped = (seconds?: number) => new EndpointUnavailableError("RPC endpoints unavailable", { cause: rpcLimit(seconds) });
const serverLimit = (seconds: number) => Object.assign(new LiveDataError("RATE_LIMITED", "Server read failed (429)"), { retryAt: NOW + seconds * 1000 });

test("query scheduling matches the countdown, respects longer waits and remains bounded", () => {
  assert.equal(retryReadDelay(0, wrapped(5), NOW), 5_000);
  assert.equal(retryReadDelay(0, wrapped(5), NOW + 6_000), 0);
  assert.equal(retryReadDelay(0, serverLimit(20), NOW), 20_000);
  assert.equal(retryRead(1, wrapped(45), NOW), true);
  assert.equal(retryRead(2, wrapped(45), NOW), false);
  assert.equal(retryRead(0, wrapped(9_999_999), NOW), false);
  assert.equal(retryRead(0, wrapped(Infinity), NOW), false);
  assert.equal(retryRead(0, new Error("x"), NOW), true);
  assert.equal(retryReadDelay(0, new Error("x")), 1_000);
  assert.equal(retryReadDelay(1, new Error("x")), 2_000);
});

test("known absent market data skips automatic retries while temporary interruptions recover", () => {
  const absent = new MarketNotConfiguredError();
  const transient = new LiveDataError("UNAVAILABLE", "Market read failed (503)");
  const state = { status: "error", fetchStatus: "idle", errorUpdateCount: 1 };
  assert.equal(retryRead(0, absent), false);
  assert.equal(rereadDelay({ state: { ...state, error: absent } }), false);
  assert.equal(retryRead(0, transient), true);
  assert.equal(rereadDelay({ state: { ...state, error: transient } }), 8_000);
  assert.equal(retryRead(0, { code: "PROVIDER_NOT_CONFIGURED" }), true);
});
