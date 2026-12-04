import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import type { AccountInfo, ProgramAccountFilter } from "@opensquadron/contracts";
import { LIVE_MULTISIG, testSource } from "./testsupport/source.ts";

test("production live entry bundles for browsers without test data or server code", async () => {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
    bundle: true, write: false, format: "esm", platform: "browser", metafile: true, logLevel: "silent" });
  const inputs = Object.keys(bundle.metafile!.inputs);
  assert.ok(inputs.length > 0);
  assert.ok(inputs.every(p => !/[/\\](fixture|fixtures|testkit|server)[/\\]/.test(p) && !p.includes("test-source")));
  assert.ok(!/CMC_PRO_API_KEY|COINGECKO_KEY|HELIUS_KEY/.test(bundle.outputFiles[0]!.text));
});

test("live hooks run in Chromium using two verified RPC transports", async () => {
  const source = testSource();
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("./browser-probe.ts", import.meta.url))],
    bundle: true, write: false, format: "iife", platform: "browser", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' } });
  const browser = await chromium.launch({ headless: true });
  const wire = (a: AccountInfo | null) => a ? { owner: a.owner, lamports: a.lamports, executable: a.executable, data: [a.dataB64, "base64"] } : null;
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    const hosts = new Set<string>();
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (url.hostname === "live.test") return route.fulfill({ body: '<div id="root"></div>', contentType: "text/html" });
      if (url.hostname === "lite-api.jup.ag") return route.fulfill({ headers, contentType: "application/json", body:
        '{"So11111111111111111111111111111111111111112":{"usdPrice":138.20},"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v":{"usdPrice":1}}' });
      if (!["rpc-a.test", "rpc-b.test"].includes(url.hostname)) return route.abort();
      hosts.add(url.hostname);
      const raw: unknown = route.request().postDataJSON();
      async function reply(request: { id: number; method: string; params: unknown[] }) {
        let value: unknown;
        if (request.method === "getMultipleAccounts") value = (request.params[0] as string[]).map(a => wire(source.store.get(a) ?? null));
        else if (request.method === "getProgramAccounts") {
          const config = request.params[1] as { filters: ({ memcmp: { offset: number; bytes: string } } | { dataSize: number })[] };
          const filters: ProgramAccountFilter[] = config.filters.map(f => "memcmp" in f ? { memcmp: { offset: f.memcmp.offset, bytesB58: f.memcmp.bytes } } : f);
          value = (await source.rpc.getProgramAccounts(request.params[0] as string, filters)).map(a => ({ pubkey: a.address, account: wire(a) }));
        } else if (request.method === "getTokenAccountsByOwner") {
          const owner = request.params[0] as string;
          const program = (request.params[1] as { programId: string }).programId;
          value = (await source.rpc.getTokenBalances(owner)).filter(t => t.tokenProgram === program).map(t => ({ pubkey: t.account, account: wire(source.store.get(t.account)!) }));
        } else throw new Error(`Unexpected RPC: ${request.method}`);
        return { jsonrpc: "2.0", id: request.id, result: { context: { slot: 100 }, value } };
      }
      const body = Array.isArray(raw) ? await Promise.all(raw.map(reply)) : await reply(raw as Parameters<typeof reply>[0]);
      return route.fulfill({ headers, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto("https://live.test");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    assert.deepEqual(errors, []);
    await page.evaluate(multisig => window.liveProbe.start(multisig), LIVE_MULTISIG);
    await page.waitForFunction(() => Object.keys(window.liveProbe.states).length === 4 && Object.values(window.liveProbe.states).every(s => s.status !== "pending"));
    const states = await page.evaluate(() => window.liveProbe.states);
    assert.deepEqual(errors, []);
    assert.ok(Object.values(states).every(s => s.status === "success"), JSON.stringify(states));
    assert.deepEqual([...hosts].sort(), ["rpc-a.test", "rpc-b.test"]);
  } finally { await browser.close(); }
});
