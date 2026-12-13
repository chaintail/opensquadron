/** Local-only opt-in rehearsal for an established treasury with a long proposal history. */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { sol } from "./creationLedger.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { checkSources, gap, head, payment, treasury, type Treasury } from "./treasuryLedger.ts";
import { observe } from "./treasuryReads.ts";

const control = process.env.OSQ_TREASURY_MODE === "baseline";
type Visit = Awaited<ReturnType<typeof observe>> & { t: Treasury };

async function visit(context: BrowserContext, app: string, inspect: (v: Visit) => Promise<void>, sparse = false) {
  test.setTimeout(240_000);
  const chain = await startRehearsalChain();
  try {
    const t = treasury(chain, sparse);
    await checkSources(t);
    const study = await observe(context, app, t);
    try {
      await inspect({ ...study, t });
      expect(await study.page.evaluate(() =>
        (window as unknown as { __e2eWallet: { signed: number } }).__e2eWallet.signed)).toBe(0);
      expect(study.journal.writes + study.journal.errors).toBe(0);
      t.check();
    } finally { study.report("end"); }
  } finally {
    // Release pooled browser connections before waiting for both RPC listeners to drain.
    try { await context.close(); }
    finally { await chain.close(); }
  }
}

async function exactRows(page: Page, screen: "s09" | "s15", expected: number[]) {
  const rows = page.getByTestId(new RegExp(`^${screen}-row-[0-9]+$`));
  await expect(rows).toHaveCount(expected.length);
  const actual = await rows.evaluateAll(elements => elements.map(el => Number(el.getAttribute("data-testid")!.split("-").at(-1))));
  expect(new Set(actual).size).toBe(actual.length);
  expect(actual).toEqual(expected);
}

async function history(page: Page, screen: "s09" | "s15", report: Visit["report"]) {
  const cursor = page.getByTestId(`${screen}-earlier-cursor`);
  const newest = Array.from({ length: 49 }, (_, i) => head - 1 - i);
  await expect(cursor).toContainText("#952");
  await exactRows(page, screen, newest);
  report(`${screen}-newest`);
  await page.getByTestId(`${screen}-earlier`).click();
  await expect(cursor).toContainText("#902", { timeout: 60_000 });
  await exactRows(page, screen, [...newest, ...Array.from({ length: 50 }, (_, i) => 951 - i)]);
  report(`${screen}-earlier`);
}

test(control ? "2b691f26 stops after 1,000 proposals" : "Review a treasury with 1,001 proposals", async ({ context, baseURL }) => {
  await visit(context, baseURL!, async ({ t, journal, page, report }) => {
    await page.goto(`/s/${t.ms}/proposals?tab=active`);
    const error = page.getByTestId("s09-error");
    const recent = page.getByTestId("s09-row-1001");
    await expect(error.or(recent).first()).toBeVisible({ timeout: 180_000 });
    report("proposal-list");
    if (control) {
      await expect(error).toBeVisible();
      await expect(recent).toHaveCount(0);
      for (const rpc of journal.endpoints) {
        expect(rpc.proposals.size).toBe(1_000);
        expect(rpc.proposals.has(1)).toBe(false);
      }
      return;
    }
    await exactRows(page, "s09", [head, 1]);
    await expect(page.getByTestId("s09-row-1")).toHaveAttribute("href", new RegExp(`^/s/${t.ms}/proposals/1(?:\\?|$)`));
    await expect(error).toHaveCount(0);
    await assertNoHorizontalOverflow(page);
    await page.getByTestId("s09-tab-history").click();
    await history(page, "s09", report);
    await page.getByTestId("s09-tab-active").click();
    await exactRows(page, "s09", [head, 1]);
    for (const endpoint of journal.endpoints) {
      expect(endpoint.transactions.has(1)).toBe(true);
      expect(endpoint.transactions.has(951)).toBe(true);
      expect(endpoint.transactions.has(head)).toBe(true);
    }
  });
});

test("Exact review keeps the pre-change vault approval actionable", async ({ context, baseURL }) => {
  await visit(context, baseURL!, async ({ t, journal, page, report }) => {
    await page.goto(`/s/${t.ms}/proposals/1?tab=active`);
    await expect(page.getByTestId("s10")).toHaveAttribute("data-status", "approved");
    await expect(page.getByTestId("s10")).toContainText(sol(payment));
    await page.getByTestId("s10-raw-toggle").getByRole("button", { name: "Raw" }).click();
    const raw = page.getByTestId("s10-raw");
    await expect(raw.getByTitle(t.chain.vault, { exact: true })).toBeVisible();
    await expect(raw.getByTitle(t.chain.recipient.toBase58(), { exact: true })).toBeVisible();
    await expect(raw).toContainText("020000008096980000000000");
    await expect(page.getByTestId("s10-execute")).toBeEnabled();
    report("exact-review");
    for (const rpc of journal.endpoints) {
      expect(rpc.transactions.has(1) && rpc.proposals.has(1)).toBe(true);
    }
    expect(journal.methods.get("simulateTransaction") ?? 0).toBeGreaterThan(0);
  });
});

test("Assets and discovery during a second treasury outage", async ({ context, baseURL }) => {
  await visit(context, baseURL!, async ({ t, journal, page, report }) => {
    await page.goto(`/s/${t.ms}/assets?vault=0`);
    await expect(page.getByTestId("s06-row-SOL-amount")).toHaveText(/^0\.50*\s*SOL$/);
    report("assets");
    journal.failOther = true;
    await page.goto("/squadrons");
    const row = page.getByTestId(`s03-row-${t.ms}`);
    const error = page.getByTestId("s03-error");
    await expect(error.or(row).first()).toBeVisible({ timeout: 60_000 });
    expect(journal.refused).toBeGreaterThan(0);
    report("second-unavailable");
    if (control) {
      await expect(error).toBeVisible();
      await expect(row).toHaveCount(0);
      return;
    }
    const missing = page.getByTestId("s03-unavailable");
    await expect(missing.locator(`a[href="/s/${t.other}"]`)).toContainText(t.other);
    await expect(page.getByTestId(`s03-row-${t.other}`)).toHaveCount(0);
    const pending = page.getByTestId(`s03-row-${t.ms}-pending`);
    await expect(pending).toHaveText(/^2\s+pending$/);
    await expect(row.getByRole("link")).toHaveAttribute("href", `/s/${t.ms}`);
    journal.failOther = false;
    await missing.getByRole("button", { name: "Retry list" }).click();
    await expect(page.getByTestId(`s03-row-${t.other}`)).toBeVisible({ timeout: 60_000 });
    await expect(missing).toHaveCount(0);
    await expect(pending).toHaveText(/^2\s+pending$/);
    report("both-available");
  });
});

if (!control) {
  test("The first 50 transactions have no proposals and no index listing", async ({ context, baseURL }) => {
    await visit(context, baseURL!, async ({ t, journal, page, report }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/s/${t.ms}/proposals?tab=active`);
      const cursor = page.getByTestId("s09-earlier-cursor");
      await expect(cursor).toContainText("#952", { timeout: 60_000 });
      await expect(page.getByTestId("s09-partial-empty")).toBeVisible();
      await expect(page.getByTestId("s09-empty")).toHaveCount(0);
      await exactRows(page, "s09", []);
      expect(journal.noIndex).toBeGreaterThan(0);
      for (const rpc of journal.endpoints) expect(rpc.holes.size).toBe(gap);
      report("empty-window");
      await page.getByTestId("s09-earlier").click();
      await expect(cursor).toContainText("#902", { timeout: 60_000 });
      await exactRows(page, "s09", [t.latest]);
      await assertNoHorizontalOverflow(page);
      report("older-window");
    }, true);
  });
}
