/** Explicit integration instrument. Build once, then run --offline or --mainnet [--relay]. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, extname, dirname, relative, sep } from "node:path";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { decodeMultisig } from "@opensquadron/squads";
import type { AccountInfo, SquadronSnapshot } from "@opensquadron/contracts";

const started = performance.now();
const live = process.argv.includes("--mainnet");
const relay = process.argv.includes("--relay");
const domOnly = process.argv.includes("--dom-only");
assert.ok(live || process.argv.includes("--offline"), "Choose --offline or --mainnet explicitly");
assert.ok(!relay || live, "The relay is only for explicit mainnet reads");
const directory = resolve(process.env.WEB_WIRE_RECEIPTS ?? "/tmp/web-wire-evidence");
mkdirSync(directory, { recursive: true });
const dist = resolve(process.env.WEB_WIRE_DIST ?? "apps/web/dist");
// Resolve the original source-map paths relative to their build directory,
// then compare with this checkout. Never read source from another worktree.
const buildRoot = resolve(process.env.WEB_WIRE_SOURCE_ROOT ?? ".");
const shellRoot = resolve(buildRoot, "apps/web/src/app") + sep;
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const mode = live ? relay ? "mainnet-relay" : "mainnet" : "offline";
const passed: string[] = [];
const outputs: Record<string, string> = {};
const inputs: Record<string, string> = {};
const errors: string[] = [];
const layouts: { width: number; chipHeight: number; linkHeights: number[] }[] = [];
const requests: { endpoint: string; upstream?: string; method: string; status?: number; accountHash?: string }[] = [];
const reads = new Map<string, AccountInfo>();
const endpoints = live ? ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]
  : ["https://rpc-a.test", "https://rpc-b.test"];
const recorded = JSON.parse(readFileSync("packages/squads/src/read/evidence/mainnet.json", "utf8")) as {
  results: { snapshot: SquadronSnapshot; accounts: AccountInfo[] }[];
};
const control = recorded.results[0]!;
const multisig = control.snapshot.multisig;
const accounts = new Map(control.accounts.map(account => [account.address, account]));
const wire = (a: AccountInfo | null | undefined) => a ? { owner: a.owner, lamports: a.lamports, executable: a.executable, data: [a.dataB64, "base64"] } : null;
const server = createServer((request, response) => {
  const pathname = new URL(request.url!, "http://localhost").pathname;
  if (relay && pathname === "/v1/rpc") {
    // Test-only transport for the optional server path. Forward raw bytes, with no cache or key.
    void (async () => {
      assert.equal(request.method, "POST");
      let body = "";
      for await (const chunk of request) { body += String(chunk); assert.ok(body.length < 65_536); }
      const rpc = JSON.parse(body) as { method: string };
      assert.ok(["getMultipleAccounts", "getProgramAccounts"].includes(rpc.method), `Relay refused ${rpc.method}`);
      const upstream = await fetch(endpoints[0]!, { method: "POST", headers: { "content-type": "application/json" },
        body, redirect: "error", signal: AbortSignal.timeout(25_000) });
      response.writeHead(upstream.status, { "content-type": "application/json" });
      response.end(await upstream.text());
    })().catch(error => { errors.push(String(error)); response.writeHead(502).end(); });
    return;
  }
  let path = resolve(dist, `.${decodeURIComponent(pathname)}`);
  if (path !== dist && !path.startsWith(`${dist}/`)) { response.writeHead(403).end(); return; }
  if (!extname(path)) path = resolve(dist, "index.html");
  try {
    const body = readFileSync(path);
    response.setHeader("Content-Type", ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" } as Record<string, string>)[extname(path)] ?? "application/octet-stream");
    response.end(body);
  } catch { response.writeHead(404).end(); }
});
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let failure: string | undefined;
let browserEndpoints = [...endpoints];
const check = (condition: unknown, name: string) => { assert.ok(condition, name); passed.push(name); };
async function inspectWatch(page: Page, members: string[]) {
  const width = page.viewportSize()!.width;
  const main = page.getByRole("main");
  const region = main.getByRole("region", { name: "Watched squadron", exact: true });
  const identity = page.getByRole("button", { name: /Watch only/ });
  check(await main.getByRole("heading", { level: 1 }).isVisible() &&
    await region.getByRole("heading", { level: 2, name: "Squadron on Mainnet", exact: true }).isVisible() &&
    await region.getByRole("heading", { level: 3, name: `Members (${members.length})`, exact: true }).isVisible(),
    `${width} px watch region, selected network, total membership and heading order`);
  const links = region.getByRole("link");
  const names = [multisig, ...members];
  check(await links.count() === names.length && (await Promise.all(names.map(name =>
    region.getByRole("link", { name, exact: true }).isVisible()))).every(Boolean),
    `${width} px named squadron and member links`);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const chip = await identity.boundingBox();
  check(chip && chip.width >= 44 && chip.height >= 44 && chip.x >= 0 && chip.x + chip.width <= width,
    `${width} px watch control fits header with a 44 px target`);
  const boxes = await links.evaluateAll(nodes => nodes.map(el => {
    const { left, right, top, bottom, height } = el.getBoundingClientRect();
    return { left, right, top, bottom, height };
  }));
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth) &&
    boxes.every((box, index) => box.left >= 0 && box.right <= width && box.height > 0 &&
      (!index || boxes[index - 1]!.bottom <= box.top)), `${width} px addresses fit without overlap`);
  layouts.push({ width, chipHeight: chip!.height, linkHeights: boxes.map(box => box.height) });
  await identity.focus();
  await page.keyboard.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Watching", exact: true });
  await sheet.getByRole("button", { name: "Stop watching", exact: true }).waitFor();
  check(await sheet.evaluate(el => el.contains(document.activeElement)), `${width} px keyboard opens and focuses the watch dialog`);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  check(await identity.evaluate(el => el === document.activeElement), `${width} px Escape restores watch control focus`);
}
/** Connection settings open from the identity sheet, the header's one control. */
async function openConnection(page: Page) {
  await page.getByTestId("identity-button").first().click();
  await page.getByRole("button", { name: "Connection settings", exact: true }).click();
}
async function connection(page: Page, secondary: string) {
  await openConnection(page);
  await page.getByLabel("Second RPC endpoint", { exact: true }).fill(secondary);
  await page.getByRole("button", { name: "Save connection", exact: true }).click();
}
try {
  const sources: string[] = [];
  for (const entry of readdirSync(resolve(dist, "assets"))) {
    const path = resolve(dist, "assets", entry), data = readFileSync(path);
    outputs[path] = sha(data);
    if (entry.endsWith(".js.map")) {
      const map = JSON.parse(data.toString()) as { sourceRoot?: string; sources: string[]; sourcesContent: string[] };
      sources.push(...map.sources);
      for (const [index, source] of map.sources.entries()) {
        const original = resolve(dirname(path), map.sourceRoot ?? "", source);
        if (!original.startsWith(shellRoot)) continue;
        const input = resolve(relative(buildRoot, original));
        const content = readFileSync(input, "utf8");
        assert.equal(content, map.sourcesContent[index], `Stale release input: ${input}`);
        inputs[input] = sha(content);
      }
    }
    if (entry.endsWith(".js")) check(!/Fixture Squadron|createFixtureProvider|CMC_PRO_API_KEY|COINGECKO_KEY|HELIUS_KEY/.test(data.toString()), `release content: ${entry}`);
  }
  check(sources.some(source => source.endsWith("/data/live/provider.ts")), "release includes live provider");
  check(!sources.some(source => /\/(fixture|testkit|server|testsupport)\/|devProvider\.ts/.test(source)), "release excludes development data and server code");
  check(sources.filter(source => source.endsWith("/buffer/index.js")).length === 1, "release contains one shared Buffer implementation");
  check(Object.keys(inputs).length > 0, "release sources match current shell inputs");
  // No ports declaration exists; use the repository's configured preview port unless overridden.
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(Number(process.env.WEB_WIRE_PORT ?? "4173"), "127.0.0.1", done); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const relayEndpoint = `${base}/v1/rpc`;
  if (relay) browserEndpoints = [relayEndpoint, endpoints[1]!];
  browser = await chromium.launch({ headless: true, executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  // Initialize settings in the UI, rather than bypassing the store used by the release app.
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  const pending: Promise<void>[] = [];
  page.on("response", response => {
    const request = response.request();
    const isRelay = relay && request.url() === relayEndpoint;
    if (!live || request.method() !== "POST" || (!isRelay && !endpoints.includes(new URL(request.url()).origin))) return;
    pending.push((async () => {
      const body = request.postDataJSON() as { method: string; params: unknown[] };
      const row = { endpoint: request.url(), ...(isRelay ? { upstream: endpoints[0] } : {}), method: body.method, status: response.status() } as (typeof requests)[number];
      requests.push(row);
      if (body.method !== "getMultipleAccounts" || (body.params[0] as string[])[0] !== multisig || !response.ok()) return;
      const json = JSON.parse((await response.text()).replace(/("lamports"\s*:\s*)(\d+)/g, '$1"$2"'));
      const account = json.result?.value[0];
      if (!account) return;
      reads.set(isRelay ? endpoints[0]! : new URL(request.url()).origin, { address: multisig, owner: account.owner, lamports: account.lamports,
        executable: account.executable, dataB64: account.data[0], slot: json.result.context.slot });
      row.accountHash = sha(Buffer.from(account.data[0], "base64"));
    })().catch(error => { errors.push(String(error)); }));
  });
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === base) return route.continue();
    const hosts = [...endpoints, "https://rpc-mismatch.test"];
    if (!hosts.includes(url.origin)) { errors.push(`Unexpected network request: ${url.origin}`); return route.abort(); }
    if (request.method() === "OPTIONS") return live ? route.continue() : route.fulfill({ status: 204,
      headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" } });
    const body = request.postDataJSON() as { id: number; method: string; params: unknown[] };
    if (!["getMultipleAccounts", "getProgramAccounts"].includes(body.method)) {
      errors.push(`Refused RPC method: ${body.method}`); return route.abort();
    }
    if (live) return route.continue();
    requests.push({ endpoint: url.origin, method: body.method });
    let value: unknown;
    if (body.method === "getMultipleAccounts") value = (body.params[0] as string[]).map(key => {
      const result = wire(accounts.get(key));
      if (result && url.hostname === "rpc-mismatch.test") result.data[0] = Buffer.from("different account bytes").toString("base64");
      return result;
    });
    else value = [...accounts.values()].filter(a => a.address !== multisig).map(a => ({ pubkey: a.address, account: wire(a) }));
    return route.fulfill({ contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body:
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { context: { slot: control.snapshot.slot }, value } }) });
  });
  // "/" is the landing screen; the shell shows the watched address at /watch.
  await page.goto(`${base}/watch`);
  check(await page.evaluate(() => {
    const bytes = globalThis.Buffer.alloc(8);
    bytes.writeBigUInt64LE(18446744073709551615n);
    return bytes.toString("hex") === "ffffffffffffffff" && bytes.readBigUInt64LE() === 18446744073709551615n;
  }), "browser Buffer preserves exact u64 bytes");
  await openConnection(page);
  await page.getByLabel("Primary RPC endpoint", { exact: true }).fill(browserEndpoints[0]!);
  await page.getByLabel("Second RPC endpoint", { exact: true }).fill(browserEndpoints[1]!);
  if (relay) await page.getByLabel("Server URL (optional)", { exact: true }).fill(base);
  await page.getByRole("button", { name: "Save connection", exact: true }).click();
  await page.getByTestId("identity-button").click();
  await page.getByLabel("Watch an address", { exact: true }).fill(multisig);
  await page.getByRole("button", { name: "Watch", exact: true }).click();
  await page.getByTestId("squadron-threshold").waitFor({ timeout: 90_000 });
  await Promise.all(pending);
  let expected = {
    threshold: control.snapshot.threshold,
    voters: control.snapshot.members.filter(member => member.vote).length,
    members: control.snapshot.members.map(member => member.key),
  };
  if (live) {
    check(reads.size === 2, "mainnet account received from both independent hosts");
    const [a, b] = [...reads.values()];
    check(a!.dataB64 === b!.dataB64 && a!.owner === b!.owner, "mainnet account bytes match");
    const decoded = decodeMultisig(a!);
    expected = {
      threshold: decoded.threshold,
      voters: decoded.members.filter(member => (member.permissions.mask & 2) !== 0).length,
      members: decoded.members.map(member => member.key.toBase58()),
    };
  }
  const quorum = `${expected.threshold} of ${expected.voters} ${expected.voters === 1 ? "voter" : "voters"} must approve`;
  check((await page.getByTestId("squadron-threshold").textContent()) === quorum, "threshold and eligible voters match chain account");
  check(await page.getByRole("region", { name: "Watched squadron" })
    .getByRole("heading", { name: "Squadron on Mainnet", exact: true }).isVisible(), "watch names the selected network");
  const displayed = await page.getByTestId("squadron-members").locator("a").allTextContents();
  check(JSON.stringify(displayed) === JSON.stringify(expected.members), "all members match chain account");
  check((await page.getByTestId("identity-button").textContent())!.includes("Watch only"), "watch mode without a wallet");
  const store = await page.evaluate(() => JSON.parse(localStorage.getItem("opensquadron.settings.v1")!));
  check(store.rpcPrimary === browserEndpoints[0] && store.rpcSecondary === browserEndpoints[1] && store.serverUrl === (relay ? base : ""), "settings store supplies both endpoints and optional server URL");
  if (!live) {
    await connection(page, "https://rpc-mismatch.test");
    await page.getByRole("alert").filter({ hasText: /match|differ/i }).waitFor({ timeout: 30_000 });
    check(await page.getByTestId("squadron-threshold").count() === 0, "changed secondary endpoint drops prior data and refuses mismatch");
    await connection(page, "");
    await page.getByRole("alert").filter({ hasText: "second independent RPC" }).waitFor({ timeout: 30_000 });
    check(await page.getByTestId("squadron-members").count() === 0, "missing second endpoint refuses verified reads");
    await connection(page, endpoints[1]!);
    await page.getByTestId("squadron-threshold").waitFor();
    check(true, "restored settings recover without a reload");
  }
  if (domOnly) await inspectWatch(page, expected.members);
  await page.setViewportSize({ width: 390, height: 844 });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "390 px has no horizontal overflow");
  if (domOnly) await inspectWatch(page, expected.members);
  else {
    const screenshot = resolve(directory, `release-${mode}-390.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    outputs[screenshot] = sha(readFileSync(screenshot));
  }
  check(errors.length === 0, `no browser errors (${errors.join("; ")})`);
} catch (error) { failure = error instanceof Error ? error.stack : String(error); }
finally {
  await browser?.close();
  if (server.listening) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  const path = resolve(directory, `release-${mode}.json`);
  const body = JSON.stringify({ status: failure ? "FAIL" : "PASS", instrument: "release app / headless google-chrome / read-only RPC", mode,
    observedAt: new Date().toISOString(), multisig, endpoints, browserEndpoints,
    transport: relay ? "default public RPC via temporary read-only local relay; PublicNode direct from Chrome" : "Chrome direct",
    passed, failure, errors, requests, accounts: Object.fromEntries(reads), inputs, outputs, layouts, dist, buildRoot, domOnly,
    cleanup: { browserClosed: true, serverClosed: !server.listening } }, null, 2) + "\n";
  writeFileSync(path, body);
  const digest = sha(body);
  assert.equal(sha(readFileSync(path)), digest);
  console.log(`${failure ? "FAIL" : "PASS"} release-${mode} counts=${passed.length}/${passed.length + (failure ? 1 : 0)} sha=${digest} duration=${((performance.now() - started) / 1000).toFixed(2)}s receipt=${path}`);
  if (failure) process.exitCode = 1;
}
