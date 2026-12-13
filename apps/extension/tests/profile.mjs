/** Run against the unpacked release manifest, in an ephemeral, offline Chromium profile. */
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { APP } from "../companion/policy.mjs";

export const id = "bchnjafljcaeaampbhabfhmgknfhflmp";
const source = fileURLToPath(new URL("../companion", import.meta.url));
const root = process.env.OSQ_COMPANION_DIRECTORY || source;
if (root !== source) {
  const files = readdirSync(source).sort();
  assert.deepEqual(readdirSync(root).sort(), files);
  for (const file of files) assert.ok(readFileSync(join(root, file)).equals(readFileSync(join(source, file))), file);
}
export const origin = "https://trade.example.test";
const siteSource = `<!doctype html><title>Demo swap</title>
<script>
  window.addEventListener('wallet-standard:register-wallet', (e) => e.detail({register(w) { window.wallet = w; }}));
</script>`;

export async function start(t, review, siteDocument = siteSource) {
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
    response.end(siteDocument);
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
    if (u.origin === APP && review) return review(route, u);
    if (u.origin === APP || u.origin === origin) {
      return route.fulfill({ status: 200, contentType: "text/html", body: u.origin === APP ? "<title>Review</title>" : siteDocument });
    }
    return route.abort();
  });
  return browser;
}

export async function action(browser, site) {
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
