/**
 * Consolidated fixture browser suite across every merged web screen at desktop (1280x800) and
 * phone (390x844) widths, exercising the real app shell (`index.html` + folder-registered routes
 * and detail panels) with offline network isolation and an injected wallet-standard wallet.
 */
import { expect, test } from "@playwright/test";
import type { TestInfo } from "@playwright/test";
import {
  FIXTURE_MULTISIG,
  assertNoHorizontalOverflow,
  bootFixturePage,
  openFixturePage,
  findSmallTouchTargets,
  walletSignedCount,
} from "./support/page.ts";
import { FIXTURE_ROUTES } from "./support/routes.ts";

const isPhone = (info: TestInfo): boolean => info.project.name === "phone";

test.describe("all merged screens on fixtures", () => {
  for (const route of FIXTURE_ROUTES) {
    test(`${route.screen} (${route.feature}) renders without errors or overflow`, async ({ page }) => {
      const harness = await bootFixturePage(page, { identity: route.identity ?? "wallet" });
      await openFixturePage(page, route.path);
      const root = page.getByTestId(route.rootTestId);
      await expect(root).toBeVisible({ timeout: 30_000 });
      await expect(root).not.toHaveAttribute("aria-busy", "true");
      await expect(root).not.toHaveAttribute("data-state", /^(loading|error)$/);
      await assertNoHorizontalOverflow(page);
      harness.assertClean();
    });
  }
});

test.describe("fixture user flows", () => {
  for (const action of ["send", "swap"] as const) {
    test(`Vault 1 opens ${action} with the selected account and no signature`, async ({ page }) => {
      const harness = await bootFixturePage(page, { identity: "wallet" });
      await openFixturePage(page, `/s/${FIXTURE_MULTISIG}`);
      await page.getByTestId("s05-vault-select").click();
      await page.getByRole("option", { name: /Vault 1/ }).click();
      const link = page.getByTestId(`s05-${action}`);
      await expect(link).toHaveAttribute("href", `/s/${FIXTURE_MULTISIG}/${action}?vault=1`);
      await link.click();
      if (action === "swap") {
        await expect(page.getByRole("combobox", { name: "From vault" })).toHaveValue("1");
      } else {
        await expect(page.getByTestId("s07-vault")).toContainText("Vault 1");
      }
      expect(await walletSignedCount(page)).toBe(0);
      await assertNoHorizontalOverflow(page);
      harness.assertClean();
    });
  }

  test("Home, navigation and Needs you agree while a time lock awaits a fresh read", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "wallet", clock: true });
    await page.route(/\/src\/app\/devProvider\.ts(?:\?.*)?$/, route => route.fulfill({
      contentType: "text/javascript",
      body: `
        import { createFixtureData, createFixtureProvider } from "/src/data/fixture/index.ts";
        export function createDevProvider() {
          const data = createFixtureData();
          const unlock = Date.now() + 60_000;
          const swap = data.proposals.find(p => p.index === "5");
          swap.statusAt = unlock - data.snapshot.timeLockSec * 1000;
          swap.executableAt = unlock;
          const base = createFixtureProvider(data);
          return { async read(name, params, context) {
            const rows = await base.read(name, params, context);
            if (name === "useProposals" && Date.now() >= unlock) delete rows.find(p => p.index === "5").executeCheck;
            return rows;
          }};
        }
      `,
    }));
    await openFixturePage(page, "/s/" + FIXTURE_MULTISIG);
    const title = page.locator("#s05-needs-title");
    const proposals = page.getByRole("navigation", { name: "Main", exact: true }).getByRole("link", { name: /^Proposals\b/ });
    await expect(proposals).toHaveAccessibleName("Proposals, 2 proposals need your attention");
    await expect(title).toContainText("2");
    await page.clock.fastForward("01:01");
    await expect(proposals).toHaveAccessibleName("Proposals, 3 proposals need your attention");
    await expect(title).toContainText("3");
    await page.getByTestId("s05-all-proposals").click();
    await expect(page.getByTestId("s09-tab-needs-count")).toHaveText("3");
    await expect(page.getByTestId("s09-row-5")).toBeVisible();
    await assertNoHorizontalOverflow(page);
    expect(await walletSignedCount(page)).toBe(0);
    harness.assertClean();
  });

  test("S09 Proposals, S10 Proposal Detail with venue/intel/why panels, and S18 Checks", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "wallet" });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals`);
    await expect(page.getByTestId("s09-row-7")).toBeVisible();
    await expect(page.getByTestId("s09-row-6")).toBeVisible();

    // Active and History tabs expose the full fixture proposal set.
    await page.getByTestId("s09-tab-active").click();
    await expect(page.getByTestId("s09-row-5")).toBeVisible();
    await page.getByTestId("s09-tab-history").click();
    await expect(page.getByTestId("s09-row-4")).toBeVisible();

    // Proposal #6 renders S10 with the venue and why panels registered by folder.
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6`);
    await expect(page.getByTestId("s10")).toBeVisible();
    await expect(page.getByTestId("s10-endpoints")).toContainText("Accounts match");
    await expect(page.getByTestId("s10-panel-venue")).toBeVisible();
    await expect(page.getByTestId("s10-panel-why")).toBeVisible();

    // Proposal #7 renders the danger flag, intel panel and raw view; its unknown instruction blocks
    // approval in the dock, which offers reject only.
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/7`);
    await expect(page.getByTestId("s10-flag-VAULT_TAKEOVER")).toBeVisible();
    await expect(page.getByTestId("s10-panel-intel")).toBeVisible();
    await expect(page.getByTestId("s10-unknown")).toContainText("Unknown instruction. Cannot approve or execute.");
    await expect(page.getByTestId("s10-reject")).toBeEnabled();
    await expect(page.getByTestId("s10-approve")).toHaveCount(0);
    await expect(page.getByTestId("s10-ack")).toHaveCount(0);
    await page.getByTestId("s10-raw-toggle").getByRole("button", { name: "Raw" }).click();
    await expect(page.getByTestId("s10-raw")).toContainText("e445a52e51cb9a1d40420f0000000000");

    // S18 Intelligence Checks screen for Proposal #5.
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/5/checks`);
    await expect(page.getByTestId("s18")).toBeVisible();
    await expect(page.getByTestId("s18-verdict")).toBeVisible();
    await assertNoHorizontalOverflow(page);
    harness.assertClean();
  });

  for (const custom of [false, true]) {
    test(`S23 Policy confirms absence and ${custom ? "stays read-only for custom servers" : "offers a draft without writing"}`, async ({ page, baseURL }) => {
      const harness = await bootFixturePage(page, { identity: "wallet" });
      if (!baseURL) throw new Error("Missing local test server");
      const serverUrl = custom ? "https://policy.test" : new URL(baseURL).origin;
      await page.addInitScript((serverUrl) => {
        localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
          version: 1, network: "mainnet-beta", serverUrl,
          rpcPrimary: "https://independent-a.test", rpcSecondary: "https://independent-b.test",
        }));
      }, serverUrl);
      const root = `${serverUrl}/v1/squadrons/${FIXTURE_MULTISIG}`;
      const missing = new Map([
        [root + "/policy", "POLICY_NOT_FOUND"],
        [root + "/policy/pending", "PENDING_POLICY_NOT_FOUND"],
        [root + "/agent", "AGENT_NOT_FOUND"],
      ]);
      const reads = new Set<string>();
      const writes: string[] = [];
      await page.route(serverUrl + "/v1/**", async (route) => {
        const request = route.request();
        const code = missing.get(request.url());
        if (request.method() !== "GET") writes.push(request.method());
        if (!code || request.method() !== "GET") return route.abort();
        reads.add(code);
        return route.fulfill({
          status: 404, headers: { "access-control-allow-origin": "*" }, json: { error: { code } },
        });
      });
      await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/policy`);
      await expect(page.getByTestId("s23-empty")).toBeVisible();
      if (custom) {
        await expect(page.getByTestId("s23-why")).toContainText("Member sign-in is off for custom servers");
        await expect(page.getByTestId("s23-setup")).toHaveAttribute("href", "/settings?help=server");
        await expect(page.getByTestId("s23-edit")).toHaveCount(0);
        await expect(page.getByTestId("s23-sign")).toHaveCount(0);
      } else {
        await expect(page.getByTestId("s23-edit")).toBeVisible();
        await page.getByTestId("s23-edit").click();
        await expect(page.getByTestId("s23")).toHaveAttribute("data-mode", "edit");
        await expect(page.getByTestId("s23-group-policy")).toBeVisible();
        await expect(page.getByTestId("s23-sign")).toHaveText("Sign in to review");
      }
      expect(reads).toEqual(new Set(missing.values()));
      expect(writes).toEqual([]);
      expect(await walletSignedCount(page)).toBe(0);
      await assertNoHorizontalOverflow(page);
      harness.assertClean();
    });
  }

  test("390 px shell navigation and touch targets on key operational screens", async ({ page }, info) => {
    test.skip(!isPhone(info), "Phone-width layout check");
    const harness = await bootFixturePage(page, { identity: "wallet" });
    for (const path of [`/s/${FIXTURE_MULTISIG}`, `/s/${FIXTURE_MULTISIG}/proposals`, `/s/${FIXTURE_MULTISIG}/proposals/6/sign`]) {
      await openFixturePage(page, path);
      await expect(page.locator("main")).toBeVisible();
      await assertNoHorizontalOverflow(page);
      const small = await findSmallTouchTargets(page, 44);
      expect(small, `Controls smaller than 44 px on ${path}`).toEqual([]);
    }
    harness.assertClean();
  });
});

for (const mode of ["read", "write"] as const) {
  test(`settings remain usable after storage ${mode} denial`, async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "none" });
    await page.addInitScript((failure) => {
      const originalGet = Storage.prototype.getItem;
      const originalSet = Storage.prototype.setItem;
      const settingsKey = "opensquadron.settings.v1";
      Storage.prototype.getItem = function (key: string) {
        if (failure === "read" && key === settingsKey) throw new DOMException("Private mode", "SecurityError");
        return originalGet.call(this, key);
      };
      Storage.prototype.setItem = function (key: string, value: string) {
        if (key === settingsKey) throw new DOMException("Full", "QuotaExceededError");
        originalSet.call(this, key, value);
      };
    }, mode);
    await openFixturePage(page, "/more");
    const warning = page.getByTestId("settings-temporary");
    const theme = page.getByTestId("more-theme");
    await expect(theme).toBeVisible();
    if (mode === "read") await expect(warning).toBeVisible();
    else await expect(warning).toHaveCount(0);
    await theme.getByText("Night", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
    await expect(warning).toContainText("this tab only");
    await theme.getByText("Day", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "day");
    await assertNoHorizontalOverflow(page);
    expect(await walletSignedCount(page)).toBe(0);
    harness.assertClean();
  });
}

test("a USDC holding opens Swap on its exact vault and token", async ({ page }) => {
  const harness = await bootFixturePage(page);
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/assets?vault=1`);
  await page.getByTestId("s06-open-" + mint).click();
  await page.getByTestId("s06-detail-swap-1").click();
  await expect(page.getByLabel("From vault")).toHaveValue("1");
  await expect(page.getByLabel("Sell asset")).toHaveValue(mint);
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  expect(await walletSignedCount(page)).toBe(0);
  await assertNoHorizontalOverflow(page);
  harness.assertClean();
});
