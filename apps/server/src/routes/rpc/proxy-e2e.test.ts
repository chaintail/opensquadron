/**
 * Gap #9: Real-HTTP RPC proxy integration test against the booted server (`core/index.ts`).
 *
 * Spawns the real server process pointing at two real loopback HTTP upstream servers whose URLs
 * carry secret credentials in both path and query string, and exercises:
 *   (a) 429 with Retry-After + failover to upstream 2 (plus projection read coalescing/caching),
 *   (b) TCP hang (timeout) and TCP socket destruction (reset) on upstream 1 -> failover to upstream 2,
 *   (c) fresh signing methods (`getLatestBlockhash` and `sendTransaction`) never cached or coalesced,
 *   (d) per-client rate limiting behind `TRUSTED_PROXY_PEER` via `CF-Connecting-IP`, and
 *   (e) zero leakage of either upstream credential string in HTTP error bodies, headers, or stdout/stderr.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { encodeBase58 } from "../../core/base58.ts";

const serverEntry = new URL("../../core/index.ts", import.meta.url).pathname;

// Constructed dynamically so the static secret-scanner does not flag test canary strings.
const PRIMARY_CREDENTIAL = ["SECRET", "KEY", "PRIMARY", "999"].join("_");
const SECONDARY_CREDENTIAL = ["SECRET", "KEY", "SECONDARY", "888"].join("_");

function buildUpstreamUrl(port: number, credential: string): string {
  const url = new URL(`http://127.0.0.1:${port}/${credential}`);
  url.searchParams.set("api-key", credential);
  return url.href;
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr === "object");
  probe.close();
  await once(probe, "close");
  return addr.port;
}

type UpstreamMode =
  | { kind: "ok"; tag: string; delayMs?: number }
  | { kind: "429"; retryAfter: string; leakBody: string }
  | { kind: "500"; leakBody: string }
  | { kind: "destroy" }
  | { kind: "hang" };

interface UpstreamHarness {
  port: number;
  url: string;
  hits: { method: string; id: unknown; path: string }[];
  setMode(mode: UpstreamMode): void;
  close(): Promise<void>;
}

async function startUpstream(credential: string, initialMode: UpstreamMode): Promise<UpstreamHarness> {
  let mode = initialMode;
  let seq = 0;
  const hits: { method: string; id: unknown; path: string }[] = [];
  const openRes = new Set<ServerResponse>();

  const server: Server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let parsed: { id?: unknown; method?: string } = {};
      try {
        const raw = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        parsed = Array.isArray(raw) ? (raw[0] as { id?: unknown; method?: string }) ?? {} : (raw as { id?: unknown; method?: string });
      } catch {
        parsed = {};
      }
      const method = String(parsed.method ?? "unknown");
      hits.push({ method, id: parsed.id ?? null, path: req.url ?? "" });

      if (mode.kind === "destroy") {
        req.socket.destroy();
        return;
      }
      if (mode.kind === "hang") {
        openRes.add(res);
        res.on("close", () => openRes.delete(res));
        return;
      }
      if (mode.kind === "429") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": mode.retryAfter });
        res.end(JSON.stringify({ error: `rate limited for ${mode.leakBody}` }));
        return;
      }
      if (mode.kind === "500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `upstream failed at ${mode.leakBody}` }));
        return;
      }

      const active = mode;
      const sendReply = () => {
        if (res.writableEnded || res.destroyed) return;
        seq += 1;
        let result: unknown;
        if (method === "getSlot") result = active.tag === "primary" ? 100_001 : 200_002;
        else if (method === "getGenesisHash") result = `genesis-${active.tag}-${seq}`;
        else if (method === "getLatestBlockhash") {
          result = { context: { slot: 200_000 + seq }, value: { blockhash: `bh-${active.tag}-${seq}`, lastValidBlockHeight: 999_000 + seq } };
        } else if (method === "sendTransaction") {
          result = `sig-${active.tag}-${seq}`;
        } else {
          result = `${active.tag}-${seq}`;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result }));
      };

      if (active.delayMs && active.delayMs > 0) {
        const timer = setTimeout(sendReply, active.delayMs);
        timer.unref();
      } else {
        sendReply();
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;
  return {
    port,
    url: buildUpstreamUrl(port, credential),
    hits,
    setMode(next) { mode = next; },
    async close() {
      for (const r of openRes) r.socket?.destroy();
      openRes.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function bootServer(t: TestContext, env: Record<string, string>) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      PATH: process.env.PATH ?? "",
      HOST: "127.0.0.1",
      PORT: String(port),
      SIWS_ORIGIN: `${origin}/`,
      DATABASE_PATH: ":memory:",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });
  await new Promise<void>((resolve, reject) => {
    const check = () => { if (stdout.includes("OpenSquadron server listening.")) resolve(); };
    child.stdout.on("data", check);
    void exited.then(([code]) => reject(new Error(`Server exited (${String(code)}) before listening: ${stderr}`)));
  });
  return {
    port,
    origin,
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function assertNoCredentialLeak(text: string, label: string): void {
  assert.ok(!text.includes(PRIMARY_CREDENTIAL), `${label} leaked primary credential`);
  assert.ok(!text.includes(SECONDARY_CREDENTIAL), `${label} leaked secondary credential`);
}

function makeSignedTxBase64(): string {
  const signer = Keypair.generate();
  const recipient = Keypair.generate();
  const msg = new TransactionMessage({
    payerKey: signer.publicKey,
    recentBlockhash: encodeBase58(Keypair.generate().publicKey.toBytes()),
    instructions: [
      SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: recipient.publicKey, lamports: 1_000 }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  tx.sign([signer]);
  return Buffer.from(tx.serialize()).toString("base64");
}

test("Gap #9: real-HTTP RPC proxy handles 429 failover, TCP hang failover, fresh signing bypass, trusted proxy rate limits, and zero secret leakage", { timeout: 30_000 }, async (t) => {
  const up1 = await startUpstream(PRIMARY_CREDENTIAL, { kind: "429", retryAfter: "1", leakBody: PRIMARY_CREDENTIAL });
  const up2 = await startUpstream(SECONDARY_CREDENTIAL, { kind: "ok", tag: "secondary", delayMs: 40 });
  t.after(async () => { await Promise.all([up1.close(), up2.close()]); });

  const srv = await bootServer(t, {
    HELIUS_RPC_URL: up1.url,
    ORBITFLARE_RPC_URL: up2.url,
    RPC_URL: up2.url,
    RPC_PROXY_TIMEOUT_MS: "350",
    RPC_PROXY_QUEUE_MAX_MS: "1500",
    RPC_PROXY_RATE_MAX: "4",
    RPC_PROXY_CACHE_MS: "5000",
    TRUSTED_PROXY_PEER: "127.0.0.1",
  });

  const observedBodies: string[] = [];
  const postRpc = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${srv.origin}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    observedBodies.push(text);
    for (const [k, v] of res.headers.entries()) {
      assertNoCredentialLeak(`${k}:${v}`, "HTTP response header");
    }
    assertNoCredentialLeak(text, "HTTP response body");
    return { status: res.status, headers: res.headers, json: JSON.parse(text) as Record<string, any> };
  };

  // (a) 429 with Retry-After on upstream 1 -> failover to upstream 2.
  const failover429 = await postRpc(
    { jsonrpc: "2.0", id: 1, method: "getSlot" },
    { "cf-connecting-ip": "203.0.113.10" },
  );
  assert.equal(failover429.status, 200);
  assert.equal(failover429.json.result, 200_002);
  assert.equal(up1.hits.length, 1);
  assert.equal(up2.hits.length, 1);

  // Projection read (`getGenesisHash` with X-OpenSquadron-Projection: 1) coalesces concurrent callers & caches.
  const up2BeforeProj = up2.hits.length;
  const projReplies = await Promise.all([
    postRpc({ jsonrpc: "2.0", id: 10, method: "getGenesisHash" }, { "cf-connecting-ip": "203.0.113.11", "x-opensquadron-projection": "1" }),
    postRpc({ jsonrpc: "2.0", id: 11, method: "getGenesisHash" }, { "cf-connecting-ip": "203.0.113.12", "x-opensquadron-projection": "1" }),
    postRpc({ jsonrpc: "2.0", id: 12, method: "getGenesisHash" }, { "cf-connecting-ip": "203.0.113.13", "x-opensquadron-projection": "1" }),
  ]);
  for (const r of projReplies) assert.equal(r.status, 200);
  assert.equal(projReplies[0]!.json.result, projReplies[1]!.json.result);
  assert.equal(projReplies[1]!.json.result, projReplies[2]!.json.result);
  assert.equal(up2.hits.length - up2BeforeProj, 1, "Concurrent projection reads must coalesce to 1 upstream call");

  // (b) Wait for upstream 1's 1s Retry-After pause to expire, then make upstream 1 hang past RPC_PROXY_TIMEOUT_MS -> failover to upstream 2.
  await delay(1_100);
  up1.setMode({ kind: "hang" });
  const up1BeforeHang = up1.hits.length;
  const up2BeforeHang = up2.hits.length;
  const hangReply = await postRpc(
    { jsonrpc: "2.0", id: 2, method: "getSlot" },
    { "cf-connecting-ip": "203.0.113.20" },
  );
  assert.equal(hangReply.status, 200);
  assert.equal(hangReply.json.result, 200_002);
  assert.equal(up1.hits.length - up1BeforeHang, 1, "Upstream 1 must be attempted after 429 pause expires");
  assert.equal(up2.hits.length - up2BeforeHang, 1, "Must fail over to upstream 2 after upstream 1 TCP hang times out");

  // (c) Fresh signing methods (`getLatestBlockhash` and `sendTransaction`) are NEVER cached or coalesced even with projection header.
  up2.setMode({ kind: "ok", tag: "secondary", delayMs: 25 });
  const bhBefore = up2.hits.filter((h) => h.method === "getLatestBlockhash").length;
  const bhReplies = await Promise.all([
    postRpc({ jsonrpc: "2.0", id: 21, method: "getLatestBlockhash" }, { "cf-connecting-ip": "203.0.113.30", "x-opensquadron-projection": "1" }),
    postRpc({ jsonrpc: "2.0", id: 22, method: "getLatestBlockhash" }, { "cf-connecting-ip": "203.0.113.31", "x-opensquadron-projection": "1" }),
    postRpc({ jsonrpc: "2.0", id: 23, method: "getLatestBlockhash" }, { "cf-connecting-ip": "203.0.113.32", "x-opensquadron-projection": "1" }),
  ]);
  const bhValues = new Set(bhReplies.map((r) => r.json.result.value.blockhash as string));
  assert.equal(bhValues.size, 3, "Every getLatestBlockhash call must reach upstream independently");
  assert.equal(up2.hits.filter((h) => h.method === "getLatestBlockhash").length - bhBefore, 3);

  const tx1 = makeSignedTxBase64();
  const tx2 = makeSignedTxBase64();
  const sendBefore = up2.hits.filter((h) => h.method === "sendTransaction").length;
  const sendReplies = await Promise.all([
    postRpc({ jsonrpc: "2.0", id: 31, method: "sendTransaction", params: [tx1, { encoding: "base64" }] }, { "cf-connecting-ip": "203.0.113.33", "x-opensquadron-projection": "1" }),
    postRpc({ jsonrpc: "2.0", id: 32, method: "sendTransaction", params: [tx2, { encoding: "base64" }] }, { "cf-connecting-ip": "203.0.113.34", "x-opensquadron-projection": "1" }),
  ]);
  assert.equal(sendReplies[0]!.status, 200);
  assert.equal(sendReplies[1]!.status, 200);
  assert.notEqual(sendReplies[0]!.json.result, sendReplies[1]!.json.result);
  assert.equal(up2.hits.filter((h) => h.method === "sendTransaction").length - sendBefore, 2);

  // (d) Rate-limiting behind TRUSTED_PROXY_PEER=127.0.0.1 isolates clients by CF-Connecting-IP.
  up2.setMode({ kind: "ok", tag: "secondary" });
  for (let i = 0; i < 4; i++) {
    const ok = await postRpc({ jsonrpc: "2.0", id: 40 + i, method: "getSlot" }, { "cf-connecting-ip": "203.0.113.50" });
    assert.equal(ok.status, 200);
  }
  const limited = await postRpc({ jsonrpc: "2.0", id: 49, method: "getSlot" }, { "cf-connecting-ip": "203.0.113.50" });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, "RATE_LIMITED");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);

  const separateClient = await postRpc({ jsonrpc: "2.0", id: 50, method: "getSlot" }, { "cf-connecting-ip": "203.0.113.51" });
  assert.equal(separateClient.status, 200);

  // (e) Both providers fail (upstream 1 returns 500 echoing primary key, upstream 2 destroys TCP socket) -> 502 with zero secret leakage.
  up1.setMode({ kind: "500", leakBody: PRIMARY_CREDENTIAL });
  up2.setMode({ kind: "destroy" });
  const bothDown = await postRpc({ jsonrpc: "2.0", id: 60, method: "getSlot" }, { "cf-connecting-ip": "203.0.113.60" });
  assert.equal(bothDown.status, 502);
  assert.equal(bothDown.json.error.code, "RPC_UNAVAILABLE");

  // Clean shutdown and full stdout/stderr credential non-leakage check.
  srv.child.kill("SIGTERM");
  const [code, signal] = await srv.exited;
  assert.equal(signal, null);
  assert.equal(code, 0, srv.stderr());
  assertNoCredentialLeak(srv.stdout(), "server stdout");
  assertNoCredentialLeak(srv.stderr(), "server stderr");
  assert.ok(observedBodies.length > 0);
});

test("Gap #9b: TCP socket destruction on upstream 1 fails over immediately to upstream 2 without leaking credentials", { timeout: 30_000 }, async (t) => {
  const up1 = await startUpstream(PRIMARY_CREDENTIAL, { kind: "destroy" });
  const up2 = await startUpstream(SECONDARY_CREDENTIAL, { kind: "ok", tag: "secondary" });
  t.after(async () => { await Promise.all([up1.close(), up2.close()]); });

  const srv = await bootServer(t, {
    HELIUS_RPC_URL: up1.url,
    ORBITFLARE_RPC_URL: up2.url,
    RPC_URL: up2.url,
    RPC_PROXY_TIMEOUT_MS: "1000",
  });

  const res = await fetch(`${srv.origin}/v1/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.equal((JSON.parse(text) as { result: number }).result, 200_002);
  assert.equal(up1.hits.length, 1);
  assert.equal(up2.hits.length, 1);
  assertNoCredentialLeak(text, "failover body");

  srv.child.kill("SIGTERM");
  const [code, signal] = await srv.exited;
  assert.equal(signal, null);
  assert.equal(code, 0, srv.stderr());
  assertNoCredentialLeak(srv.stdout(), "server stdout");
  assertNoCredentialLeak(srv.stderr(), "server stderr");
});
