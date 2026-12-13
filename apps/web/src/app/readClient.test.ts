import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { QueryObserver } from "@tanstack/react-query";
import { EndpointUnavailableError, ProtocolError, RateLimitedError } from "@opensquadron/solana";
import { dataQueryOptions } from "../data/api/query.ts";
import type { DataProvider } from "../data/api/provider.ts";
import { LiveDataError, readGroupAccount } from "../data/live/errors.ts";
import { createQueryClient } from "./readClient.ts";
import { rereadDelay, retryRead } from "./readError.ts";

const provider: DataProvider = { async read() { throw new Error("Unexpected provider read"); } };
const group = (address = "a") => dataQueryOptions(provider, "useSquadron", { multisig: address }).queryKey;
const fail = (error: Error, signal: AbortSignal) => readGroupAccount(Promise.reject<never>(error), signal);
const timeout = () => new EndpointUnavailableError("RPC endpoints unavailable", {
  cause: new EndpointUnavailableError("RPC endpoints unavailable", { cause: new DOMException("Timed out", "AbortError") }),
});

test("timeout, denial, invalid replies and disagreement stop with a manual recovery path", async t => {
  const client = createQueryClient(provider);
  t.after(() => client.clear());
  for (const problem of [
    timeout(), new DOMException("Expired", "TimeoutError"),
    Object.assign(new Error("RPC HTTP 403"), { retryable: false }),
    new ProtocolError("Invalid RPC JSON"), new LiveDataError("ENDPOINT_MISMATCH", "Endpoints disagree"),
  ]) {
    let reads = 0;
    const queryKey = group(problem.name + problem.message);
    const failed = client.fetchQuery({ queryKey, queryFn: ({ signal }) => { reads++; return fail(problem, signal); } });
    await assert.rejects(failed, e => e === problem);
    const query = client.getQueryCache().find({ queryKey })!;
    assert.equal(query.state.fetchStatus, "idle");
    const { refetchInterval } = client.getQueryDefaults(queryKey);
    assert.equal(typeof refetchInterval === "function" && refetchInterval(query), false);
    assert.equal(reads, 1);
    const result = await client.fetchQuery({ queryKey, queryFn: async () => ++reads });
    assert.equal(result, 2);
  }
});

test("a brief outage retries once, a second failure never starts an interval", async t => {
  const client = createQueryClient(provider);
  t.after(() => client.clear());
  const error = new EndpointUnavailableError("RPC endpoints unavailable", { cause: new TypeError("Failed to fetch") });
  let attempts = 0;
  const queryKey = group();
  await assert.rejects(client.fetchQuery({ queryKey, retryDelay: 1, queryFn: ({ signal }) => {
    attempts++;
    return fail(error, signal);
  } }), e => e === error);
  assert.equal(attempts, 2);
  const query = client.getQueryCache().find({ queryKey })!;
  const { refetchInterval } = client.getQueryDefaults(queryKey);
  assert.equal(typeof refetchInterval === "function" && refetchInterval(query), false);
  assert.equal(await client.fetchQuery({ queryKey, retryDelay: 1, queryFn: ({ signal }) =>
    ++attempts === 3 ? fail(error, signal) : "verified" }), "verified");
  assert.equal(attempts, 4);
});

test("the server deadline applies to retries, focus, reconnect and remount", async t => {
  const client = createQueryClient(provider);
  t.after(() => client.clear());
  const times: number[] = [];
  let until = 0;
  const spec = {
    queryKey: group(),
    queryFn: ({ signal }: { signal: AbortSignal }) => {
      times.push(Date.now());
      const limit = new RateLimitedError("rpc.invalid", times.length === 1 ? 80 : 30_000);
      if (!until) until = limit.retryAt!;
      return fail(limit, signal);
    },
  };
  await assert.rejects(client.fetchQuery(spec), RateLimitedError);
  assert.equal(times.length, 2);
  assert.ok(times[1]! >= until - 2);
  const observer = new QueryObserver(client, spec);
  const stop = observer.subscribe(() => {});
  t.after(stop);
  assert.equal(observer.shouldFetchOnWindowFocus(), false);
  assert.equal(observer.shouldFetchOnReconnect(), false);
  assert.equal(observer.getCurrentResult().fetchStatus, "idle");
  assert.equal(times.length, 2);
});

test("another hook or provider keeps its normal policy, even for a shared rejection", async t => {
  const client = createQueryClient(provider);
  t.after(() => client.clear());
  const error = timeout();
  await assert.rejects(fail(error, new AbortController().signal));
  for (const queryKey of [
    dataQueryOptions(provider, "useBalances", { multisig: "a" }).queryKey,
    dataQueryOptions({ ...provider }, "useSquadron", { multisig: "a" }).queryKey,
  ]) {
    const policy = client.defaultQueryOptions({ queryKey });
    assert.equal(policy.retry, retryRead);
    assert.equal(policy.refetchInterval, rereadDelay);
  }
  // The spending-limit stage of the same hook still owns its usual retries.
  const defaults = client.getQueryDefaults(group());
  assert.equal(typeof defaults.retry === "function" && defaults.retry(1, timeout()), true);
});

test("leaving a waiting screen cancels the retry and an obsolete response cannot replace a new address", async t => {
  const client = createQueryClient(provider);
  t.after(() => client.clear());
  let attempts = 0;
  const waiting = Promise.withResolvers<void>();
  const observer = new QueryObserver(client, {
    queryKey: group(), retryDelay: 30,
    queryFn: ({ signal }) => { attempts++; return fail(new TypeError("Failed to fetch"), signal); },
  });
  const stop = observer.subscribe(result => { if (result.failureCount) waiting.resolve(); });
  await waiting.promise;
  stop();
  const old = Promise.withResolvers<string>();
  let oldSignal: AbortSignal | undefined;
  const next = new QueryObserver(client, {
    queryKey: group("b"),
    queryFn: ({ signal }) => { oldSignal = signal; return old.promise; },
  });
  const leave = next.subscribe(() => {});
  leave();
  assert.ok(oldSignal?.aborted);
  const value = await client.fetchQuery({ queryKey: group("c"), queryFn: async () => "fresh" });
  old.resolve("obsolete");
  await delay(60);
  assert.equal(attempts, 1);
  assert.equal(value, "fresh");
  assert.equal(client.getQueryData(group("b")), undefined);
  assert.equal(client.getQueryData(group("c")), "fresh");
});
