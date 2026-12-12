import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { alert, observe, targets } from "./check.ts";
import { request, type Transport } from "./http.ts";

const app = "https://app.invalid";
const config = { app, api: "http://127.0.0.1:27461", landing: "https://home.invalid", apiVersion: "0.1.0" };
const shell = `<title>OpenSquadron</title><script src="/boot.js"></script><div id="root"></div>
<script type="module" crossorigin src="/assets/index-_A1.js"></script>
<link rel="stylesheet" crossorigin href="/assets/index-B2.css">`;
const primary = { id: "primary", kind: "rpc", ok: true };
const watcher = { id: "proposal-watcher", kind: "rpc", ok: true, reason: "running" };
const healthy = { version: "0.1.0", slot: 42, providers: [primary, watcher] };
const plain = (text: string, type = "text/plain") => new Response(text, { headers: { "Content-Type": type } });
const reply = (url: string) => {
  switch (new URL(url).pathname) {
    case "/": return plain(shell, "text/html; charset=utf-8");
    case "/assets/index-_A1.js": return plain("boot()", "text/javascript");
    case "/assets/index-B2.css": return plain("body{}", "text/css");
    case "/boot.js": return plain("read('opensquadron.settings.v1')", "application/javascript");
    case "/healthz": return plain("ok\n");
    case "/v1/health": return Response.json(healthy);
    default: throw Error("unexpected request");
  }
};
function replace(target: string, body: () => Response): Transport {
  return async url => url === target ? body() : reply(url);
}

test("all eight surfaces use bounded anonymous reads with independent outcomes", async () => {
  const seen = new Set<string>();
  const report = await observe(config, async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal);
    seen.add(url);
    return reply(url);
  });
  assert.equal(report.ok, true);
  assert.equal(seen.size, 8);
  assert.equal(Object.keys(report.checks).length, 8);
  assert.match(report.checks.entry!.digest!, /^[a-f0-9]{64}$/);
  assert.equal(alert(report).event, "healthy");
  assert.ok(!JSON.stringify(report).includes("app.invalid"));
});

test("credentials, insecure origins, aliases, base paths and unknown fields fail before any read", async () => {
  let calls = 0;
  const identified = new URL(app);
  identified.username = "fixture";
  for (const value of [{}, { app, api: app }, { app, unknown: true }, { app: "http://app.invalid" },
    { app: app + "?secret" }, { app: app + "/path/.." }, { app: identified.href },
    { app: app + "#fragment" }, { app: "file:///tmp" }, { app, landing: null }]) {
    await assert.rejects(() => observe(value, async () => { calls++; return plain("fail"); }), /configuration/);
  }
  assert.equal(calls, 0);
  assert.equal(targets({ app: "http://[::1]:27462/" }).app, "http://[::1]:27462");
});

test("empty invocation returns usage without attempting a request", () => {
  const child = spawnSync(process.execPath, ["ops/uptime/check.ts"], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 2);
  assert.equal(JSON.parse(child.stdout).error, "configuration");
});

test("Access redirects and interstitials are named separately from other redirects", async () => {
  for (const [code, response] of ([
    ["access-challenge", () => Response.redirect("https://sso.cloudflareaccess.com/login")],
    ["access-challenge", () => new Response(null, { status: 403 })],
    ["access-challenge", () => plain("<title>Just a moment...</title>" + " ".repeat(2048), "text/html")],
    ["access-challenge", () => new Response("ok", { headers: { "cf-mitigated": "challenge" } })],
    ["redirect", () => Response.redirect("https://untrusted.invalid/")],
    ["rate-limited", () => new Response(null, { status: 429 })],
  ] as const)) {
    const result = await observe(config, replace(config.api + "/v1/health", response));
    assert.equal(result.ok, false);
    assert.equal(result.checks.api?.code, code);
    assert.equal(result.checks.proxy?.ok, true);
  }
});

test("cross-origin script paths, HTML rewrites and missing entry points cannot pass", async () => {
  for (const text of [shell.replace("/assets/", "https://example.invalid/assets/"),
    shell.replace("type=\"module\"", ""), shell.replace("/assets/", "/assets/../"),
    shell + "<base href='/other/'>", "<title>OpenSquadron</title>"]) {
    let reads = 0;
    const result = await observe({ app }, async url => {
      reads++;
      return url === app + "/" ? plain(text, "text/html") : reply(url);
    });
    assert.equal(result.checks.client?.ok, false);
    assert.equal(reads, 3);
  }
  const result = await observe(config, replace(app + "/assets/index-_A1.js", () => plain(shell, "text/html")));
  assert.equal(result.checks.entry?.code, "unexpected-html");
  assert.equal(result.checks.style?.ok, true);
  assert.equal(result.ok, false);
});

test("wrong version, provider failures, malformed health and duplicate IDs fail", async () => {
  for (const [input, code] of ([
    [{ ...healthy, version: "0.1.1" }, "api-version"],
    [{ ...healthy, slot: -1 }, "health-schema"],
    [{ ...healthy, providers: [primary, primary] }, "health-schema"],
    [{ ...healthy, providers: [primary] }, "health-schema"],
    [{ ...healthy, providers: [{ ...primary, ok: false, reason: "read_failed" }, watcher] }, "provider-degraded"],
    [{ ...healthy, providers: [primary, { ...watcher, ok: false, reason: "poll_failed" }] }, "provider-degraded"],
  ] as const)) {
    const result = await observe(config, replace(app + "/v1/health", () => Response.json(input)));
    assert.equal(result.checks.proxy?.code, code);
    assert.equal(result.ok, false);
  }
});

test("idle membership and disabled notifications preserve the server's explicit caveats", async () => {
  const result = await observe(config, replace(app + "/v1/health", () => Response.json({
    ...healthy, slot: null, providers: [
      { ...primary, ok: false, reason: "not_checked" }, { ...watcher, reason: "disabled" },
    ],
  })));
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.proxy?.notes, ["primary-unchecked", "watcher-disabled"]);
});

test("direct and proxied APIs must agree even without a version pin", async () => {
  const result = await observe({ app, api: config.api }, replace(app + "/v1/health",
    () => Response.json({ ...healthy, version: "old" })));
  assert.equal(result.checks.api?.code, "version-disagreement");
});

test("non-200, invalid JSON, bad markers and mislabeled data are separate failures", async () => {
  const report = await observe(config, async url => {
    if (url.endsWith("/healthz")) return plain("OK");
    if (url.startsWith(config.api)) return new Response("", { status: 503 });
    if (url.endsWith("/v1/health")) return plain("broken", "application/json");
    if (url.startsWith(config.landing)) return plain(shell, "text/plain");
    return reply(url);
  });
  assert.equal(report.checks.web?.code, "web-health");
  assert.equal(report.checks.api?.code, "http-error");
  assert.equal(report.checks.proxy?.code, "invalid-json");
  assert.equal(report.checks.landing?.code, "content-type");
});

test("both declared and chunked oversized responses are cancelled", async () => {
  for (const declared of [true, false]) {
    let cancelled = false;
    const response = new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(100)); }, cancel() { cancelled = true; },
    }), { headers: declared ? { "Content-length": "200000" } : {} });
    await assert.rejects(request(app, "plain", { fetcher: async () => response, signal: AbortSignal.timeout(2000) }), /too-large/);
    assert.equal(cancelled, true);
  }
});

test("deadline discards late data and neither transport nor provider secrets escape", async () => {
  const controller = new AbortController();
  const failed = await observe({ app }, async url => {
    if (url.endsWith("/healthz")) throw new Error("hidden-value");
    if (url.endsWith("/v1/health")) return Response.json({ ...healthy, version: "hidden-value" });
    return reply(url);
  });
  assert.equal(failed.checks.web?.code, "unreachable");
  assert.ok(!JSON.stringify(failed).includes("hidden-value"));
  await assert.rejects(request(app, "plain", {
    signal: controller.signal, fetcher: async () => { controller.abort(); return plain("ok"); },
  }), /timeout/);
});

test("forced incident and recovery are visible without any notification delivery", async () => {
  const before = await observe({ app }, async url => reply(url));
  const outage = await observe({ app }, replace(app + "/healthz", () => plain("down")));
  before.observedAt = 1;
  outage.observedAt = 2;
  assert.deepEqual(alert(outage, before), { event: "incident", failed: ["web"] });
  assert.equal(alert({ ...outage, observedAt: 3 }, outage).event, "ongoing");
  assert.equal(alert({ ...before, observedAt: 3 }, outage).event, "recovered");
  assert.equal(alert({ ...before, observedAt: 3, profile: "other" }, outage).event, "healthy");
  assert.equal(alert({ ...outage, observedAt: 1_000_000 }, outage).event, "incident");
});
