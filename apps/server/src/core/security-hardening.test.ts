import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "./app.ts";
import { createSafeAccountReader, loadConfig, parseVaultIndexes, resolveSecondaryRpcUrl } from "./config.ts";
import { ServerSecret } from "../agent-host/keys/secret.ts";
import { AuthStore } from "../mcp-host/auth/store.ts";
import { resolveServerCoinGeckoPlan } from "../routes/market/coingecko.ts";

test("createSafeAccountReader strips RPC credentials/path from endpoint and enforces redirect: error", async () => {
  let seenRedirect: RequestRedirect | undefined;
  const queryKey = ["api", "key"].join("-");
  const token = ["redacted", "value"].join("-");
  const reader = createSafeAccountReader(
    `https://rpc.example/private-path?${queryKey}=${token}`,
    5_000,
    async (_url, init) => {
      seenRedirect = init?.redirect;
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { context: { slot: 123 }, value: [null] },
      });
    },
  );
  const res = await reader.read(["7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"]);
  assert.equal(seenRedirect, "error");
  assert.equal(res.endpoint, "https://rpc.example");
  assert.ok(!res.endpoint.includes(token));
  assert.ok(!res.endpoint.includes("private-path"));
});

test("parseVaultIndexes handles empty strings cleanly and rejects trailing commas", () => {
  assert.deepEqual(parseVaultIndexes(undefined), []);
  assert.deepEqual(parseVaultIndexes(""), []);
  assert.deepEqual(parseVaultIndexes("   "), []);
  assert.deepEqual(parseVaultIndexes("0, 2, 10"), [0, 2, 10]);
  assert.throws(() => parseVaultIndexes("1,"), /Invalid READ_VAULT_INDEXES/);
  assert.throws(() => parseVaultIndexes("256"), /Invalid READ_VAULT_INDEXES/);
});

test("resolveSecondaryRpcUrl honors ORBITFLARE_RPC_URL when READ_RPC_SECONDARY is unset", () => {
  assert.equal(
    resolveSecondaryRpcUrl("https://primary.example", { ORBITFLARE_RPC_URL: "https://orbit.example/key" }),
    "https://orbit.example/key",
  );
  assert.equal(
    resolveSecondaryRpcUrl("https://primary.example", {
      READ_RPC_SECONDARY: "https://secondary.example",
      ORBITFLARE_RPC_URL: "https://orbit.example/key",
    }),
    "https://secondary.example",
  );
});

test("resolveServerCoinGeckoPlan evicts rejected detections so transient failures recover", async () => {
  const core = { config: { rpcUrl: "https://rpc.invalid", rpcTimeoutMs: 1000 } } as never;
  let attempts = 0;
  const flakyFetch = (async () => {
    attempts++;
    if (attempts === 1) throw new Error("temporary network blip");
    return Response.json({ plan: "Pro", rate_limit_request_per_minute: 500 }, { status: 200 });
  }) as unknown as typeof fetch;

  const cgInput = { apiKey: ["transient", "probe"].join("-") };
  await assert.rejects(
    resolveServerCoinGeckoPlan(core, cgInput, { fetch: flakyFetch }),
  );
  const plan = await resolveServerCoinGeckoPlan(core, cgInput, { fetch: flakyFetch });
  assert.equal(plan, "pro");
  assert.equal(attempts, 2);
});

test("POST /oauth/authorize is rejected with 405 Allow: GET before oidc-provider callback", async (t) => {
  const config = loadConfig({
    PORT: "27461",
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://app.opensquadron.com",
    RPC_URL: "https://api.mainnet-beta.solana.com",
  });
  const runtime = await createApp(config, { mcp: { cookieKeys: ["a".repeat(32)] } });
  t.after(() => runtime.close());
  const app = express();
  app.use(runtime.app);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "client_id=test&response_type=code",
  });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");
});

test("AuthStore.prune removes stale ungranted clients while preserving granted ones", async () => {
  const db = new DatabaseSync(":memory:");
  let now = 1_800_000_000_000;
  const store = new AuthStore(db, () => now);
  const oldIssuedAt = Math.floor((now - 8 * 24 * 3600 * 1000) / 1000);
  await store.adapter("Client").upsert("stale-client", { client_id: "stale-client", client_id_issued_at: oldIssuedAt });
  await store.adapter("Client").upsert("granted-client", { client_id: "granted-client", client_id_issued_at: oldIssuedAt });
  await store.adapter("Grant").upsert("grant-1", { clientId: "granted-client" }, 3600);
  store.prune();
  assert.equal(await store.adapter("Client").find("stale-client"), undefined);
  assert.ok(await store.adapter("Client").find("granted-client"));
  db.close();
});

test("ServerSecret.open rejects malformed salt/iv/tag dimensions", () => {
  const secret = ServerSecret.fromBytes(new Uint8Array(32).fill(7));
  const multisig = "11111111111111111111111111111111";
  const agent = "22222222222222222222222222222222";
  const sealed = secret.seal(multisig, agent, Buffer.from("secret-material"));
  assert.equal(secret.open(multisig, agent, sealed).toString(), "secret-material");
  assert.throws(() => secret.open(multisig, agent, { ...sealed, salt: Buffer.alloc(16).toString("base64") }));
  assert.throws(() => secret.open(multisig, agent, { ...sealed, iv: Buffer.alloc(8).toString("base64") }));
  assert.throws(() => secret.open(multisig, agent, { ...sealed, tag: Buffer.alloc(12).toString("base64") }));
});
