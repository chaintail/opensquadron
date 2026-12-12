/** Run against the unpacked release manifest, in an ephemeral, offline Chromium profile. */
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { APP, APP_PORT } from "../companion/policy.mjs";

const id = "bchnjafljcaeaampbhabfhmgknfhflmp";
const root = fileURLToPath(new URL("../companion", import.meta.url));
const address = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const origin = "https://trade.example.test";
const siteSource = `<!doctype html><title>Demo swap</title>
<script>
  window.addEventListener('wallet-standard:register-wallet', (e) => e.detail({register(w) { window.wallet = w; }}));
</script>`;
const url = APP + "/s/" + address + "/apps";

async function start(t) {
  // Browser-created tabs can start loading before DevTools interception attaches. Route
  // the two reserved test hosts to a throwaway server and forbid other DNS lookups.
  const folder = mkdtempSync(join(tmpdir(), "osq-browser-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=trade.example.test", "-addext", "subjectAltName=DNS:trade.example.test",
    "-keyout", "key.pem", "-out", "cert.pem"], { cwd: folder, stdio: "ignore" });
  const cert = readFileSync(join(folder, "cert.pem"));
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");
  const server = createServer({ key: readFileSync(join(folder, "key.pem")), cert }, (_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(siteSource);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true, args: [
      "--disable-extensions-except=" + root, "--load-extension=" + root,
      "--no-proxy-server", "--ignore-certificate-errors-spki-list=" + pin,
      "--host-resolver-rules=MAP trade.example.test 127.0.0.1:" + server.address().port + ", MAP * ~NOTFOUND", "--enable-unsafe-extension-debugging",
    ],
  });
  browser.setDefaultTimeout(8000);
  await browser.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.protocol === "chrome-extension:" && u.host === id) return route.continue();
    if (u.origin === APP || u.origin === origin) {
      return route.fulfill({ status: 200, contentType: "text/html", body: u.origin === APP ? "<title>Review</title>" : siteSource });
    }
    return route.abort();
  });
  return browser;
}

async function openSite(browser) {
  const app = await browser.newPage();
  await app.goto(url);
  const ready = await app.evaluate((id) => window.chrome?.runtime?.sendMessage(id, { kind: "probe" }), id);
  assert.equal(ready?.protocol, 1, "the installed extension answers the trusted review page");
  const opened = browser.waitForEvent("page", { predicate: (p) => !p.url().startsWith("chrome-extension:") });
  await app.evaluate(({ id, name, origin, address }) => {
    const port = window.port = chrome.runtime.connect(id, { name });
    window.events = [];
    port.onMessage.addListener((value) => window.events.push(value));
    port.onDisconnect.addListener(() => { window.lastError = chrome.runtime.lastError?.message ?? "closed"; });
    port.postMessage({ kind: "open", address, index: 0, origin });
  }, { id, name: APP_PORT, origin, address });
  const site = await opened;
  await site.waitForLoadState("domcontentloaded");
  assert.equal(site.url(), origin + "/");
  await app.waitForFunction(() => window.events.some((m) => m.stage === "permission"));
  return { app, site };
}

async function action(browser, site) {
  await site.bringToFront();
  const rootSession = await browser.browser().newBrowserCDPSession();
  const { targetInfos } = await rootSession.send("Target.getTargets", { filter: [{ type: "tab" }] });
  const targetInfo = targetInfos.find((target) => target.url === site.url());
  assert.ok(targetInfo, JSON.stringify(targetInfos.map((t) => [t.title, t.url])));
  await rootSession.send("Extensions.triggerAction", { id, targetId: targetInfo.targetId });
  // Playwright does not expose a toolbar bubble as a Page. Exercise the same packaged popup
  // in an inactive extension tab after the real action grants activeTab on the site.
  const worker = browser.serviceWorkers().find(w => w.url() === "chrome-extension://" + id + "/worker.mjs");
  assert.ok(worker);
  const opened = browser.waitForEvent("page", { predicate: (p) => p.url().startsWith("chrome-extension://") });
  await worker.evaluate(async () => chrome.tabs.create({ active: false, url: chrome.runtime.getURL("popup.html") }));
  const popup = await opened;
  await popup.waitForLoadState("domcontentloaded");
  return popup;
}

test("consent is explicit and a proposal result never becomes a signature", { timeout: 35000 }, async (t) => {
  const browser = await start(t);
  t.after(() => browser.close());
  const { app, site } = await openSite(browser);
  assert.equal(await site.evaluate(() => Boolean(window.wallet)), false);
  const popup = await action(browser, site);
  assert.equal(await popup.evaluate(() => typeof request), "function", "the extension popup script loaded");
  await popup.waitForFunction(() => document.querySelector("#note").textContent.length > 0, null, { polling: 80 });
  assert.ok(await popup.locator("#approve").isVisible(), await popup.locator("#title").textContent());
  assert.equal(await popup.locator("#site").textContent(), origin);
  assert.equal(await popup.locator("#address").textContent(), address);
  await popup.locator("#approve").evaluate((el) => el.click());
  await popup.waitForFunction(() => !document.querySelector("#approve").disabled, null, { polling: 80 });
  assert.equal(await popup.locator("#title").textContent(), "Vault connected");
  await site.waitForFunction(() => Boolean(window.wallet));
  const exposed = await site.evaluate(async () => {
    const f = window.wallet.features;
    const silent = await f["standard:connect"].connect({ silent: true });
    const { accounts } = await f["standard:connect"].connect();
    const account = accounts[0];
    const exported = account.publicKey;
    exported.fill(0);
    return {
      count: silent.accounts.length,
      address: account.address, key: account.publicKey.length, unchanged: account.publicKey.some((x) => x !== 0),
      signMessage: Boolean(f["solana:signMessage"]),
    };
  });
  assert.deepEqual(exposed, { count: 0, address, key: 32, unchanged: true, signMessage: false });
  const inFlight = site.evaluate(async () => {
    const wallet = window.wallet;
    const transaction = new Uint8Array(160);
    transaction[0] = 1; transaction[65] = 1;
    try {
      return await wallet.features["solana:signTransaction"].signTransaction({ account: wallet.accounts[0], transaction });
    } catch (error) { return error.message; }
  });
  inFlight.catch(() => {});
  await app.waitForFunction(() => window.events.some((m) => m.kind === "request"));
  const request = await app.evaluate(() => window.events.find((m) => m.kind === "request"));
  assert.equal(request.origin, origin);
  assert.equal(request.address, address);
  await app.evaluate((id) => window.port.postMessage({ kind: "result", id, status: "pending", index: "27" }), request.id);
  assert.match(await inFlight, /proposal #27 awaiting confirmation.*No transaction was executed/);
  await site.waitForFunction(() => window.wallet.accounts.length === 0);
  await app.waitForFunction(() => window.lastError === "closed");
});

test("declining consent keeps the address out of the site", { timeout: 30000 }, async (t) => {
  const browser = await start(t);
  t.after(() => browser.close());
  const { app, site } = await openSite(browser);
  const popup = await action(browser, site);
  await popup.locator("#deny").waitFor();
  await popup.locator("#deny").evaluate((el) => el.click());
  await app.waitForFunction(() => window.lastError === "closed");
  assert.equal(await site.evaluate(() => window.wallet), undefined);
  assert.equal(await app.evaluate(() => window.events.some((m) => m.kind === "request")), false);
});

test("signed data, wrong cluster and repeated requests cannot reach a reviewer", { timeout: 35000 }, async (t) => {
  const browser = await start(t);
  t.after(() => browser.close());
  const { app, site } = await openSite(browser);
  const popup = await action(browser, site);
  await popup.locator("#approve").waitFor();
  await popup.locator("#approve").evaluate((el) => el.click());
  await site.waitForFunction(() => Boolean(window.wallet));
  const results = await site.evaluate(async () => {
    const f = window.wallet.features;
    const { accounts: [account] } = await f["standard:connect"].connect();
    const transaction = new Uint8Array(160);
    transaction[0] = 1; transaction[65] = 1;
    const submit = window.submitRequest = () => f["opensquadron:proposeTransaction"].proposeTransaction({ account, transaction });
    const propose = f["opensquadron:proposeTransaction"].proposeTransaction;
    const reasons = [];
    const errorOf = (promise) => promise.then(() => "unexpected success", (err) => err.message);
    transaction[2] = 1;
    reasons.push(await errorOf(submit()));
    transaction[2] = 0;
    reasons.push(await errorOf(propose({ account, transaction, chain: "solana:devnet" })));
    reasons.push(await errorOf(propose({ account, transaction }, { account, transaction })));
    reasons.push(await errorOf(propose({ account: { ...account }, transaction })));
    window.decision = errorOf(submit());
    reasons.push(await errorOf(submit()));
    return reasons;
  });
  assert.match(results[0], /unsigned/);
  assert.match(results[1], /mainnet/);
  assert.match(results[2], /one vault/i);
  assert.match(results[3], /connected/);
  assert.match(results[4], /current/);
  await app.waitForFunction(() => window.events.some((m) => m.kind === "request"));
  const count = await app.evaluate(() => {
    const requests = window.events.filter((m) => m.kind === "request");
    window.port.postMessage({ kind: "result", id: "stale", status: "submitted", index: "777" });
    window.port.postMessage({ kind: "result", id: requests[0].id, status: "declined" });
    return requests.length;
  });
  assert.equal(count, 1);
  assert.match(await site.evaluate(() => window.decision), /declined/);
  const next = site.evaluate(() => window.submitRequest());
  next.catch(() => {});
  await app.waitForFunction(() => window.events.filter((m) => m.kind === "request").length === 2);
  await app.evaluate(() => {
    const req = window.events.filter((m) => m.kind === "request")[1];
    window.port.postMessage({ kind: "result", id: req.id, status: "submitted", index: "9007199254740993", extraneous: "never" });
  });
  assert.deepEqual(await next, [{ status: "submitted", index: "9007199254740993" }]);
});

test("a reload revokes the selected document and no other tab inherits its wallet", { timeout: 30000 }, async (t) => {
  const browser = await start(t);
  t.after(() => browser.close());
  const { app, site } = await openSite(browser);
  const popup = await action(browser, site);
  await popup.locator("#approve").waitFor();
  await popup.locator("#approve").evaluate((el) => el.click());
  await site.waitForFunction(() => Boolean(window.wallet));
  const twin = await browser.newPage();
  await twin.goto(origin);
  assert.equal(await twin.evaluate(() => Boolean(window.wallet)), false);
  await site.reload();
  await app.waitForFunction(() => window.lastError === "closed");
  assert.equal(await site.evaluate(() => Boolean(window.wallet)), false);
});
