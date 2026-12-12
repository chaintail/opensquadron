import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import express from "express";
import { encodeBase58 } from "../../core/base58.ts";
import { createApp, loadConfig } from "../../core/index.ts";
import { errorHandler } from "../../core/errors.ts";
import { createRpcRouter, isAllowedMethod, providersFromEnv, READ_METHODS, SEND_METHODS } from "./index.ts";
import type { Provider } from "./index.ts";

const HELIUS = "https://helius.test/?api-key=SECRET-HELIUS";
const ORBIT = "https://orbitflare.test/SECRET-ORBIT";
const providers: Provider[] = [{ name: "helius", url: HELIUS }, { name: "orbitflare", url: ORBIT }];
const config = (env: NodeJS.ProcessEnv = {}) =>
  loadConfig({ PORT: "38007", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example", ...env });

type Handler = (body: any) => Response | Promise<Response>;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const answer = (body: any) => json({ jsonrpc: "2.0", id: body.id, result: body.method === "getSlot" ? 424242 : "ok" });

function upstream(handlers: Record<string, Handler>) {
  const calls: { host: string; body: any }[] = [];
  const fetcher = (async (input: any, init: any) => {
    const url = new URL(String(input));
    const body = JSON.parse(init.body);
    calls.push({ host: url.hostname, body });
    const handler = handlers[url.hostname];
    if (!handler) throw new TypeError("connect ECONNREFUSED");
    return handler(body);
  }) as typeof fetch;
  return { fetcher, calls };
}

async function serve(t: TestContext, handlers: Record<string, Handler>, extra: { env?: NodeJS.ProcessEnv; now?: () => number; configEnv?: NodeJS.ProcessEnv } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "srv07-"));
  const runtime = await createApp(config(extra.configEnv), { routesDirectory: join(dir, "none") });
  const { fetcher, calls } = upstream(handlers);
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  app.use("/v1", createRpcRouter(runtime.core, { providers, fetcher, env: extra.env ?? {}, now: extra.now }));
  app.use(errorHandler);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: await res.json() as any };
  };
  return { post, calls };
}

const req = (method: string, id: number | string | null = 1, params?: unknown[]) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

test("getSlot passes through to the first provider", async (t) => {
  const s = await serve(t, { "helius.test": answer, "orbitflare.test": answer });
  const r = await s.post(req("getSlot", "a"));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { jsonrpc: "2.0", id: "a", result: 424242 });
  assert.deepEqual(s.calls.map((c) => c.host), ["helius.test"]);
});

test("requestAirdrop and other methods outside the list are refused without reaching a provider", async (t) => {
  const s = await serve(t, { "helius.test": answer, "orbitflare.test": answer });
  for (const method of ["requestAirdrop", "getBlock", "sendBundle", "getSlot ", "", "__proto__", "constructor"]) {
    const r = await s.post(req(method, 7));
    assert.equal(r.status, 200);
    assert.equal(r.body.error.code, -32601, method);
    assert.equal(r.body.id, 7);
    assert.equal(r.body.result, undefined);
  }
  assert.equal(s.calls.length, 0);
  assert.equal(isAllowedMethod("requestAirdrop"), false);
  assert.equal(isAllowedMethod("sendTransaction"), true);
  assert.equal(isAllowedMethod("simulateTransaction"), true);
});

test("with the first provider down the second answers", async (t) => {
  const s = await serve(t, { "orbitflare.test": answer }); // helius.test refuses connections
  const r = await s.post(req("getSlot"));
  assert.deepEqual(r.body, { jsonrpc: "2.0", id: 1, result: 424242 });
  assert.deepEqual(s.calls.map((c) => c.host), ["helius.test", "orbitflare.test"]);
});

test("a failing provider is skipped for a cooldown, then tried again", async (t) => {
  let time = 1_000_000;
  const s = await serve(t, { "helius.test": () => json({}, 503), "orbitflare.test": answer }, { now: () => time });
  await s.post(req("getSlot"));
  await s.post(req("getSlot"));
  assert.deepEqual(s.calls.map((c) => c.host), ["helius.test", "orbitflare.test", "orbitflare.test"]);
  time += 31_000;
  await s.post(req("getSlot"));
  assert.deepEqual(s.calls.slice(3).map((c) => c.host), ["helius.test", "orbitflare.test"]);
});

test("fails over on 429, 401, bad JSON and a node-behind error, but not on an ordinary RPC error", async (t) => {
  for (const first of [() => json({}, 429), () => json({}, 401), () => new Response("<html>", { status: 200 }),
    (b: any) => json({ jsonrpc: "2.0", id: b.id, error: { code: -32005, message: "Node is behind" } })]) {
    const s = await serve(t, { "helius.test": first, "orbitflare.test": answer });
    assert.equal((await s.post(req("getSlot"))).body.result, 424242);
  }
  const s = await serve(t, {
    "helius.test": (b) => json({ jsonrpc: "2.0", id: b.id, error: { code: -32602, message: "Invalid params" } }),
    "orbitflare.test": answer,
  });
  const r = await s.post(req("getBalance", 3, ["x"]));
  assert.equal(r.body.error.code, -32602);
  assert.equal(r.body.id, 3);
  assert.deepEqual(s.calls.map((c) => c.host), ["helius.test"]);
});

test("every provider down gives a 502 that carries no key", async (t) => {
  const s = await serve(t, {});
  const r = await s.post(req("getSlot"));
  assert.equal(r.status, 502);
  assert.equal(r.body.error.code, "RPC_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(r.body), /SECRET|helius|orbitflare/i);
});

test("SMOOTH: every provider rate limiting past the queue deadline answers 429 RATE_LIMITED with Retry-After, not 502", async (t) => {
  const limited = () => new Response("{}", { status: 429, headers: { "retry-after": "3" } });
  const s = await serve(t, { "helius.test": limited, "orbitflare.test": limited }, { env: { RPC_PROXY_QUEUE_MAX_MS: "1" } });
  const r = await s.post(req("getSlot"));
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "3");
  assert.deepEqual(r.body, { error: { code: "RATE_LIMITED", message: "The RPC provider is busy. Try again shortly." } });
});

test("a batch keeps order and ids, refuses disallowed items and forwards the rest as one call", async (t) => {
  const s = await serve(t, {
    "helius.test": (b) => json((b as any[]).reverse().map((x) => ({ jsonrpc: "2.0", id: x.id, result: x.method }))),
  });
  const r = await s.post([req("getSlot", "x"), req("requestAirdrop", "y", ["a", 1]), req("getEpochInfo", "x")]);
  assert.deepEqual(r.body, [
    { jsonrpc: "2.0", id: "x", result: "getSlot" },
    { jsonrpc: "2.0", id: "y", error: { code: -32601, message: "Method not allowed." } },
    { jsonrpc: "2.0", id: "x", result: "getEpochInfo" },
  ]);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.body.length, 2);
});

test("bad bodies are rejected", async (t) => {
  const s = await serve(t, { "helius.test": answer });
  assert.equal((await s.post([])).status, 400);
  assert.equal((await s.post(Array.from({ length: 11 }, () => req("getSlot")))).status, 400);
  assert.equal((await s.post("text")).status, 400);
  const r = await s.post({ jsonrpc: "1.0", method: "getSlot" });
  assert.equal(r.body.error.code, -32600);
  assert.equal(s.calls.length, 0);
});

test("the rate limit answers 429 with Retry-After, and sends have their own tighter limit", async (t) => {
  const s = await serve(t, { "helius.test": answer }, { env: { RPC_PROXY_RATE_MAX: "3", RPC_PROXY_SEND_RATE_MAX: "2" } });
  for (let i = 0; i < 3; i++) assert.equal((await s.post(req("getSlot"))).status, 200);
  const limited = await s.post(req("getSlot"));
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, "RATE_LIMITED");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  // The read budget is spent, the send budget is separate.
  assert.equal((await s.post(req("sendTransaction", 1, ["AAAA"]))).status, 200);
  assert.equal((await s.post(req("simulateTransaction", 1, ["AAAA"]))).status, 200);
  assert.equal((await s.post(req("sendTransaction", 1, ["AAAA"]))).status, 429);
});

test("PUBLIC-RPC review: every read that worked before is still forwarded; writes and admin calls are refused", async (t) => {
  const restored = ["getBlockTime", "getFeeForMessage", "getGenesisHash", "getHealth", "getMinimumBalanceForRentExemption",
    "getTokenAccountBalance", "getTokenAccountsByDelegate", "getTokenLargestAccounts", "getTokenSupply", "getVersion"];
  assert.deepEqual([...READ_METHODS].sort(), [
    "getAccountInfo", "getBalance", "getBlockHeight", "getBlockTime", "getEpochInfo", "getFeeForMessage", "getGenesisHash",
    "getHealth", "getLatestBlockhash", "getMinimumBalanceForRentExemption", "getMultipleAccounts", "getProgramAccounts",
    "getRecentPrioritizationFees", "getSignatureStatuses", "getSignaturesForAddress", "getSlot", "getTokenAccountBalance",
    "getTokenAccountsByDelegate", "getTokenAccountsByOwner", "getTokenLargestAccounts", "getTokenSupply", "getTransaction",
    "getVersion", "isBlockhashValid",
  ]);
  assert.deepEqual([...SEND_METHODS], ["sendTransaction", "simulateTransaction"]);
  const s = await serve(t, { "helius.test": answer });
  // The integration driver asks /v1/rpc for the rent-exempt minimum of a new multisig.
  const rent = await s.post(req("getMinimumBalanceForRentExemption", 7, [1_024]));
  assert.equal(rent.status, 200);
  assert.deepEqual(rent.body, { jsonrpc: "2.0", id: 7, result: "ok" });
  for (const method of restored) {
    assert.equal(isAllowedMethod(method), true, method);
    assert.equal((await s.post(req(method, 9))).body.result, "ok", method);
  }
  assert.equal(s.calls.length, restored.length + 1);
  for (const method of ["requestAirdrop", "setLogFilter", "validatorExit", "minimumLedgerSlot_unknown"]) {
    assert.equal(isAllowedMethod(method), false, method);
    assert.equal((await s.post(req(method, 9))).body.error.code, -32601, method);
  }
  assert.equal(s.calls.length, restored.length + 1);
});

test("PUBLIC-RPC: behind the trusted proxy each CF-Connecting-IP has its own budget", async (t) => {
  const s = await serve(t, { "helius.test": answer }, {
    env: { RPC_PROXY_RATE_MAX: "2" },
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
  });
  const a = { "cf-connecting-ip": "203.0.113.7" };
  const b = { "cf-connecting-ip": "198.51.100.9" };
  assert.equal((await s.post(req("getSlot"), a)).status, 200);
  assert.equal((await s.post(req("getSlot"), a)).status, 200);
  assert.equal((await s.post(req("getSlot"), a)).status, 429);
  // Another visitor is not starved by the first one.
  assert.equal((await s.post(req("getSlot"), b)).status, 200);
  assert.equal((await s.post(req("getSlot"), b)).status, 200);
  assert.equal((await s.post(req("getSlot"), b)).status, 429);
  // A batch is charged per item against the visitor's own budget.
  const c = { "cf-connecting-ip": "192.0.2.44" };
  assert.equal((await s.post([req("getSlot", 1), req("getSlot", 2), req("getSlot", 3)], c)).status, 429);
});

test("PUBLIC-RPC: CF-Connecting-IP is ignored unless the direct peer is TRUSTED_PROXY_PEER", async (t) => {
  for (const configEnv of [{}, { TRUSTED_PROXY_PEER: "10.9.8.7" }]) {
    const s = await serve(t, { "helius.test": answer }, { env: { RPC_PROXY_RATE_MAX: "2" }, configEnv });
    assert.equal((await s.post(req("getSlot"), { "cf-connecting-ip": "203.0.113.1" })).status, 200);
    assert.equal((await s.post(req("getSlot"), { "cf-connecting-ip": "203.0.113.2" })).status, 200);
    // A forged header cannot buy a fresh budget: both requests came from the same direct peer.
    assert.equal((await s.post(req("getSlot"), { "cf-connecting-ip": "203.0.113.3" })).status, 429);
  }
});

test("PUBLIC-RPC: a global ceiling caps forwarded items across all clients", async (t) => {
  const s = await serve(t, { "helius.test": answer }, {
    env: { RPC_PROXY_RATE_MAX: "3", RPC_PROXY_GLOBAL_RATE_MAX: "5" },
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
  });
  const ip = (n: number) => ({ "cf-connecting-ip": `203.0.113.${n}` });
  for (let i = 0; i < 3; i++) assert.equal((await s.post(req("getSlot"), ip(1))).status, 200);
  // Over its own limit: refused, and the refused request does not spend the shared ceiling.
  for (let i = 0; i < 5; i++) assert.equal((await s.post(req("getSlot"), ip(1))).status, 429);
  // Methods outside the list never reach a provider and do not spend the shared ceiling either.
  assert.equal((await s.post(req("requestAirdrop"), ip(2))).body.error.code, -32601);
  assert.equal((await s.post(req("getSlot"), ip(3))).status, 200);
  assert.equal((await s.post(req("getSlot"), ip(3))).status, 200);
  const capped = await s.post(req("getSlot"), ip(4));
  assert.equal(capped.status, 429);
  assert.equal(capped.body.error.code, "RATE_LIMITED");
  assert.ok(Number(capped.headers.get("retry-after")) >= 1);
  assert.equal(s.calls.length, 5);
});

test("PUBLIC-RPC: RPC_PROXY_GLOBAL_RATE_MAX is validated and names only the setting", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "srv07-"));
  const runtime = await createApp(config(), { routesDirectory: join(dir, "none") });
  t.after(async () => { runtime.close(); await rm(dir, { recursive: true, force: true }); });
  for (const value of ["0", "-1", "1.5", "abc", "1000001"]) {
    assert.throws(() => createRpcRouter(runtime.core, { providers, env: { RPC_PROXY_GLOBAL_RATE_MAX: value } }),
      /Invalid RPC proxy configuration: RPC_PROXY_GLOBAL_RATE_MAX/);
  }
});

test("provider order comes from the environment and the public endpoint is last", () => {
  const list = providersFromEnv({ HELIUS_RPC_URL: HELIUS, ORBITFLARE_RPC_URL: ORBIT }, "https://api.mainnet-beta.solana.com");
  assert.deepEqual(list.map((p) => p.name), ["helius", "orbitflare", "public"]);
  assert.deepEqual(providersFromEnv({}, "https://api.mainnet-beta.solana.com").map((p) => p.name), ["public"]);
  assert.throws(() => providersFromEnv({ HELIUS_RPC_URL: "http://helius.example/key" }, "https://x.test"), /HELIUS_RPC_URL/);
  assert.throws(() => providersFromEnv({ ORBITFLARE_RPC_URL: "not a url SECRET" }, "https://x.test"), (e: Error) => /ORBITFLARE_RPC_URL/.test(e.message) && !/SECRET/.test(e.message));
});

test("core discovers the router by folder and serves /v1/rpc", async (t) => {
  const real = globalThis.fetch;
  const saved = { h: process.env.HELIUS_RPC_URL, o: process.env.ORBITFLARE_RPC_URL };
  process.env.HELIUS_RPC_URL = HELIUS; process.env.ORBITFLARE_RPC_URL = ORBIT;
  const { fetcher } = upstream({ "orbitflare.test": answer });
  const runtime = await createApp(config(), { routesDirectory: fileURLToPath(new URL("../", import.meta.url)) });
  // Only the proxy's own upstream calls are stubbed; the test client talks to a real socket.
  const server = createServer(runtime.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    globalThis.fetch = real;
    if (saved.h === undefined) delete process.env.HELIUS_RPC_URL; else process.env.HELIUS_RPC_URL = saved.h;
    if (saved.o === undefined) delete process.env.ORBITFLARE_RPC_URL; else process.env.ORBITFLARE_RPC_URL = saved.o;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    runtime.close();
  });
  assert.ok(runtime.mountedRoutes.includes("rpc"));
  globalThis.fetch = ((input: any, init: any) =>
    String(input).startsWith("http://127.0.0.1") ? real(input, init) : fetcher(input, init)) as typeof fetch;
  const res = await real(`http://127.0.0.1:${port}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req("getSlot")) });
  assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: 1, result: 424242 });
});

function makeSignedTx(lamports: number): { b64: string; b58: string; sig: string } {
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: recipient, lamports })],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  tx.sign([payer]);
  const wire = tx.serialize();
  return {
    b64: Buffer.from(wire).toString("base64"),
    b58: encodeBase58(wire),
    sig: encodeBase58(tx.signatures[0]!),
  };
}

function makeUnsignedTx(lamports: number): string {
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: recipient, lamports })],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

test("FIX-SEND: 40 re-sends of one signed transaction pass while the 21st distinct transaction in the 60 s window is refused", async (t) => {
  let time = 10_000_000;
  const s = await serve(t, { "helius.test": answer }, { now: () => time });

  const tx1 = makeSignedTx(1_000);
  // 1 initial send + 40 re-sends of tx1 within the same 60 s window must all pass.
  for (let i = 0; i <= 40; i++) {
    const res = await s.post(req("sendTransaction", i + 1, [tx1.b64, { encoding: "base64", maxRetries: 0 }]));
    assert.equal(res.status, 200, `tx1 attempt ${i} should pass`);
    time += 1_000;
  }

  // Still inside the same 60 s send window (41 s elapsed): send 19 more distinct transactions (total 20 distinct).
  for (let k = 2; k <= 20; k++) {
    const tx = makeSignedTx(1_000 + k);
    const res = await s.post(req("sendTransaction", 100 + k, [tx.b64, { encoding: "base64", maxRetries: 0 }]));
    assert.equal(res.status, 200, `distinct tx #${k} should pass`);
  }

  // The 21st distinct transaction in the 60 s window is still refused with 429.
  const tx21 = makeSignedTx(9_999);
  const refused = await s.post(req("sendTransaction", 201, [tx21.b64, { encoding: "base64", maxRetries: 0 }]));
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.code, "RATE_LIMITED");
  assert.ok(Number(refused.headers.get("retry-after")) >= 1);

  // Even while distinct sends are exhausted, another re-send of tx1 (still within 150 s and per-tx cap) passes,
  // including when sent as base58 (identified by the same first signature).
  const resendB58 = await s.post(req("sendTransaction", 202, [tx1.b58]));
  assert.equal(resendB58.status, 200);
});

test("FIX-SEND: per-tx re-sends are capped, expire after 150 s, and unsigned tx or simulateTransaction still count against send limit", async (t) => {
  let time = 20_000_000;
  const s = await serve(
    t,
    { "helius.test": answer },
    { env: { RPC_PROXY_SEND_RATE_MAX: "2" }, now: () => time },
  );

  // Unsigned (all-zero first signature) and simulateTransaction are never treated as signed re-sends.
  const unsignedB64 = makeUnsignedTx(500);
  assert.equal((await s.post(req("sendTransaction", 1, [unsignedB64, { encoding: "base64" }]))).status, 200);
  assert.equal((await s.post(req("sendTransaction", 2, [unsignedB64, { encoding: "base64" }]))).status, 200);
  assert.equal((await s.post(req("sendTransaction", 3, [unsignedB64, { encoding: "base64" }]))).status, 429);

  // Move to a fresh 60 s window.
  time += 61_000;
  const txA = makeSignedTx(2_000);
  // 1 initial send + 60 re-sends pass; 61st re-send is refused.
  for (let i = 0; i <= 60; i++) {
    const res = await s.post(req("sendTransaction", 10 + i, [txA.b64, { encoding: "base64", maxRetries: 0 }]));
    assert.equal(res.status, 200, `txA attempt ${i} should pass`);
  }
  const overPerTxCap = await s.post(req("sendTransaction", 99, [txA.b64, { encoding: "base64", maxRetries: 0 }]));
  assert.equal(overPerTxCap.status, 429);
  assert.equal(overPerTxCap.body.error.code, "RATE_LIMITED");
  assert.ok(Number(overPerTxCap.headers.get("retry-after")) >= 1);

  // simulateTransaction with the exact same bytes still counts against the send budget.
  assert.equal((await s.post(req("simulateTransaction", 100, [txA.b64, { encoding: "base64" }]))).status, 200);
  assert.equal((await s.post(req("simulateTransaction", 101, [txA.b64, { encoding: "base64" }]))).status, 429);

  // After 150 s window expires, txA is treated as a fresh send again.
  time += 150_001;
  assert.equal((await s.post(req("sendTransaction", 102, [txA.b64, { encoding: "base64" }]))).status, 200);
  const txB = makeSignedTx(3_000);
  assert.equal((await s.post(req("sendTransaction", 103, [txB.b64, { encoding: "base64" }]))).status, 200);
  const txC = makeSignedTx(4_000);
  assert.equal((await s.post(req("sendTransaction", 104, [txC.b64, { encoding: "base64" }]))).status, 429);
});

test("PUBLIC-RPC review: re-sends skip the client's item budget, as on main, but spend the global ceiling", async (t) => {
  const s = await serve(t, { "helius.test": answer }, {
    env: { RPC_PROXY_RATE_MAX: "1", RPC_PROXY_GLOBAL_RATE_MAX: "6" },
  });
  const tx = makeSignedTx(5_000);
  const send = (id: number) => s.post(req("sendTransaction", id, [tx.b64, { encoding: "base64", maxRetries: 0 }]));
  // The client's whole item budget (1) is spent on a read; re-sends of a known transaction still pass.
  assert.equal((await s.post(req("getSlot"))).status, 200);
  assert.equal((await s.post(req("getSlot", 2))).status, 429);
  for (let i = 0; i <= 4; i++) assert.equal((await send(10 + i)).status, 200, `attempt ${i}`);
  // 1 read + 1 send + 4 re-sends reached a provider: the global ceiling of 6 is full.
  const over = await send(20);
  assert.equal(over.status, 429);
  assert.equal(over.body.error.code, "RATE_LIMITED");
  assert.equal(s.calls.length, 6);
});

test("PUBLIC-RPC review: a batch the global ceiling refuses spends none of it", async (t) => {
  const s = await serve(t, { "helius.test": (b) => json(Array.isArray(b) ? b.map((x: any) => ({ jsonrpc: "2.0", id: x.id, result: 1 })) : { jsonrpc: "2.0", id: b.id, result: 1 }) }, {
    env: { RPC_PROXY_GLOBAL_RATE_MAX: "5" },
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
  });
  const ip = (n: number) => ({ "cf-connecting-ip": `203.0.113.${n}` });
  for (let i = 0; i < 4; i++) assert.equal((await s.post(req("getSlot"), ip(1))).status, 200);
  // Three items do not fit in the one slot left: the whole batch is refused and the slot stays.
  const batch = await s.post([req("getSlot", 1), req("getSlot", 2), req("getSlot", 3)], ip(2));
  assert.equal(batch.status, 429);
  assert.ok(Number(batch.headers.get("retry-after")) >= 1);
  assert.equal((await s.post(req("getSlot"), ip(3))).status, 200);
  assert.equal((await s.post(req("getSlot"), ip(3))).status, 429);
  assert.equal(s.calls.length, 5);
});

test("PUBLIC-RPC review: only valid, allowed items spend the global ceiling", async (t) => {
  const s = await serve(t, { "helius.test": answer }, {
    env: { RPC_PROXY_GLOBAL_RATE_MAX: "2" },
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
  });
  const ip = (n: number) => ({ "cf-connecting-ip": `203.0.113.${n}` });
  for (let n = 1; n <= 4; n++) {
    // No jsonrpc and no id: answered locally as invalid, never forwarded.
    const bad = await s.post([{ method: "getSlot" }, { jsonrpc: "2.0", method: "getSlot" }, req("requestAirdrop")], ip(n));
    assert.equal(bad.status, 200);
    assert.equal(bad.body[0].error.code, -32600);
    assert.equal(bad.body[2].error.code, -32601);
  }
  assert.equal((await s.post(req("getSlot"), ip(9))).status, 200);
  assert.equal((await s.post(req("getSlot"), ip(9))).status, 200);
  assert.equal((await s.post(req("getSlot"), ip(9))).status, 429);
  assert.equal(s.calls.length, 2);
});

test("PUBLIC-RPC review: a request the client's own budget refuses charges nothing", async (t) => {
  const s = await serve(t, { "helius.test": (b) => json(Array.isArray(b) ? b.map((x: any) => ({ jsonrpc: "2.0", id: x.id, result: 1 })) : { jsonrpc: "2.0", id: b.id, result: 1 }) }, {
    env: { RPC_PROXY_RATE_MAX: "3", RPC_PROXY_GLOBAL_RATE_MAX: "3" },
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
  });
  const a = { "cf-connecting-ip": "203.0.113.1" };
  // Four items exceed the client's three: refused whole, and neither its budget nor the ceiling moves.
  assert.equal((await s.post([req("getSlot", 1), req("getSlot", 2), req("getSlot", 3), req("getSlot", 4)], a)).status, 429);
  assert.equal((await s.post([req("getSlot", 1), req("getSlot", 2), req("getSlot", 3)], a)).status, 200);
  assert.equal((await s.post(req("getSlot"), a)).status, 429);
  assert.equal(s.calls.length, 1);
});

test("PUBLIC-RPC review: a request the global ceiling refuses leaves the client's own budgets untouched", async (t) => {
  let time = 40_000_000;
  const s = await serve(t, { "helius.test": answer }, {
    env: { RPC_PROXY_RATE_MAX: "2", RPC_PROXY_SEND_RATE_MAX: "1", RPC_PROXY_GLOBAL_RATE_MAX: "3" },
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
    now: () => time,
  });
  const ip = (n: number) => ({ "cf-connecting-ip": `203.0.113.${n}` });
  for (let i = 0; i < 3; i++) assert.equal((await s.post(req(i === 0 ? "getSlot" : "getHealth", i), { "cf-connecting-ip": `198.51.100.${i}` })).status, 200);
  // Half a window later another visitor keeps hitting the exhausted ceiling with reads and one signed send.
  time += 30_000;
  const tx = makeSignedTx(6_000);
  const send = () => s.post(req("sendTransaction", 1, [tx.b64, { encoding: "base64", maxRetries: 0 }]), ip(2));
  for (let i = 0; i < 5; i++) {
    assert.equal((await s.post(req("getSlot"), ip(2))).status, 429);
    assert.equal((await send()).status, 429);
  }
  assert.equal(s.calls.length, 3);
  // The ceiling resets with its own window; the visitor's budgets were never charged and are whole:
  // one new send and two reads.
  time += 31_000;
  assert.equal((await send()).status, 200);
  assert.equal((await s.post(req("getSlot"), ip(2))).status, 200);
  assert.equal((await s.post(req("getSlot"), ip(2))).status, 200);
  assert.equal(s.calls.length, 6);
});

test("PUBLIC-RPC review: the default ceiling keeps one measured web visitor (154 items a minute) under 10% of it", async (t) => {
  const s = await serve(t, { "helius.test": (b) => json((b as any[]).map((x) => ({ jsonrpc: "2.0", id: x.id, result: 1 }))) }, {
    configEnv: { TRUSTED_PROXY_PEER: "127.0.0.1" },
  });
  const batch = Array.from({ length: 10 }, (_, i) => req("getSlot", i));
  // 160 visitors, each well inside its own budget, forward 1600 items before the ceiling refuses.
  for (let n = 0; n < 160; n++) {
    const r = await s.post(batch, { "cf-connecting-ip": `10.1.${n >> 8}.${n & 255}` });
    assert.equal(r.status, 200, `visitor ${n}`);
  }
  assert.equal((await s.post(req("getSlot"), { "cf-connecting-ip": "10.2.0.1" })).status, 429);
});

test("fresh account reads cannot reuse a portfolio query or another signing check", async t => {
  let revision = 0;
  const respond = (body: any) => json({ jsonrpc: "2.0", id: body.id, result: ++revision });
  const s = await serve(t, { "helius.test": respond, "orbitflare.test": respond });
  const display = { "X-OpenSquadron-Projection": "1" };
  const get = async (id: number, headers?: Record<string,string>) =>
    (await s.post(req("getMultipleAccounts", id, [["vault"]]), headers)).body.result;
  assert.equal(await get(1, display), 1);
  assert.equal(await get(2, display), 1);
  assert.equal(await get(3), 2);
  assert.equal(await get(4), 3);
  assert.equal(await get(5, { "X-OpenSquadron-Projection": "0" }), 4);
  assert.equal(await get(6, display), 1);
});

test("a signing query must not join a pending portfolio request", async t => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let revision = 0;
  const respond = async (body: any) => {
    const result = ++revision;
    if (result === 1) { arrived.resolve(); await release.promise; }
    return json({ jsonrpc: "2.0", id: body.id, result });
  };
  const s = await serve(t, { "helius.test": respond, "orbitflare.test": respond });
  const read = req("getBalance", 10, ["vault"]);
  const display = s.post(read, { "X-OpenSquadron-Projection": "1" });
  await arrived.promise;
  try {
    const signing = await s.post({ ...read, id: 11 });
    assert.equal(signing.body.result, 2);
  } finally {
    release.resolve();
  }
  assert.equal((await display).body.result, 1);
});
