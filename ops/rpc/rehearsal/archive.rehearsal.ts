/**
 * Real browser timers and server wall time, including the public Retry-After.
 * The fixture never seeds or advances a window. All traffic stays on loopback.
 */
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { addresses, multisig } from "./capacityLedger.ts";
import { origin } from "./capacityProxy.ts";
import { expect, exportsReady, home, paused, rehearsal, type Visit } from "./desktop.ts";

function resetCoverage({ site }: Visit) {
  for (const endpoint of Object.values(site.seen)) {
    endpoint.proposals.clear();
    endpoint.transactions.clear();
  }
}

async function open(visit: Visit) {
  const { page, size, record, site } = visit;
  await page.goto(home + "/activity");
  await expect(page.getByTestId(`s15-row-${size - 1}`)).toBeVisible();
  await expect(page.getByTestId("s15-row-2")).toHaveCount(0);
  await paused(page);
  await record("firstPage");

  // Inspect the actual primary wire shape before the public limiter. Only
  // counts leave this process. Bare index scans do not include payloads.
  let largest = 0, split = 0;
  page.on("request", request => {
    if (request.method() !== "POST" || request.url() !== origin + "/v1/rpc") return;
    const keys = addresses(request.postDataJSON());
    if (!keys.some(key => site.ledger.transactions.has(key))) return;
    largest = Math.max(largest, keys.length);
    if (keys[0] !== multisig || keys.length % 2 === 0) split++;
    for (let i = 1; i < keys.length; i += 2) {
      const index = site.ledger.proposals.get(keys[i]!);
      if (!index || site.ledger.transactions.get(keys[i + 1]!) !== index) split++;
    }
  });
  await page.getByTestId("s15-read-all").click();
  return () => assert.deepEqual({ largest, split }, { largest: 99, split: 0 });
}

async function withProgress(visit: Visit, act: () => Promise<void>) {
  const { page, size, site } = visit;
  const pause = site.holdStrictRead("secondary");
  try {
    await expect.poll(pause.waiting, { timeout: 95_000 }).toBe(true);
    const progress = page.getByTestId("s15-history-progress");
    const bar = progress.getByRole("progressbar", { name: "Verifying transactions" });
    await expect(bar).toHaveAttribute("max", String(size));
    const count = Number(await bar.getAttribute("value"));
    assert.ok(Number.isInteger(count) && count > 0 && count < size);
    await expect(progress).toContainText(`${count.toLocaleString("en-US")} of ${size.toLocaleString("en-US")}`);
    await expect(page.getByTestId("s15-ledger").getByRole("alert")).toHaveCount(0);
    await paused(page);
    await act();
  } finally { pause.release(); }
}

async function ready(visit: Visit, phase: string) {
  await exportsReady(visit);
  await expect(visit.page.getByTestId("s15-observed")).toBeVisible();
  await expect(visit.page.getByTestId("s15-slow-history")).toHaveCount(0);
  await expect(visit.page.getByTestId("s15-stop-history")).toHaveCount(0);
  return visit.record(phase);
}

rehearsal("archive", 3201, async visit => {
  const pairs = await open(visit);
  const verified = await ready(visit, "verified");
  assert.equal(verified.publicLimit, 0);
  pairs();
});

rehearsal("archive", 3701, async visit => {
  const { page, site, record } = visit;
  const pairs = await open(visit);
  const alert = page.getByTestId("s15-ledger").getByRole("alert");
  await expect(alert).toContainText("Retrying", { timeout: 50_000 });
  await expect(alert).toContainText("Full exports and rent checks are paused");
  await expect(page.getByTestId("s15-history-progress")).toHaveCount(0);
  await expect(page.getByTestId("s15-stop-history")).toBeVisible();
  await paused(page);
  const limited = await record("limited");
  assert.equal(limited.publicLimit, 1);
  assert.ok(limited.retrySeconds > 0);
  resetCoverage(visit);
  const denied = performance.now();
  let firstRetry = 0;
  page.on("request", request => {
    if (!firstRetry && request.method() === "POST" && request.url() === origin + "/v1/rpc") firstRetry = performance.now();
  });
  // No click, reload, clock adjustment or new visitor. Interrupt an independent
  // reply on the new attempt to distinguish real progress from the old meter.
  await withProgress(visit, async () => {
    assert.ok(firstRetry - denied >= (limited.retrySeconds - 2) * 1000);
    await expect(page.getByTestId("s15-stop-history")).toBeVisible();
  });
  const renewed = await ready(visit, "renewed");
  assert.equal(renewed.methods.getProgramAccounts, 1);
  assert.equal(renewed.publicLimit, 0);
  assert.ok(renewed.primary <= site.config.rateLimitMax);
  pairs();
});

rehearsal("archive", 1001, async visit => {
  const { page, size, site, record } = visit;
  const read = page.getByTestId("s15-read-all");
  const stop = page.getByTestId("s15-stop-history");
  const pairs = await open(visit);
  await withProgress(visit, async () => {
    await stop.press("Enter");
    await expect(read).toBeFocused();
    await expect(stop).toHaveCount(0);
    await expect(page.getByTestId("s15-history-progress")).toHaveCount(0);
  });
  await record("stopped");
  await setTimeout(3_000);
  await expect(read).toBeFocused();
  await expect(page.getByTestId("s15-row-2")).toHaveCount(0);
  await expect(page.getByTestId("s15-earlier")).toBeVisible();
  await paused(page);

  // Keep every primary read below its timeout but exceed 60 s in aggregate.
  let slow = true;
  await page.route(origin + "/v1/rpc", async route => {
    const request = route.request();
    if (slow && request.method() === "POST" && request.postDataJSON().method === "getMultipleAccounts") {
      await setTimeout(2_000);
    }
    await route.fallback();
  });
  resetCoverage(visit);
  const started = performance.now();
  await read.click();
  await expect.poll(() => performance.now() - started, { timeout: 70_000 }).toBeGreaterThan(60_000);
  await paused(page);
  const message = page.getByTestId("s15-slow-history");
  await expect(message).toHaveAttribute("role", "status", { timeout: 50_000 });
  await expect(message).toContainText("This check took over a minute.");
  await expect(message).toContainText("Refresh before exporting or checking rent.");
  slow = false;
  await expect(page.getByTestId("s15-stale")).toBeVisible();
  await expect(page.getByTestId(/^s15-row-[0-9]+$/)).toHaveCount(size - 2);
  const expired = await record("expired");
  assert.deepEqual([expired.proposals, expired.transactions, expired.secondaryProposals, expired.secondaryTransactions], Array(4).fill(size));
  await setTimeout(3_000);
  assert.equal(site.metrics().primary + site.metrics().secondary, 0);
  await paused(page);
  resetCoverage(visit);
  await page.getByTestId("s15-refresh").click();
  await ready(visit, "refreshed");
  pairs();
});
