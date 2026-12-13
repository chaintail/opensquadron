import assert from "node:assert/strict";
import { test } from "node:test";
import { readExplanation } from "./service.ts";
import type { ReaderScope } from "./service.ts";
import { chain, MULTISIG } from "./tests/chain.ts";

async function host() {
  const bank = await chain();
  const { settings, wallet, request } = bank.scope;
  const publicURL = settings.serverUrl + "/v1/squadrons/" + MULTISIG + "/agent";
  const privateURL = publicURL + "/runs/" + bank.run.runId;
  const reads: string[] = [];
  const scope: ReaderScope = {
    settings, wallet, appOrigin: "https://app.invalid", configuredServer: settings.serverUrl, proposal: bank.view,
    request: async (url, init) => {
      if (url !== publicURL) return request(url, init);
      reads.push(String(url));
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.referrerPolicy, "no-referrer");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return Response.json(bank.agent);
    },
    member: async (url, init) => {
      reads.push(url);
      assert.equal(url, privateURL);
      assert.equal(init?.method, "GET");
      assert.equal(init?.signal?.aborted, false);
      return Response.json(bank.run);
    },
  };
  const controller = new AbortController();
  return { bank, publicURL, privateURL, reads, scope, controller, read: () => readExplanation(scope, controller.signal) };
}

test("only the member reader receives the run path and only after creation verification", async () => {
  const { publicURL, privateURL, read, reads, bank } = await host();
  const result = await read();
  assert.equal(result.kind, "ready");
  assert.deepEqual(result.run, bank.run);
  assert.equal(result.proof.signature, bank.run.proposal!.sig);
  assert.deepEqual(reads, [publicURL, privateURL]);
});

test("without a grant only the public registration and chain evidence are read", async () => {
  const { publicURL, read, reads, scope, bank } = await host();
  delete scope.member;
  assert.deepEqual(await read(), { kind: "signIn" });
  assert.deepEqual(reads, [publicURL]);
  assert.equal(bank.counter.transactions, 2);
});

test("a connected account is required to read even with a retained fetcher", async () => {
  const { publicURL, read, reads, scope, bank } = await host();
  delete scope.wallet;
  assert.deepEqual(await read(), { kind: "signIn" });
  assert.deepEqual(reads, [publicURL]);
  assert.equal(bank.counter.requests, 0);
});

for (const reason of ["custom", "unset", "insecure", "devnet"] as const) {
  test("no lookup at " + reason + " deployment even with an agent memo", async () => {
    const { read, reads, scope, bank } = await host();
    scope.proposal.memo = "agent:" + bank.run.runId;
    if (reason === "custom") scope.settings.serverUrl = "https://other.invalid";
    if (reason === "unset") scope.settings.serverUrl = "";
    if (reason === "insecure") scope.settings.serverUrl = scope.configuredServer = "http://test.invalid";
    if (reason === "devnet") scope.settings.network = "devnet";
    assert.deepEqual(await read(), { kind: "offline" });
    assert.deepEqual(reads, []);
    assert.equal(bank.counter.requests, 0);
  });
}

test("an ordinary proposal needs no extra panel or authenticated request", async () => {
  const { read, reads, scope, bank, publicURL } = await host();
  scope.proposal.creator = bank.scope.wallet;
  assert.deepEqual(await read(), { kind: "absent" });
  assert.deepEqual(reads, [publicURL]);
  assert.equal(bank.counter.requests, 0);
});

test("an agent-like memo cannot authenticate a different creator", async () => {
  const { read, reads, scope, bank, publicURL } = await host();
  scope.proposal.creator = bank.scope.wallet;
  scope.proposal.memo = "agent:" + bank.run.runId;
  assert.deepEqual(await read(), { kind: "unverified" });
  assert.deepEqual(reads, [publicURL]);
  assert.equal(bank.counter.requests, 0);
});

test("a mismatched registration cannot direct the member reader", async () => {
  const { read, reads, bank, publicURL } = await host();
  bank.agent.multisig = bank.scope.wallet;
  assert.deepEqual(await read(), { kind: "absent" });
  assert.deepEqual(reads, [publicURL]);
});

test("a spoofed URL on a successful public reply is rejected", async () => {
  const { read, scope, bank } = await host();
  const response = Response.json(bank.agent);
  Object.defineProperty(response, "url", { value: "https://other.invalid" });
  scope.request = async () => response;
  scope.proposal.memo = "agent:" + bank.run.runId;
  assert.deepEqual(await read(), { kind: "unavailable" });
});

for (const status of [401, 403, 404, 429, 503] as const) {
  test("status " + status + " never discloses an error payload", async () => {
    const { read, scope, bank } = await host();
    scope.member = async () => Response.json(bank.run, { status });
    const kind = status === 401 || status === 403 ? "membership" : status === 404 ? "unverified" : "unavailable";
    assert.deepEqual(await read(), { kind });
  });
}

test("large private responses are refused even without a declared content length", async () => {
  const { read, scope, bank } = await host();
  scope.member = async () => Response.json({ ...bank.run, extra: "x".repeat(524_288) });
  assert.deepEqual(await read(), { kind: "unverified" });
});

test("no requests after cancellation", async () => {
  const { controller, read, reads } = await host();
  controller.abort();
  assert.deepEqual(await read(), { kind: "absent" });
  assert.deepEqual(reads, []);
});
