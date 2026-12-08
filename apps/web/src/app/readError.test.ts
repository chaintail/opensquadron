import { test } from "node:test";
import assert from "node:assert/strict";
import { EndpointUnavailableError, RateLimitedError } from "@opensquadron/solana";
import { LiveDataError } from "../data/live/errors.ts";
import { errorMessage, isRpcFailure, rateLimit, readErrorLine, readFailure, retryReadDelay, rpcMessage } from "./readError.ts";

const NOW = 1_800_000_000_000;
const rpcLimit = (seconds?: number) => new RateLimitedError("rpc.example", seconds === undefined ? undefined : seconds * 1000, "RATE_LIMITED", NOW);
const wrapped = (seconds?: number) => new EndpointUnavailableError("RPC endpoints unavailable", { cause: rpcLimit(seconds) });
const serverLimit = (seconds: number) => Object.assign(new LiveDataError("RATE_LIMITED", "Server read failed (429)"), { retryAt: NOW + seconds * 1000 });
const FALLBACK = "Could not read members from either endpoint.";

test("rate-limit words: retry scheduled, retries spent, unknown wait, wait over", () => {
  assert.equal(readErrorLine(wrapped(12), FALLBACK, true, NOW),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Reading again in a few seconds.");
  assert.equal(readErrorLine(wrapped(12), FALLBACK, false, NOW),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Try again in 12 seconds.");
  assert.equal(readErrorLine(wrapped(1), FALLBACK, false, NOW),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Try again in 1 second.");
  assert.equal(readErrorLine(wrapped(12), FALLBACK, false, NOW + 11_500),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Try again in 1 second.");
  assert.equal(readErrorLine(wrapped(12), FALLBACK, false, NOW + 12_000),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Try again now.");
  assert.equal(readErrorLine(wrapped(5), FALLBACK, true, NOW),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Reading again in 5 s.");
  assert.equal(readErrorLine(wrapped(12), FALLBACK, true, NOW + 12_000),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Reading again now.");
  assert.equal(readErrorLine(wrapped(), FALLBACK, false, NOW),
    "Too many requests to the RPC right now. The squadron and its funds are not affected. Try again in a few seconds.");
  assert.equal(readErrorLine(serverLimit(30), "Could not read the market.", false, NOW),
    "Too many requests to the server right now. The squadron and its funds are not affected. Try again in 30 seconds.");
});

test("other causes keep the screen's own line", () => {
  assert.equal(readErrorLine(new EndpointUnavailableError("RPC endpoints unavailable"), FALLBACK), FALLBACK);
  assert.equal(readErrorLine(new LiveDataError("UNAVAILABLE", "Market read failed (503)"), FALLBACK), FALLBACK);
  assert.equal(readErrorLine(null, FALLBACK), FALLBACK);
  assert.equal(rateLimit(new Error("x", { cause: new Error("y", { cause: rpcLimit(3) }) }))?.source, "rpc");
});

test("raw transport text never reaches a person", () => {
  assert.equal(rpcMessage(wrapped(12), NOW), "Too many requests to the RPC right now. Try again in 12 seconds.");
  assert.equal(rpcMessage(rpcLimit(5), NOW), "Too many requests to the RPC right now. Try again in 5 seconds.");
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

test("react-query waits the server's time before retrying a rate limit, capped at 8 s", () => {
  assert.equal(retryReadDelay(0, wrapped(5), NOW), 5_000);
  assert.equal(retryReadDelay(0, wrapped(5), NOW + 6_000), 0);
  assert.equal(retryReadDelay(0, serverLimit(20), NOW), 8_000);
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
