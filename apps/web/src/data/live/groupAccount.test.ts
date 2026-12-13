import assert from "node:assert/strict";
import { test } from "node:test";
import { rateLimitOf } from "@opensquadron/solana";
import { readActivityGroup } from "../api/range.ts";
import { isGroupAccountFailure, LiveDataError } from "./errors.ts";
import { createLiveProvider } from "./provider.ts";
import { context, LIVE_MULTISIG as multisig, testSource } from "./testsupport/source.ts";

type Leg = "first" | "second" | "limits";
type Intercept = (leg: Leg, signal: AbortSignal) => Response | Promise<Response> | undefined;

function fixture(intercept?: Intercept) {
  const source = testSource();
  const row = source.store.get(multisig)!;
  const calls: Leg[] = [];
  let disagree = false;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const host = new URL(String(url)).hostname;
    assert.ok(host === "first.example" || host === "second.invalid");
    const leg: Leg = method === "getProgramAccounts" ? "limits" : host === "first.example" ? "first" : "second";
    if (leg !== "limits") {
      assert.equal(method, "getMultipleAccounts");
      assert.deepEqual(params[0], [multisig]);
    }
    calls.push(leg);
    const fault = intercept?.(leg, init!.signal!);
    if (fault) return fault;
    const value = leg === "limits" ? [] : [leg === "second" && disagree ? null : {
      owner: row.owner, lamports: 1, data: [row.dataB64, "base64"], executable: false, rentEpoch: 0,
      space: Buffer.from(row.dataB64, "base64").length,
    }];
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 100 }, value } });
  };
  const provider = createLiveProvider({ ...source.options, rpc: undefined, fetch,
    rpcEndpoints: ["https://first.example", "https://second.invalid"] });
  return {
    calls, provider,
    read: (signal = context().signal) => provider.read("useSquadron", { multisig }, { signal }),
    disagree: () => { disagree = true; },
  };
}

for (const failed of ["first", "second"] as const) {
  test("a failed " + failed + " leg stops after one operation, an explicit retry still requires both endpoints", async () => {
    let fail = true;
    const f = fixture(leg => leg === failed && fail ? new Response(null, { status: 503 }) : undefined);
    await assert.rejects(f.read(), e => isGroupAccountFailure(e) && /RPC endpoints unavailable/.test(e.message));
    assert.deepEqual(f.calls, failed === "first" ? ["first"] : ["first", "second"]);
    fail = false;
    assert.equal((await f.read()).multisig, multisig);
    assert.deepEqual(f.calls.slice(-3), ["first", "second", "limits"]);
  });

  test("the " + failed + " leg retains the server deadline and can never substitute for its peer", async () => {
    const f = fixture(leg => leg === failed
      ? new Response(null, { status: 429, headers: { "Retry-After": "17" } }) : undefined);
    const start = Date.now();
    await assert.rejects(f.read(), e => isGroupAccountFailure(e) && (rateLimitOf(e)?.retryAt ?? 0) >= start + 17_000);
    assert.deepEqual(f.calls, failed === "first" ? ["first"] : ["first", "second"]);
  });
}

test("an unchanged paired visit reads once and mismatched replies still reconcile before stopping", async () => {
  const f = fixture();
  assert.equal((await f.read()).multisig, multisig);
  assert.deepEqual(f.calls, ["first", "second", "limits"]);
  f.disagree();
  await assert.rejects(f.read(), e => e instanceof LiveDataError && e.code === "ENDPOINT_MISMATCH" && isGroupAccountFailure(e));
  assert.deepEqual(f.calls.slice(3), ["first", "second", "first", "second"]);
});

test("spending limits and independent Activity checks retain their normal transport retries", async () => {
  let drop = true;
  const f = fixture(leg => {
    if (leg !== "limits" || !drop) return;
    drop = false;
    return new Response(null, { status: 503 });
  });
  assert.equal((await f.read()).multisig, multisig);
  assert.deepEqual(f.calls, ["first", "second", "limits", "limits"]);
  const other = fixture(leg => leg === "first" ? new Response(null, { status: 503 }) : undefined);
  await assert.rejects(readActivityGroup(other.provider, multisig, context().signal), e => !isGroupAccountFailure(e));
  assert.deepEqual(other.calls, ["first", "first", "first"]);
});

