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
import { createRpcRouter, isAllowedMethod, providersFromEnv } from "./index.ts";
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

async function serve(t: TestContext, handlers: Record<string, Handler>, extra: { env?: NodeJS.ProcessEnv; now?: () => number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "srv07-"));
  const runtime = await createApp(config(), { routesDirectory: join(dir, "none") });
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
  const post = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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

test("a batch keeps order and ids, refuses disallowed items and forwards the rest as one call", async (t) => {
  const s = await serve(t, {
    "helius.test": (b) => json((b as any[]).reverse().map((x) => ({ jsonrpc: "2.0", id: x.id, result: x.method }))),
  });
  const r = await s.post([req("getSlot", "x"), req("requestAirdrop", "y", ["a", 1]), req("getVersion", "x")]);
  assert.deepEqual(r.body, [
    { jsonrpc: "2.0", id: "x", result: "getSlot" },
    { jsonrpc: "2.0", id: "y", error: { code: -32601, message: "Method not allowed." } },
    { jsonrpc: "2.0", id: "x", result: "getVersion" },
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
