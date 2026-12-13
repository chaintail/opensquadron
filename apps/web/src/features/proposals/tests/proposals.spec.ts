/**
 * S09 and S10 on the eight fixture proposals, at 390 and 1280 px (one project each), with the
 * numeric targets of the screen specs and the panel-by-folder acceptance.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { KEYS, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, injectWatch, listPath, urlFor } from "./support.ts";
import { geometry } from "./geometry.ts";
import type { Scenario } from "./support.ts";

type TestScenario = Scenario | "flaggedKnown" | "unknownApproved";
type Who = keyof typeof KEYS | "watch";

function harnessUrl(scenario: TestScenario, at: string): string {
  if (scenario === "flaggedKnown" || scenario === "unknownApproved") {
    return `/src/features/proposals/tests/harness.html?scenario=${scenario}&at=${encodeURIComponent(at)}`;
  }
  return urlFor(scenario, at);
}

async function open(page: Page, at: string, opts: { scenario?: TestScenario; who?: Who } = {}): Promise<void> {
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" ? route.continue() : route.abort();
  });
  await page.clock.setFixedTime(PINNED_NOW);
  if (opts.who === "watch") await page.addInitScript(injectWatch, KEYS.director);
  else await page.addInitScript(injectWallet, { key: KEYS[opts.who ?? "controller"], name: WALLET_NAME });
  await page.goto(harnessUrl(opts.scenario ?? "default", at));
}

const isDesk = (page: Page) => (page.viewportSize()?.width ?? 0) >= 900;
const height = (page: Page) => page.viewportSize()?.height ?? 1;

async function top(page: Page, testId: string): Promise<number> {
  const box = await page.getByTestId(testId).first().boundingBox();
  if (!box) throw new Error(`${testId} has no box`);
  return box.y;
}

/** Where each fixture proposal belongs for the Controller key, and what its dock offers. */
const EXPECTED: Record<string, { tabs: ("needs" | "active" | "history")[]; dock: string | null; status: string | null }> = {
  "1": { tabs: ["history"], dock: null, status: "Executed" },
  "2": { tabs: ["history"], dock: "cancelled", status: "Cancelled" },
  "3": { tabs: ["history"], dock: "rejected", status: "Rejected" },
  "4": { tabs: ["history"], dock: "settlement", status: "Executed" },
  "5": { tabs: ["active"], dock: "locked", status: "Approved" },
  "6": { tabs: ["needs", "active"], dock: "vote", status: "Voting" },
  "7": { tabs: ["needs", "active"], dock: "unknown", status: "Voting" },
  "8": { tabs: ["active"], dock: null, status: "Draft" },
};

test.describe("S09 proposals", () => {
  test("every fixture proposal sits in its tabs, newest first", async ({ page }) => {
    await open(page, listPath());
    // First test on each worker: the dev server compiles the page on this load, so allow it longer.
    await expect(page.getByTestId("s09-row-7")).toBeVisible({ timeout: 15_000 });
    for (const tab of ["needs", "active", "history"] as const) {
      await page.getByTestId(`s09-tab-${tab}`).click();
      const want = Object.entries(EXPECTED).filter(([, e]) => e.tabs.includes(tab)).map(([i]) => i);
      const rows = page.locator('[data-testid^="s09-row-"][data-state]');
      await expect(rows).toHaveCount(want.length);
      const got = await rows.evaluateAll((els) => els.map((e) => (e.getAttribute("data-testid") ?? "").replace("s09-row-", "")));
      expect([...got].sort()).toEqual([...want].sort());
      await expect(page.getByTestId(`s09-tab-${tab}`)).toContainText(String(want.length));
      // The read walk (integration/cut1/driver.ts) reads each count by this test id.
      await expect(page.getByTestId(`s09-tab-${tab}-count`)).toHaveText(String(want.length));
    }
  });

  test("strip edges, chips and counts follow the proposal account", async ({ page }) => {
    await open(page, listPath("active"));
    await expect(page.getByTestId("s09-row-7")).toHaveAttribute("data-state", "flagged");
    await expect(page.getByTestId("s09-row-6")).toHaveAttribute("data-state", "you");
    await expect(page.getByTestId("s09-row-5")).toHaveAttribute("data-state", "waiting");
    await expect(page.getByTestId("s09-row-7-warning")).toBeVisible();
    await expect(page.getByTestId("s09-row-6-agent")).toHaveText("Agent");
    await expect(page.getByTestId("s09-row-6-approvals")).toHaveAttribute("aria-label", /1 of 2/);
    await expect(page.getByTestId("s09-row-5-countdown")).toHaveText(/Unlocks in\s5:56/);
    await page.getByTestId("s09-tab-history").click();
    await expect(page.getByTestId("s09-row-4")).toHaveAttribute("data-state", "executed");
    await expect(page.getByTestId("s09-row-3")).toHaveAttribute("data-state", "rejected");
    await expect(page.getByTestId("s09-row-2")).toHaveAttribute("data-state", "rejected");
  });

  test("numeric targets", async ({ page }) => {
    await open(page, listPath());
    // Row 6 is also visible in the public Open list while the fixture identity connects.
    await expect(page.getByTestId("s09-tab-needs")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("s09-row-6")).toHaveAttribute("data-state", "you");
    await expect(page.getByTestId("s09-row-6")).toBeVisible();
    const h = height(page);
    const desk = isDesk(page);
    expect((await top(page, "s09-tab-needs")) / h).toBeLessThanOrEqual((desk ? 0.24 : 0.18) + 0.01);
    expect((await top(page, "s09-row-7")) / h).toBeLessThanOrEqual((desk ? 0.32 : 0.24) + 0.01);
    const a = (await page.getByTestId("s09-row-7").boundingBox())!;
    const b = (await page.getByTestId("s09-row-6").boundingBox())!;
    expect(a.height).toBeGreaterThanOrEqual(44);
    expect(Math.round(b.y - (a.y + a.height))).toBe(tokens.space[3]);
    await expect(page.getByTestId("s09-row-7")).toHaveCSS("border-radius", `${tokens.radius.md}px`);
    if (desk) {
      expect(a.width).toBeGreaterThanOrEqual(358);
      expect(a.width).toBeLessThanOrEqual(442);
      const detail = (await page.getByTestId("s10").boundingBox())!;
      expect(detail.width).toBeLessThanOrEqual(tokens.layout.readingMax + 2);
      expect(detail.x - (a.x + a.width)).toBeGreaterThanOrEqual(30);
      await expect(page.getByTestId("s09-row-7")).toHaveAttribute("aria-current", "true");
      await expect(page.getByTestId("s10-title")).toContainText("Hand an account");
    } else {
      // Onyx layout.gutterPhone is 20 px each side on 390 px phoneWidth.
      expect(Math.abs(a.width - (tokens.layout.phoneWidth - 2 * tokens.layout.gutterPhone))).toBeLessThanOrEqual(2);
      await expect(page.getByTestId("s10")).toHaveCount(0);
    }
  });

  test("320 px reflow has no sideways scroll", async ({ page }) => {
    test.skip(isDesk(page), "phone width only");
    await page.setViewportSize({ width: 320, height: 700 });
    await open(page, listPath());
    await expect(page.getByTestId("s09-row-6")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.goto(urlFor("default", detailPath("6")));
    await expect(page.getByTestId("s10-dock")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("watch-only hides Needs you and every you edge", async ({ page }) => {
    await open(page, listPath(), { who: "watch" });
    await expect(page.getByTestId("s09-row-6")).toBeVisible();
    await expect(page.getByTestId("s09-tab-needs")).toHaveCount(0);
    await expect(page.getByRole("tab").first()).toHaveText(/Open/);
    await expect(page.locator('[data-state="you"]')).toHaveCount(0);
  });

  test("empty, loading, error and kept strips", async ({ page }) => {
    await open(page, listPath(), { scenario: "needsEmpty" });
    await expect(page.getByTestId("s09-empty")).toContainText("Nothing needs you");
    await page.getByRole("button", { name: "Open proposals" }).click();
    await expect(page.getByTestId("s09-tab-active")).toHaveAttribute("aria-selected", "true");

    await page.goto(urlFor("loading", listPath()));
    await expect(page.locator(".pp-skel .os-strip")).toHaveCount(3);

    await page.goto(urlFor("error", listPath()));
    await expect(page.getByTestId("s09-error")).toContainText("Could not read proposals from either endpoint.", { timeout: 15_000 });
    await expect(page.getByTestId("s09-error").getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("stale strip and filters", async ({ page }) => {
    await open(page, listPath("active"), { scenario: "staleStrip" });
    await expect(page.getByTestId("s09-row-6-stale")).toBeVisible();
    await page.getByTestId("s09-filter-kind").selectOption("Swap");
    await expect(page.locator('[data-testid^="s09-row-"][data-state]')).toHaveCount(1);
    await expect(page.getByTestId("s09-row-5")).toBeVisible();
  });
});

test.describe("S10 proposal detail", () => {
  for (const [index, want] of Object.entries(EXPECTED)) {
    test(`proposal ${index}`, async ({ page }) => {
      await open(page, detailPath(index));
      const s10 = page.getByTestId("s10");
      await expect(s10).toHaveAttribute("data-status", /\w+/);
      await expect(page.getByTestId("s10-title")).toHaveText(/[A-Za-z]{3,}/);
      if (want.tabs.includes("history")) {
        await expect(page.getByTestId("s10-decided")).toContainText(want.status!);
        await expect(page.getByTestId("s10-sim-tag")).toHaveCount(0);
      } else {
        await expect(page.getByTestId("s10-sim-tag")).toBeVisible();
        await expect(page.getByTestId("s10-decided")).toHaveCount(0);
      }
      await expect(page.getByTestId("s10-approvals")).toBeVisible();
      await expect(page.getByTestId("s10-endpoints")).toContainText("Accounts match");
      await expect(page.getByTestId("s10-endpoints").locator(".pd-ep")).toHaveCount(2);
      if (want.status) await expect(page.getByTestId("s10-status")).toHaveText(new RegExp(want.status, "i"));
      if (want.dock) await expect(page.getByTestId("s10-dock")).toHaveAttribute("data-dock", want.dock);
      else await expect(page.getByTestId("s10-dock")).toHaveCount(0);
      const perp = ["4", "6", "8"].includes(index);
      await expect(page.getByTestId("s10-panel-venue")).toHaveCount(perp ? 1 : 0);
      if (index === "6") {
        await expect(page.getByTestId("s10-exposure-before")).toHaveAttribute("data-value", "3.43");
        await expect(page.getByTestId("s10-exposure-after")).toHaveAttribute("data-value", "5.18");
      }
      const dock = page.getByTestId("s10-dock");
      if (await dock.count()) {
        const filled = dock.locator(".os-btn--primary, .os-btn--danger, .os-btn--pass");
        expect(await filled.count()).toBeLessThanOrEqual(1);
        for (const b of await dock.locator(".os-btn").all()) expect(Math.round((await b.boundingBox())!.height)).toBe(tokens.layout.controlHeight);
      }
    });
  }

  test("numeric targets", async ({ page }) => {
    await open(page, detailPath("6"));
    await expect(page.getByTestId("s10-dock")).toBeVisible();
    const h = height(page);
    const desk = isDesk(page);
    expect((await top(page, "s10-title")) / h).toBeLessThanOrEqual((desk ? 0.38 : 0.16) + 0.01);
    expect((await top(page, "s10-sim-tag")) / h).toBeLessThanOrEqual((desk ? 0.62 : 0.48) + 0.01);
    const reject = (await page.getByTestId("s10-reject").boundingBox())!;
    const approve = (await page.getByTestId("s10-approve").boundingBox())!;
    // Kit .os-row uses space.3 (12 px) between buttons in Onyx.
    expect(Math.round(approve.x - (reject.x + reject.width))).toBe(tokens.space[3]);
    expect(approve.y + approve.height).toBeLessThanOrEqual(h);
    await expect(page.getByTestId("s10-dock")).toContainText(`Signs with ${WALLET_NAME}, key 4KDr…4HHf`);
  });

  test("an unknown instruction blocks approve and offers only reject", async ({ page }) => {
    await open(page, detailPath("7"));
    await expect(page.getByTestId("s10-flags")).toBeVisible();
    await expect(page.getByTestId("s10-flag-VAULT_TAKEOVER")).toBeVisible();
    await expect(page.getByTestId("s10-sim-tag")).toHaveAttribute("data-verdict", "stop");
    await expect(page.getByTestId("s10-dock")).toHaveAttribute("data-dock", "unknown");
    await expect(page.getByTestId("s10-unknown")).toContainText("Unknown instruction. Cannot approve or execute.");
    // The instruction list agrees with the block.
    await expect(page.getByTestId("s10-actions")).toContainText("Cannot approve or execute.");
    await expect(page.getByTestId("s10-actions")).not.toContainText("Do not approve unless you know what it does.");
    await expect(page.getByTestId("s10-reject")).toBeVisible();
    await expect(page.getByTestId("s10-approve")).toHaveCount(0);
    await expect(page.getByTestId("s10-ack")).toHaveCount(0);
    await expect(page.getByTestId("s10-execute")).toHaveCount(0);
    const flags = (await page.getByTestId("s10-flags").boundingBox())!;
    const dock = (await page.getByTestId("s10-dock").boundingBox())!;
    expect(flags.y).toBeLessThan(dock.y);
  });

  test("a newly calculated Stop locks an unflagged vote until explicit acknowledgement", async ({ page }) => {
    await page.route("**/*", route => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" ? route.continue() : route.abort();
  });
  await page.clock.setFixedTime(PINNED_NOW);
    await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
    await page.goto(`/src/features/intel/tests/harness.html?scenario=unflagged&at=${encodeURIComponent(detailPath("9"))}`);
    await expect(page.getByTestId("s10-flags")).toHaveCount(0);
    await expect(page.getByTestId("s10-price-gate")).toContainText("outside your 0.50% price tolerance");
    await expect(page.getByTestId("s10-approve")).toBeDisabled();
    await expect(page.getByTestId("s10-reject")).toBeEnabled();
    await page.getByTestId("s10-ack").check();
    await expect(page.getByTestId("s10-approve")).toBeEnabled();
    await page.clock.setFixedTime(PINNED_NOW + 61_000);
    await expect(page.getByTestId("s10-price-gate")).toHaveAttribute("data-level", "review");
    await expect(page.getByTestId("s10-approve")).toBeDisabled();
    await expect(page.getByTestId("s10-ack")).not.toBeChecked();
  });

  test("a missing direct price requires review and keeps rejection available", async ({ page }) => {
    await page.route("**/*", route => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" ? route.continue() : route.abort();
  });
  await page.clock.setFixedTime(PINNED_NOW);
    await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
    await page.goto(`/src/features/intel/tests/harness.html?scenario=unknownprice&at=${encodeURIComponent(detailPath("10"))}`);
    await expect(page.getByTestId("s10-price-gate")).toHaveAttribute("data-level", "review");
    await expect(page.getByTestId("s10-approve")).toBeDisabled();
    await expect(page.getByTestId("s10-reject")).toBeEnabled();
  });

  test("a known danger flag keeps approve locked until acknowledged", async ({ page }) => {
    await open(page, detailPath("7"), { scenario: "flaggedKnown" });
    await expect(page.getByTestId("s10-flags")).toBeVisible();
    await expect(page.getByTestId("s10-flag-VAULT_TAKEOVER")).toBeVisible();
    await expect(page.getByTestId("s10-sim-tag")).toHaveAttribute("data-verdict", "stop");
    const approve = page.getByTestId("s10-approve");
    await expect(approve).toHaveText("Approve anyway");
    await expect(approve).toBeDisabled();
    await page.getByTestId("s10-ack").check();
    await expect(approve).toBeEnabled();
    const flags = (await page.getByTestId("s10-flags").boundingBox())!;
    const dock = (await page.getByTestId("s10-dock").boundingBox())!;
    expect(flags.y).toBeLessThan(dock.y);
  });

  test("raw view shows the unknown program's accounts and data", async ({ page }) => {
    await open(page, detailPath("7"));
    await page.getByTestId("s10-raw-toggle").getByRole("button", { name: "Raw" }).click();
    const raw = page.getByTestId("s10-raw");
    await expect(raw).toContainText("e445a52e51cb9a1d40420f0000000000");
    await expect(raw).toContainText("writable");
  });

  test("dock states", async ({ page }) => {
    const cases: [TestScenario, string, Who, string, string][] = [
      ["mismatch", "6", "controller", "mismatch", "Endpoints disagree. Nothing to sign."],
      ["default", "7", "controller", "unknown", "Unknown instruction. Cannot approve or execute."],
      ["unknownApproved", "5", "controller", "unknown", "Unknown instruction. Cannot approve or execute."],
      ["default", "6", "treasurer", "waiting", "You approved. Waiting on 1 more."],
      ["default", "5", "controller", "locked", "Unlocks in"],
      ["ready", "5", "controller", "ready", "Execute check passed"],
      ["execFailed", "5", "controller", "execFailed", "Execution blocked"],
      ["repropose", "5", "controller", "repropose", "Propose again"],
      ["keeperWait", "4", "controller", "settlement", "Waiting for keeper"],
      ["default", "4", "controller", "settlement", "Filled"],
      ["default", "3", "controller", "rejected", "Rejected. Nothing moved."],
      ["approveExecute", "6", "controller", "vote", "Approve and execute"],
      ["default", "6", "watch", "watch", "Connect a wallet to vote"],
    ];
    for (const [scenario, index, who, dock, words] of cases) {
      const p = await page.context().newPage();
      await open(p, detailPath(index), { scenario, who });
      await expect(p.getByTestId("s10-dock"), `${scenario} #${index}`).toHaveAttribute("data-dock", dock);
      await expect(p.getByTestId("s10-dock")).toContainText(words);
      if (dock === "mismatch" || dock === "execFailed" || dock === "unknown") {
        await expect(p.getByTestId("s10-approve")).toHaveCount(0);
        await expect(p.getByTestId("s10-execute")).toHaveCount(0);
      }
      if (scenario === "default" && index === "7") {
        await expect(p.getByTestId("s10-reject")).toHaveCount(1);
        await expect(p.getByTestId("s10-cancel")).toHaveCount(0);
      }
      if (scenario === "unknownApproved") {
        await expect(p.getByTestId("s10-cancel")).toHaveCount(1);
        await expect(p.getByTestId("s10-reject")).toHaveCount(0);
      }
      await p.close();
    }
  });

  test("loading keeps the final layout", async ({ page }) => {
    await open(page, detailPath("6"), { scenario: "loading" });
    await expect(page.getByTestId("s10-loading")).toBeVisible();
  });
});

test.describe("panel host", () => {
  const PANEL = fileURLToPath(new URL("../../../panels/why/panel.tsx", import.meta.url));
  const FOLDER = fileURLToPath(new URL("../../../panels/why/", import.meta.url));

  test("a panel folder dropped into src/panels renders in S10", async ({ page }, info) => {
    test.skip(info.project.name !== "1280", "writes a file; one project is enough");
    test.skip(existsSync(FOLDER), "the why panel exists; its own spec covers it");
    mkdirSync(FOLDER);
    try {
      writeFileSync(PANEL, 'export default function Panel({ proposal }: { proposal: { index: string } }) {\n  return <p data-testid="dropped-panel">Panel for {proposal.index}</p>;\n}\n');
      await open(page, detailPath("6"));
      await expect(page.locator('[data-panel="why"]')).toContainText("Panel for 6", { timeout: 20_000 });
      const venue = (await page.locator('[data-panel="venue"]').boundingBox())!;
      const why = (await page.locator('[data-panel="why"]').boundingBox())!;
      expect(why.y).toBeGreaterThan(venue.y);
    } finally {
      rmSync(PANEL, { force: true });
      rmSync(FOLDER, { recursive: true, force: true });
    }
  });
});

test.describe("Inbox and execution", () => {
  test("keyboard search, status filters and Back preserve the selected strip without publishing private text", async ({ page }) => {
    const requests: string[] = [];
    page.on("request", req => requests.push(req.url() + " " + (req.postData() ?? "")));
    await open(page, listPath("active"), { scenario: "search" });
    await page.getByTestId("s09-filter-stage").selectOption("waiting");
    await page.getByTestId("s09-filter-kind").selectOption("Swap");
    await page.getByTestId("s09-filter-vault").selectOption("0");
    const toggle = page.getByRole("button", { name: "Search", exact: true });
    await toggle.focus();
    await page.keyboard.press("Enter");
    const input = page.getByRole("searchbox");
    await expect(input).toBeFocused();
    await input.fill("maker reserve");
    await expect(page.locator(".pp-groups .os-strip")).toHaveCount(1);
    const row = page.getByTestId("s09-row-5");
    await input.press("Enter");
    await expect(row).toBeFocused();
    await row.press("Enter");
    await expect(page.getByTestId("s10-timing")).toBeVisible();
    const at = new URL(page.url());
    expect(at.pathname.endsWith("/proposals/5")).toBe(true);
    expect(at.searchParams.get("stage")).toBe("waiting");
    expect(at.searchParams.get("kind")).toBe("Swap");
    expect(at.searchParams.get("vault")).toBe("0");
    expect(at.href).not.toMatch(/reserve/i);
    await expect(page.locator(".pd-memo")).toContainText("Market maker reserve");
    if (isDesk(page)) await page.goBack();
    else await page.getByRole("button", { name: "Back to proposals" }).click();
    await expect(row).toBeFocused();
    await expect(input).toHaveValue("maker reserve");
    await expect(page.getByTestId("s09-filter-stage")).toHaveValue("waiting");
    await input.fill("no other result");
    await expect(page.getByTestId("s09-no-matches")).toBeVisible();
    await input.press("Escape");
    await expect(toggle).toBeFocused();
    expect(requests.some(request => /reserve|other.result/i.test(request))).toBe(false);
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]));
    expect(storage).not.toMatch(/reserve|other.result/i);
  });

  test("ready, my vote, voted, blocked and draft match the visible status", async ({ page }) => {
    await open(page, listPath("active"), { scenario: "ready" });
    const filter = page.getByTestId("s09-filter-stage");
    for (const [stage, indexes] of [["ready", [5]], ["vote", [7, 6]], ["voted", [5]], ["blocked", [7]], ["draft", [8]]] as const) {
      await filter.selectOption(stage);
      await expect(page.locator(".pp-groups .os-strip")).toHaveCount(indexes.length);
      for (const index of indexes) await expect(page.getByTestId(`s09-row-${index}`)).toBeVisible();
    }
    await page.getByTestId("s09-row-8").click();
    await expect(page.getByTestId("s10-status")).toHaveText("Draft");
    await expect(page.getByTestId("s10-dock")).toHaveCount(0);
  });

  test("a single cancellation vote leaves a countdown and cannot be repeated", async ({ page }) => {
    await open(page, detailPath("5"), { scenario: "cancelVote" });
    const detail = page.getByTestId("s10-timing");
    await expect(page.getByTestId("s10-cancel-count")).toHaveText("1 of 2 votes to cancel");
    await expect(detail).toContainText("You voted to cancel.");
    await expect(detail).toContainText("partial vote doesn’t pause execution.");
    await expect(detail.locator("time")).toHaveAttribute("datetime", new Date(PINNED_NOW + 356_000).toISOString());
    await expect(page.getByTestId("s10-countdown")).toContainText("5:56");
    await expect(page.getByTestId("s10-cancel")).toHaveCount(0);
    await expect(page.getByTestId("s10-execute")).toHaveCount(0);
    await expect(detail).toContainText("The swap uses its original limits.");
    await expect(page.getByTestId("s10-actions")).toContainText("Unverified asset");
  });

  test("approved stale and blocked proposals retain an eligible cancellation path", async ({ page }) => {
    await open(page, detailPath("5"), { scenario: "staleApproved" });
    await expect(page.getByTestId("s10-timing")).toContainText("stale vault approval");
    await expect(page.getByTestId("s10-timing")).toContainText("Treasurer");
    await expect(page.getByTestId("s10-cancel")).toHaveText("Vote to cancel");
    await page.goto(urlFor("missingUnlock", detailPath("5")));
    await expect(page.getByTestId("s10-timing")).toContainText("Unlock time unverified");
    await expect(page.getByTestId("s10-execute")).toHaveCount(0);
    await expect(page.getByTestId("s10-countdown")).toHaveCount(0);
    await expect(page.getByTestId("s10-cancel")).toBeEnabled();
    await page.goto(urlFor("execFailed", detailPath("5")));
    await expect(page.getByTestId("s10-cancel")).toBeEnabled();
    await expect(page.getByTestId("s10-execute")).toHaveCount(0);
  });

  test("cached data keeps the proposal readable when a refresh fails and suspends signing", async ({ page }) => {
    await open(page, detailPath("5"), { scenario: "cachedDetail" });
    await expect(page.getByTestId("s10-cancel")).toBeEnabled();
    await page.evaluate(() => window.dispatchEvent(new Event("inbox-offline")));
    await page.getByRole("button", { name: "Refresh proposal" }).click();
    await expect(page.getByTestId("s10-cached")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("s10-title")).toBeVisible();
    await expect(page.getByTestId("s10-sim-tag")).toContainText("Earlier simulation");
    await expect(page.getByTestId("s10-dock")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  for (const mode of ["day", "night"] as const) {
    test(`geometry, contrast and controls in ${mode} mode`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: mode === "day" ? "light" : "dark", reducedMotion: "reduce" });
      await open(page, listPath("active"), { scenario: "staleApproved" });
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await page.getByRole("searchbox").fill("swap");
      await expect(page.getByTestId("s09-row-5")).toBeVisible();
      await geometry(page, mode, "list");
      await page.getByTestId("s09-row-5").click();
      await expect(page.getByTestId("s10-timing")).toBeVisible();
      await expect(page.getByTestId("s10-cancel")).toBeVisible();
      await geometry(page, mode, "timing");
    });
  }
});

for (const scenario of ["payments", "paymentRepeat", "paymentMixed"] as const) {
  test("payment summary and every decoded destination · " + scenario, async ({ page }) => {
    await open(page, listPath("active"), { scenario });
    const row = page.getByTestId("s09-row-6");
    const heading = scenario === "paymentRepeat" ? "2 transfers to 1 account" : "Send to 2 accounts";
    await expect(row).toContainText(heading);
    await expect(row).not.toContainText("Arbitrary");
    if (scenario === "paymentRepeat") await expect(row).toContainText("Repeated destination");
    if (scenario === "paymentMixed") await expect(row).not.toContainText("100 USDC");
    else await expect(row).toContainText(/100\.000001\sUSDC/);
    await row.click();
    await expect(page.getByTestId("s10-title")).toHaveText(heading);
    const notes = page.getByTestId("s10-payment-notes");
    await expect(notes).toContainText("rent");
    if (scenario === "paymentMixed") {
      await expect(notes).toContainText("different tokens");
      await expect(page.getByTestId("s10-amount")).toHaveCount(0);
    } else {
      await expect(page.getByTestId("s10-amount")).toContainText(/Transfer total.*100\.000001\sUSDC/);
    }
    if (scenario === "paymentRepeat") await expect(notes).toContainText("more than once");
    const actions = page.getByTestId("s10-actions");
    await expect(actions).toContainText("To token account " + KEYS.director);
    await expect(actions).toContainText(scenario === "paymentRepeat" ? KEYS.director : KEYS.treasurer);
    await expect(actions).not.toContainText("Arbitrary");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  });
}
