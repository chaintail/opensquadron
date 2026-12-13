/**
 * Isolated public desktop. Run with node --test against a verified local release.
 * Only numeric aggregates and fixed phase labels leave memory.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { chromium, expect as playwrightExpect, type Page } from "@playwright/test";
import { multisig, time } from "./capacityLedger.ts";
import { origin, serve } from "./capacityProxy.ts";

const expect = playwrightExpect.configure({ timeout: 18_000 });
const home = `/s/${multisig}`;
type Site = Awaited<ReturnType<typeof serve>>;
type Size = 8 | 1001;
type Visit = {
  page: Page; site: Site; size: Size;
  record: (phase: string) => Promise<ReturnType<Site["collect"]>>;
  advance: (ms: number) => Promise<void>;
};

function rehearsal(scenario: string, size: Size, check: (visit: Visit) => Promise<void>) {
  test(`${scenario} ${size}`, { timeout: 180_000 }, async () => {
    const { OSQ_CAPACITY_WWW: www, OSQ_CAPACITY_PIN: pin, OSQ_CAPACITY_OUTPUT: output } = process.env;
    assert.ok(www && output && pin && /^[a-f0-9]{64}$/.test(pin), "Use the offline capacity runner");
    const browser = await chromium.launch({
      headless: true, args: ["--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    try {
      const context = await browser.newContext({ baseURL: origin, viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
      const history = scenario === "keyless" || scenario === "temporary" || scenario === "delayed" ? scenario : "available";
      const site = await serve(context, www, size, history);
      const phases: object[] = [];
      try {
        const { rateLimitMax, rateLimitWindowMs } = site.config;
        assert.equal(rateLimitMax, 120);
        assert.equal(rateLimitWindowMs, 60_000);
        const page = await context.newPage();
        let errors = 0;
        page.on("pageerror", () => { errors++; });
        page.setDefaultTimeout(15_000);
        await page.clock.setFixedTime(site.now());
        const advance = async (ms: number) => {
          site.advance(ms);
          await page.clock.setFixedTime(site.now());
        };
        const record = async (phase: string) => {
          await expect.poll(site.idle).toBe(true);
          const row = site.collect();
          phases.push({ phase, ms: site.now() - time, ...row });
          assert.equal(errors, 0);
          assert.equal(row.faults, 0, phase);
          assert.equal(row.secondaryDenied, 0);
          assert.equal(row.auxiliaryLimited, 0);
          assert.equal(row.marketHistory, row.historyAbsent + row.historyUnavailable + row.historyBusy + row.historyOk);
          assert.equal(row.auxiliary, row.agentLookups + row.marketPrices + row.marketComposite + row.marketHistory);
          assert.equal(row.primary, row.replies + row.publicLimit + row.proxyLimit + row.busy + row.unavailable);
          assert.ok(row.primaryKeys <= 100 && row.secondaryKeys <= 10);
          return row;
        };
        try {
          await check({ page, site, size, record, advance });
        } catch (error) {
          const visible = await page.locator("[data-testid$='-error'], [role='alert'], [data-testid$='-empty']").evaluateAll(
            els => els.slice(0, 6).map(el => el.getAttribute("data-testid")),
          ).catch(() => []);
          console.error("First issue", JSON.stringify({ phases: phases.length, visible, current: site.metrics(), errors }));
          throw error;
        }
        writeFileSync(join(output, `${scenario}-${size}.json`), JSON.stringify({
          version: 1, scenario, pin, size, rateLimitMax, rateLimitWindowMs, phases,
        }) + "\n", { flag: "wx", mode: 0o600 });
      } finally {
        try { await context.close(); }
        finally { await site.close(); }
      }
    } finally { await browser.close(); }
  });
}

async function decisions({ page, size }: Visit, value = "$50.00", indexed = true) {
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", value);
  const choices = page.getByTestId("s05-needs");
  for (const index of indexed ? [size, 1] : [size]) {
    await expect(choices.locator(`a[href="${home}/proposals/${index}?tab=active"]`)).toBeVisible();
  }
  if (size === 1001) await expect(page.getByTestId("s05-open-incomplete")).toBeVisible();
  await expect(page.getByTestId("s05-empty")).toHaveCount(0);
}

async function exportsReady({ page, size, site }: Visit, latestExecuted = false) {
  await expect(page.getByTestId("s15-row-2")).toBeVisible({ timeout: 45_000 });
  const rows = page.getByTestId(/^s15-row-[0-9]+$/);
  const latest = latestExecuted ? size : size - 1;
  await expect(rows).toHaveCount(latest - 1);
  const indexes = await rows.evaluateAll(els => els.map(el => Number(el.getAttribute("data-testid")!.split("-").at(-1))));
  assert.ok(indexes.every((index, i) => index === latest - i));
  for (const ext of ["csv", "json"]) await expect(page.getByTestId(`s15-export-${ext}`)).toBeEnabled();
  // The SDK group has no rent collector. Its rent status appears only with a verified ledger.
  await expect(page.getByTestId("s15-rent-none")).toBeVisible();
  for (const endpoint of Object.values(site.seen)) {
    assert.equal(endpoint.proposals.size, size);
    assert.equal(endpoint.transactions.size, size);
  }
}

async function held(page: Page) {
  for (const ext of ["csv", "json"]) await expect(page.getByTestId(`s15-export-${ext}`)).toBeDisabled();
}

async function journey(visit: Visit) {
  const { page, size, record, advance } = visit;
  await page.goto(home);
  await decisions(visit);
  const overview = await record("overview");
  assert.ok(overview.projections && overview.marketPrices && overview.marketComposite && overview.secondary);
  await advance(3_000);
  await page.getByTestId("s05-all-proposals").click();
  for (const index of [size, 1]) await expect(page.getByTestId(`s09-row-${index}`)).toBeVisible();
  await record("inbox");
  await page.getByTestId("s09-tab-history").click();
  await expect(page.getByTestId(`s09-row-${size - 1}`)).toBeVisible();
  if (size === 1001) {
    const cursor = page.getByTestId("s09-earlier-cursor");
    await expect(cursor).toContainText("#952");
    await page.getByTestId("s09-earlier").click();
    await expect(cursor).toContainText("#902");
    await expect(page.getByTestId("s09-row-951")).toBeVisible();
  }
  await record("history");
  await advance(3_000);
  await page.locator(`a[href="${home}/activity"]:visible`).first().click();
  await expect(page.getByTestId(`s15-row-${size - 1}`)).toBeVisible();
  if (size === 1001) {
    await held(page);
    await record("activity");
    await page.getByTestId("s15-read-all").click();
  }
  await exportsReady(visit);
  await record("verified");
}

rehearsal("journey", 8, journey);
rehearsal("journey", 1001, async visit => {
  await journey(visit);
  const { page, site, record, advance } = visit;
  // The user refreshes Activity late in that same 60 s public window. Wall
  // time waits in the client are real, the server clock moves only by phase.
  await advance(51_000);
  await page.reload();
  await expect(page.getByTestId("s15-row-1000")).toBeVisible();
  await held(page);
  await record("reopened");
  await page.getByTestId("s15-read-all").click();
  const alert = page.getByTestId("s15-ledger").getByRole("alert");
  await expect(alert).toContainText("Exports and rent checks are paused");
  await held(page);
  const denied = await record("limited");
  assert.ok(denied.publicLimit >= 1 && denied.publicLimit <= 3);
  assert.equal(denied.proxyLimit, 0);
  assert.equal(denied.retrySeconds, 3);
  for (const endpoint of Object.values(site.seen)) {
    endpoint.proposals.clear();
    endpoint.transactions.clear();
  }
  await advance(3_000);
  await exportsReady(visit);
  await expect(alert).toHaveCount(0);
  const recovered = await record("rechecked");
  assert.equal(recovered.publicLimit, 0);
  assert.ok(recovered.forwarded > 0);
});

for (const fault of ["blocked", "busy", "disagree"] as const) {
  rehearsal(fault, 8, async visit => {
    const { page, site, record, advance } = visit;
    site.mode(fault);
    await page.goto(home);
    const alert = page.getByTestId("s05-error");
    await expect(alert).toBeVisible();
    await expect(page.getByTestId("s05-nav")).toHaveCount(0);
    await expect(page.getByTestId("s05-empty")).toHaveCount(0);
    const unavailable = await record("withheld");
    if (fault === "blocked") assert.ok(unavailable.blocked && unavailable.unavailable);
    if (fault === "busy") assert.ok(unavailable.throttled && unavailable.busy && unavailable.retrySeconds);
    if (fault === "disagree") assert.ok(unavailable.replies && unavailable.secondary);
    assert.ok(unavailable.primary < 120 && !unavailable.proxyLimit && !unavailable.publicLimit);

    site.mode("none");
    site.ledger.update(750_000_000);
    await advance(61_000);
    // Recover during the scheduled client retry, before a manual retry is offered.
    await decisions(visit, "$75.00");
    await expect(alert).toHaveCount(0);
    const ok = await record("updated");
    assert.ok(ok.forwarded && ok.secondary && !ok.busy && !ok.unavailable);
  });
}

rehearsal("fallback", 8, async visit => {
  const { page, site, record } = visit;
  site.mode("first");
  await page.goto(home);
  await decisions(visit);
  const ok = await record("fallback");
  assert.ok(ok.blocked && ok.fallback && ok.forwarded && !ok.unavailable);
});

rehearsal("noindex", 1001, async ({ page, site, record }) => {
  site.mode("index");
  await page.goto(`${home}/proposals?tab=active`);
  await expect(page.getByTestId("s09-row-1001")).toBeVisible();
  await expect(page.getByTestId("s09-row-1")).toHaveCount(0);
  await expect(page.getByTestId("s09-empty")).toHaveCount(0);
  await expect(page.getByTestId("s09-earlier-cursor")).toContainText("#952");
  const first = await record("unindexed");
  assert.ok(first.blocked && first.unavailable && first.secondary);
  await page.getByTestId("s09-tab-history").click();
  await page.getByTestId("s09-earlier").click();
  await expect(page.getByTestId("s09-earlier-cursor")).toContainText("#902");
  await expect(page.getByTestId("s09-row-951")).toBeVisible();
  const next = await record("earlier");
  assert.ok(next.secondary && next.forwarded);
});

rehearsal("lag", 8, async visit => {
  const { page, site, record } = visit;
  site.mode("lag");
  await page.goto(home + "/activity");
  // Fail only requests carrying a real read floor, on the second leg alone.
  await expect.poll(() => site.metrics().lagged).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("s15-row-2")).toHaveCount(0);
  for (const ext of ["csv", "json"]) {
    await expect(page.locator(`[data-testid="s15-export-${ext}"]:enabled`)).toHaveCount(0);
  }
  const pending = await record("behind");
  assert.ok(pending.replies && pending.secondary >= pending.lagged);
  site.mode("none");
  await exportsReady(visit);
  const settled = await record("aligned");
  assert.ok(settled.secondary && !settled.lagged);
});

async function paused(page: Page) {
  await held(page);
  assert.equal(await page.getByTestId("s15-rent-none").count(), 0);
  assert.equal(await page.locator('[data-testid^="s15-reclaim-"]:enabled').count(), 0);
}

async function recheck(visit: Visit, testId: "s15-read-all" | "s15-refresh", phase: string, changed: boolean) {
  const { page, site, record } = visit;
  const pause = site.holdStrictRead();
  try {
    await page.getByTestId(testId).click();
    await expect.poll(pause.waiting).toBe(true);
    await paused(page);
  } finally { pause.release(); }
  await exportsReady(visit, changed);
  await expect(page.getByTestId("s15-observed")).toBeVisible();
  const read = await record(phase);
  assert.ok(read.transactions >= 950 && read.secondaryTransactions >= 950);
}

// Compare a direct Activity reload with leaving and returning in the same
// document. Only primary/secondary observations count as evidence of a read.
rehearsal("revisit", 1001, async visit => {
  const { page, record, advance, site } = visit;
  const browse = async (phase: string) => {
    await expect(page.getByTestId("s15-row-1000")).toBeVisible();
    await held(page);
    await record(phase);
  };
  const full = async (phase: string) => {
    await page.getByTestId("s15-read-all").click();
    await exportsReady(visit);
    return record(phase);
  };
  const leaveAndReturn = async () => {
    await page.locator(`a.os-nav[href="${home}/proposals"]:visible`).first().click();
    await expect(page.getByTestId("s09-row-1")).toBeVisible();
    // A cached inbox can paint before its background reads begin.
    const entered = performance.now();
    await expect.poll(() => performance.now() - entered > 350 && site.idle()).toBe(true);
    await page.locator(`a.os-nav[href="${home}/activity"]:visible`).first().click();
  };
  await page.goto(home + "/activity");
  await browse("direct");
  await full("initial");
  await advance(5_000);
  await leaveAndReturn();
  await browse("recent");
  const reuse = await full("reused");
  assert.equal(reuse.primary + reuse.auxiliary + reuse.secondary + reuse.prices, 0);
  await advance(15_000);
  // The first window and full read may overlap within the projection TTL.
  // Verify all records across those reads in the new document alone.
  for (const side of Object.values(site.seen)) {
    side.proposals.clear();
    side.transactions.clear();
  }
  await page.reload();
  await browse("reloaded");
  const requestedAt = await page.evaluate(() => Date.now());
  const newRead = await full("reread");
  assert.ok(newRead.transactions >= 950 && newRead.secondaryTransactions >= 950);

  // After the public counter resets but within a minute of the last strict read.
  await advance(45_000);
  await leaveAndReturn();
  await browse("later");
  const later = await full("laterRead");
  assert.equal(later.primary + later.auxiliary + later.secondary + later.prices, 0);
  const elapsed = Math.floor(((await page.evaluate(() => Date.now())) - requestedAt) / 1000);
  assert.ok(elapsed >= 45 && elapsed < 60);
  await expect(page.getByTestId("s15-observed-age")).toContainText(`${elapsed} s`);

  await advance(3_000);
  await recheck(visit, "s15-refresh", "explicit", false);

  // Same highest index. Its status and exact account bytes have changed.
  await advance(20_000);
  site.ledger.markLatestExecuted();
  await leaveAndReturn();
  await browse("changed");
  await expect(page.getByTestId("s15-row-1001")).toBeVisible();
  await recheck(visit, "s15-read-all", "changedRead", true);

  await advance(61_000);
  await leaveAndReturn();
  await browse("expired");
  await recheck(visit, "s15-read-all", "expiredRead", true);

  await advance(20_000);
  site.ledger.changeGroupThreshold();
  await leaveAndReturn();
  await browse("group");
  await recheck(visit, "s15-read-all", "groupRead", true);
});

rehearsal("stop", 1001, async visit => {
  const { page, site, record, advance } = visit;
  await page.goto(home + "/activity");
  await expect(page.getByTestId("s15-row-1000")).toBeVisible();
  await paused(page);
  await record("firstPage");

  const read = page.getByTestId("s15-read-all");
  const progress = page.getByTestId("s15-history-progress");
  const stop = page.getByTestId("s15-stop-history");
  const pause = site.holdStrictRead("secondary");
  try {
    await read.click();
    await expect.poll(pause.waiting).toBe(true);
    await expect.poll(site.idle).toBe(true);
    const bar = progress.getByRole("progressbar", { name: "Verifying transactions" });
    await expect(bar).toHaveAttribute("max", "1001");
    const n = Number(await bar.getAttribute("value"));
    assert.ok(Number.isInteger(n) && n > 0 && n < 1001);
    await expect(progress).toContainText(`${n} of 1,001`);
    await paused(page);
    await stop.press("Enter");
    await expect(read).toBeFocused();
    await expect(progress).toHaveCount(0);
    await expect(stop).toHaveCount(0);
  } finally { pause.release(); }
  const stopped = await record("stopped");
  assert.ok(stopped.secondaryTransactions > 0 && stopped.secondaryTransactions < 1001);
  await expect(page.getByTestId("s15-row-1000")).toBeVisible();
  await expect(page.getByTestId("s15-row-2")).toHaveCount(0);
  await expect(page.getByTestId("s15-earlier")).toBeVisible();
  await paused(page);

  // Allow the display transport's short sharing interval to pass. Neither
  // cancellation nor its delayed answer can complete this new user request.
  await advance(5_000);
  await recheck(visit, "s15-read-all", "restarted", false);
  await expect(stop).toHaveCount(0);
  await expect(progress).toHaveCount(0);
});

rehearsal("restart", 1001, async visit => {
  const { page, site, record, advance } = visit;
  const stale = async () => {
    await advance(61_000);
    await expect(page.getByTestId("s15-stale")).toBeVisible();
    await paused(page);
  };
  const clearEvidence = () => {
    for (const end of Object.values(site.seen)) {
      end.proposals.clear();
      end.transactions.clear();
    }
  };
  await page.goto(home + "/activity");
  await expect(page.getByTestId("s15-row-1000")).toBeVisible();
  await paused(page);
  await record("opened");

  // Leave the first page open until both group and proposal evidence expire.
  // One user action must restore a current group and complete history.
  await stale();
  clearEvidence();
  await recheck(visit, "s15-read-all", "idleRead", false);

  // Hold only the verification leg for payloads. The ordinary slot backoff
  // applies within each application retry, so wait for the final failed read.
  await stale();
  site.mode("archiveLag");
  await page.getByTestId("s15-refresh").click();
  const alert = page.getByTestId("s15-ledger").getByRole("alert");
  await expect(alert).toContainText("Showing the previous read. Exports and rent checks are paused.", { timeout: 75_000 });
  await expect(page.getByTestId("s15-read-all")).toBeEnabled();
  await expect(page.getByTestId(/^s15-row-[0-9]+$/)).toHaveCount(999);
  await paused(page);
  const denied = await record("refused");
  assert.ok(denied.lagged && denied.secondaryTransactions === 0);
  // Retry only after the refreshed group itself has expired again.
  await stale();
  clearEvidence();
  site.mode("none");
  await recheck(visit, "s15-read-all", "retried", false);
  await expect(alert).toHaveCount(0);

  // Interrupt a successful reply while it is still in flight. Change the
  // latest status with the same index before a late old reply can be reused.
  await stale();
  const pause = site.holdStrictRead("secondary");
  try {
    await page.getByTestId("s15-refresh").click();
    await expect.poll(pause.waiting).toBe(true);
    await expect.poll(site.idle).toBe(true);
    await paused(page);
    await page.locator(`a.os-nav[href="${home}/proposals"]:visible`).first().click();
    await expect(page.getByTestId("s09-row-1")).toBeVisible();
    site.ledger.markLatestExecuted();
  } finally { pause.release(); }
  await record("interrupted");
  await advance(20_000);
  clearEvidence();
  await page.locator(`a.os-nav[href="${home}/activity"]:visible`).first().click();
  await expect(page.getByTestId("s15-row-1001")).toBeVisible();
  await paused(page);
  await record("returned");
  await recheck(visit, "s15-read-all", "resumed", true);
});

for (const scenario of ["keyless", "temporary", "delayed"] as const) {
  rehearsal(scenario, 8, async visit => {
    const { page, site, record } = visit;
    await page.goto(home + "/activity");
    await exportsReady(visit);
    if (scenario === "keyless") {
      // Span the ordinary 1 s and 2 s retries plus the first 8 s reread.
      await expect.poll(site.observedHistory).toBe(true);
    } else {
      await expect.poll(() => site.metrics().historyOk).toBe(1);
    }
    // 9,007,199,254,740,993 lamports in the SDK vector, priced at $125 per SOL.
    // No live quote may substitute for an absent historical quote.
    const label = scenario === "keyless" ? "No price at the time" : "USD at the time $1,125,899,906.84";
    await expect(page.getByRole("img", { name: label, exact: true })).toHaveCount(6);
    const result = await record("prices");
    assert.equal(result.historyAbsent, scenario === "keyless" ? 1 : 0);
    assert.equal(result.historyUnavailable, scenario === "temporary" ? 1 : 0);
    assert.equal(result.historyBusy, scenario === "delayed" ? 1 : 0);
    assert.equal(result.marketHistory, scenario === "keyless" ? 1 : 2);
    if (scenario === "delayed") assert.ok(result.historyRetryMs >= 2_000);
    assert.ok(result.primary && result.replies === result.primary);
    await exportsReady(visit);
  });
}

// Separate direct HTTP controls. No route visits and no wallet or transaction.
rehearsal("control", 8, async ({ page, site, record, advance }) => {
  const balance = async (id: number, project = false, expectedStatus = 200) => {
    const response = await page.request.post(origin + "/v1/rpc", {
      data: { jsonrpc: "2.0", method: "getBalance", params: [site.ledger.vaultAddress], id },
      headers: project ? { "X-OpenSquadron-Projection": "1" } : {},
    });
    assert.equal(response.status(), expectedStatus);
    const json = await response.json();
    if (expectedStatus === 429) {
      assert.equal(json.error.code, "RATE_LIMITED");
      assert.equal(response.headers()["retry-after"], "60");
      return;
    }
    assert.equal(json.id, id);
    return json.result.value;
  };
  const old = 500_000_000, fresh = 750_000_000;
  assert.deepEqual(await Promise.all([balance(1, true), balance(2, true)]), [old, old]);
  site.ledger.update(fresh);
  assert.equal(await balance(3, true), old);
  assert.deepEqual(await Promise.all([balance(4), balance(5)]), [fresh, fresh]);
  const sharing = await record("sharing");
  assert.equal(sharing.projections, 3);
  assert.equal(sharing.replies, 5);
  assert.equal(sharing.forwarded, 3);
  await advance(2_000);
  assert.equal(await balance(6, true), fresh);
  assert.equal((await record("expired")).forwarded, 1);

  site.mode("transient");
  assert.equal(await balance(7), fresh);
  const queued = await record("queued");
  assert.equal(queued.throttled, 2);
  assert.equal(queued.queueMs, 2_000);
  assert.equal(queued.replies, 1);
  assert.equal(queued.forwarded, 1);

  site.mode("none");
  await advance(61_000);
  site.reserveControlReads();
  assert.equal(await balance(8, true), fresh);
  await balance(9, true, 429);
  const reserved = await record("seeded");
  assert.equal(reserved.publicLimit, 0);
  assert.equal(reserved.proxyLimit, 1, "proxy charges before consulting the display cache");
  assert.equal(reserved.forwarded, 1);
  await advance(60_000);
  assert.equal(await balance(10, true), fresh);
  assert.equal((await record("reset")).forwarded, 1);
});
