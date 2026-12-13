import { test } from "node:test";
import assert from "node:assert/strict";
import { EndpointUnavailableError, RateLimitedError } from "@opensquadron/solana";
import { LiveDataError, MarketNotConfiguredError } from "../data/live/errors.ts";
import { errorMessage, isRpcFailure, rateLimit, readErrorLine, readFailure, readWait, rereadDelay, retryRead, retryReadDelay, rpcMessage } from "./readError.ts";

const NOW = 1_800_000_000_000;
const rpcLimit = (seconds?: number) => new RateLimitedError("rpc.example", seconds === undefined ? undefined : seconds * 1000, "RATE_LIMITED", NOW);
const wrapped = (seconds?: number) => new EndpointUnavailableError("RPC endpoints unavailable", { cause: rpcLimit(seconds) });
const serverLimit = (seconds: number) => Object.assign(new LiveDataError("RATE_LIMITED", "Server read failed (429)"), { retryAt: NOW + seconds * 1000 });
const FALLBACK = "Could not read members from either endpoint.";

test("rate-limited reads explain the exact wait and where to configure a personal RPC", () => {
  const hint = " You can use your own RPC in Settings under Endpoints.";
  assert.equal(readErrorLine(wrapped(12), FALLBACK, true, NOW), "The RPC endpoint is busy. Retrying in 12 seconds.");
  assert.equal(readErrorLine(wrapped(12), FALLBACK, false, NOW), "The RPC endpoint is busy. Try again in 12 seconds." + hint);
  assert.equal(readErrorLine(wrapped(12), FALLBACK, false, NOW + 11_500), "The RPC endpoint is busy. Try again in 1 second." + hint);
  assert.equal(readErrorLine(wrapped(12), FALLBACK, false, NOW + 12_000), "The RPC endpoint is busy. Try again now." + hint);
  assert.equal(readErrorLine(wrapped(12), FALLBACK, true, NOW + 12_000), "The RPC endpoint is busy. Retrying now.");
  assert.equal(readErrorLine(wrapped(), FALLBACK, false, NOW), "The RPC endpoint is busy. Try again in a few seconds." + hint);
  assert.equal(readErrorLine(serverLimit(30), "Could not read the market.", false, NOW), "The server is busy. Try again in 30 seconds.");
});

test("other causes keep the screen's own line", () => {
  assert.equal(readErrorLine(new EndpointUnavailableError("RPC endpoints unavailable"), FALLBACK), FALLBACK);
  assert.equal(readErrorLine(new LiveDataError("UNAVAILABLE", "Market read failed (503)"), FALLBACK), FALLBACK);
  assert.equal(readErrorLine(null, FALLBACK), FALLBACK);
  assert.equal(rateLimit(new Error("x", { cause: new Error("y", { cause: rpcLimit(3) }) }))?.source, "rpc");
});

test("raw transport text never reaches a person", () => {
  assert.equal(rpcMessage(wrapped(12), NOW), "The RPC endpoint is busy. Try again in 12 seconds.");
  assert.equal(rpcMessage(rpcLimit(5), NOW), "The RPC endpoint is busy. Try again in 5 seconds.");
  assert.equal(errorMessage(new EndpointUnavailableError("RPC endpoints unavailable")), "Could not reach either RPC endpoint.");
  assert.equal(errorMessage(new Error("RPC HTTP 503")), "The RPC endpoint answered HTTP 503.");
  assert.equal(errorMessage(new Error("Transaction failed: custom program error")), "Transaction failed: custom program error");
  assert.equal(errorMessage("plain"), "plain");
  for (const error of [wrapped(12), wrapped(), new EndpointUnavailableError("RPC endpoints unavailable"), new Error("RPC HTTP 429")]) {
    assert.doesNotMatch(errorMessage(error), /RPC endpoints unavailable|RPC HTTP|RPC rate limited/);
  }
});

test("an RPC failure is told apart from a venue failure", () => {
  assert.equal(isRpcFailure(new Error("Percolator read failed", { cause: new EndpointUnavailableError("RPC endpoints unavailable") })), true);
  assert.equal(isRpcFailure(wrapped(3)), true);
  assert.equal(isRpcFailure(new Error("Phoenix market account is invalid")), false);
});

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

test("readFailure shows a scheduled rate-limit retry as a failure with its wait", () => {
  const limited = wrapped(5);
  assert.deepEqual(readFailure({ isError: false, error: null, failureReason: limited, fetchStatus: "fetching" }), { failed: true, retrying: true, error: limited });
  assert.deepEqual(readFailure({ isError: false, error: null, failureReason: new Error("x"), fetchStatus: "fetching" }), { failed: false, retrying: false, error: null });
  assert.deepEqual(readFailure({ isError: true, error: limited, failureReason: limited, fetchStatus: "idle" }), { failed: true, retrying: false, error: limited });
  assert.deepEqual(readFailure({ isError: false, error: null, failureReason: null, fetchStatus: "idle" }), { failed: false, retrying: false, error: null });
});

test("readWait also shows any failed read that waits for its retry with nothing to show", () => {
  const failed = new Error("x");
  assert.deepEqual(readWait({ isError: false, error: null, failureReason: failed, fetchStatus: "fetching" }), { failed: true, retrying: true, error: failed });
  assert.deepEqual(readWait({ isError: false, error: null, failureReason: failed, fetchStatus: "fetching", data: {} }), { failed: false, retrying: false, error: null });
  assert.deepEqual(readWait({ isError: false, error: null, failureReason: null, fetchStatus: "fetching" }), { failed: false, retrying: false, error: null });
  assert.deepEqual(readWait({ isError: true, error: failed, failureReason: failed, fetchStatus: "idle" }), { failed: true, retrying: false, error: failed });
});

test("rereadDelay: a failed idle read is read again a bounded number of times", () => {
  const q = (status: string, fetchStatus: string, errorUpdateCount: number, error: unknown = new Error("x")) => ({ state: { status, fetchStatus, errorUpdateCount, error } });
  assert.equal(rereadDelay(q("error", "idle", 1)), 8_000);
  assert.equal(rereadDelay(q("error", "idle", 3)), 8_000);
  assert.equal(rereadDelay(q("error", "idle", 4)), false);
  assert.equal(rereadDelay(q("error", "fetching", 1)), false);
  assert.equal(rereadDelay(q("success", "idle", 1)), false);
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
