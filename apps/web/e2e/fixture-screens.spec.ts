/**
 * Consolidated fixture browser suite across every merged web screen at desktop (1280x800) and
 * phone (390x844) widths, exercising the real app shell (`index.html` + folder-registered routes
 * and detail panels) with offline network isolation and an injected wallet-standard wallet.
 */
import { expect, test } from "@playwright/test";
import type { TestInfo } from "@playwright/test";
import {
  AGENT_KEY,
  CONTROLLER_KEY,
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
  test("Apps is one tap from the treasury and other tools keep the active squadron", async ({ page }, info) => {
    const harness = await bootFixturePage(page, { identity: "watch" });
    const target = FIXTURE_ROUTES.find(r => r.feature === "apps")!.path;
    const base = target.slice(0, -"/apps".length);
    await openFixturePage(page, base);
    const nav = page.getByRole("navigation", { name: "Main", exact: true });
    await nav.getByRole("link", { name: "Apps", exact: true }).click();
    await expect(page.getByTestId("apps-vault")).toBeVisible();
    await expect(nav.getByRole("link", { name: "Apps", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page).toHaveURL(new RegExp(target + "$"));
    await assertNoHorizontalOverflow(page);
    if (isPhone(info)) {
      await page.getByTestId("tab-more").click();
      await expect(page.getByTestId("more-risk")).toHaveAttribute("href", base + "/risk");
      await page.getByTestId("more-limits").click();
    } else {
      await nav.locator("summary").filter({ hasText: "Squadron" }).click();
      await nav.getByRole("link", { name: "Spending limits" }).click();
    }
    await expect(page.getByTestId("s31")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(base + "/limits$"));
    await assertNoHorizontalOverflow(page);
    expect(await walletSignedCount(page)).toBe(0);
    harness.assertClean();
  });

  test("Agents keeps the watch-only squadron through history and service setup", async ({ page }, info) => {
    const harness = await bootFixturePage(page, { identity: "watch" });
    const base = "/s/" + FIXTURE_MULTISIG;
    await openFixturePage(page, base);
    if (isPhone(info)) {
      await page.getByTestId("tab-more").click();
      await page.getByTestId("more-agents").click();
    } else {
      const nav = page.getByRole("navigation", { name: "Main", exact: true });
      await nav.locator("summary").filter({ hasText: "Squadron" }).click();
      await nav.getByRole("link", { name: "Agents", exact: true }).click();
    }
    const card = page.getByTestId("s22-off");
    await expect(card).toBeVisible();
    const tabs = page.getByRole("navigation", { name: "Agent views" });
    for (const label of ["Runs", "Briefings"]) {
      await tabs.getByRole("link", { name: label }).click();
      await expect(tabs.getByRole("link", { name: label })).toHaveAttribute("aria-current", "page");
      await expect(page).toHaveURL(new RegExp(base + "/agents/" + label.toLowerCase() + "$"));
      await expect(card.getByRole("link", { name: "Connection settings" })).toHaveAttribute("href", "/settings?help=server");
      await expect(page.getByTestId("s22-sign-in")).toHaveCount(0);
      await assertNoHorizontalOverflow(page);
    }
    await card.getByRole("link", { name: "View members" }).click();
    await expect(page).toHaveURL(new RegExp(base + "/members$"));
    expect(await walletSignedCount(page)).toBe(0);
    harness.assertClean();
  });

  test("Landing and Proof: public treasury view links to Proof signatures", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "none" });
    await openFixturePage(page, "/");
    await expect(page.getByTestId("landing-hero")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("landing-nav")).toHaveAttribute("aria-label", "$16,587.43");
    await expect(page.getByTestId("landing-watch-only")).toContainText("Watch only");
    await page.getByTestId("landing-proof").click();
    await expect(page).toHaveURL(/\/proof$/);
    await expect(page.getByTestId("proof")).toBeVisible();
    await expect(page.getByTestId("proof-row-0")).toBeVisible();
    await assertNoHorizontalOverflow(page);
    harness.assertClean();
  });

  test("S01 Connect, S03 Squadrons, S02 Settings, S26 Notifications", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "wallet", autoConnect: false });
    await openFixturePage(page, "/connect");
    await expect(page.getByTestId("s01")).toBeVisible();
    await page.getByTestId("s01-wallet-squadron-wallet").click();
    await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
    await expect(page.getByTestId("s01-key")).toContainText("4KDr");

    await openFixturePage(page, "/squadrons");
    await expect(page.getByTestId("s03-list")).toBeVisible();
    await page.getByTestId("s03-add").click();
    await expect(page.getByTestId("s03-add-sheet")).toBeVisible();

    await openFixturePage(page, "/settings");
    await expect(page.getByTestId("s02-network")).toBeVisible();
    await expect(page.getByTestId("s02-explorer")).toBeVisible();

    await openFixturePage(page, "/notifications");
    await expect(page.getByTestId("s26")).toBeVisible();
    await expect(page.getByTestId("s26-telegram")).toBeVisible();
    await assertNoHorizontalOverflow(page);
    harness.assertClean();
  });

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

  test("S05 Overview -> S06 Assets -> S07 Send flow", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "wallet" });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}`);
    await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
    await expect(page.getByTestId("s05-metric-threshold")).toContainText("2 of 3");

    // Vault selector switches NAV to Vault 1.
    await page.getByTestId("s05-vault-select").click();
    const vaultSheet = page.getByRole("dialog", { name: "Choose vault" });
    await expect(vaultSheet).toBeVisible();
    await vaultSheet.getByRole("option", { name: /Vault 1/ }).click();
    await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$3,004.98");

    // Assets screen shows vault holdings, venue equity, and receive sheet.
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/assets`);
    await expect(page.getByTestId("s06")).toBeVisible();
    await expect(page.getByTestId("s06-in-vaults")).toBeVisible();
    await page.getByTestId("s06-receive").click();
    await expect(page.getByTestId("s06-receive-sheet")).toBeVisible();

    // Send screen accepts an amount and a valid recipient address.
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/send`);
    await expect(page.getByTestId("s07")).toBeVisible();
    await page.getByTestId("s07-amount").fill("1");
    await page.getByTestId("s07-recipient").fill(CONTROLLER_KEY);
    await expect(page.getByTestId("s07-create")).toBeVisible();
    await assertNoHorizontalOverflow(page);
    harness.assertClean();
  });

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

  test("S19 Positions, S20 Hedge Planner, S21 Risk, S12 Members, S13 Health, S23 Policy", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "wallet" });

    // S19 Positions
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/positions`);
    await expect(page.getByTestId("s19")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s19-venue-jupiter")).toBeVisible();
    await expect(page.getByTestId("s19-venue-percolator")).toBeVisible();

    // S20 Hedge Planner reacts to ratio input
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/hedge`);
    await expect(page.getByTestId("s20")).toBeVisible();
    // This fixture lacks a complete SOL balance. Only a hypothetical amount can be priced.
    await expect(page.getByTestId("s20-result-wait")).toHaveText("Tracked SOL is unavailable.");
    await page.getByTestId("s20-exposure-edit").click();
    const amount = page.getByRole("textbox", { name: "SOL held, what-if amount" });
    await amount.fill("2");
    await amount.press("Enter");
    await expect(page.getByTestId("s20-create")).toHaveCount(0);
    const notional = page.getByTestId("s20-result-notional");
    await expect(notional).toBeVisible();
    const beforeNotional = await notional.textContent();
    await page.getByTestId("s20-ratio-input").fill("75");
    await page.getByTestId("s20-ratio-input").dispatchEvent("input");
    await expect(page.getByTestId("s20-ratio-value")).toContainText("75");
    await expect(notional).not.toHaveText(beforeNotional!);

    // S21 Risk
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/risk`);
    await expect(page.getByTestId("s21")).toBeVisible();
    await expect(page.getByTestId("s21-nav")).toBeVisible();
    await expect(page.getByTestId("s21-stress")).toBeVisible();

    // S12 Members shows agent with Initiate-only permissions
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/members`);
    await expect(page.getByTestId("s12")).toBeVisible();
    await expect(page.getByTestId(`s12-member-${AGENT_KEY}-agent`)).toBeVisible();
    await expect(page.getByTestId("s12-settings")).toBeVisible();

    // S13 Health
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/health`);
    await expect(page.getByTestId("s13")).toBeVisible();
    await expect(page.getByTestId("s13-summary")).toBeVisible();

    // With no configured service, absence has not been confirmed. Never invite a write.
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/policy`);
    await expect(page.getByTestId("s23-error")).toContainText("Choose a policy service in Settings");
    await expect(page.getByTestId("s23-retry")).toBeVisible();
    await expect(page.getByTestId("s23-setup")).toHaveAttribute("href", "/settings?help=server");
    for (const id of ["s23-empty", "s23-edit", "s23-sign"]) await expect(page.getByTestId(id)).toHaveCount(0);
    await assertNoHorizontalOverflow(page);
    await page.getByTestId("s23-setup").click();
    await expect(page.getByTestId("s02-help-server")).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("s02-help-server")).toContainText("No server set");
    expect(await walletSignedCount(page)).toBe(0);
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

  for (const identity of ["none", "wallet", "watch"] as const) {
    test(`320 px top bar with no squadron open: the word mark never meets the identity control (${identity})`, async ({ page }, info) => {
      test.skip(!isPhone(info), "Phone-width layout check");
      await page.setViewportSize({ width: 320, height: 640 });
      const harness = await bootFixturePage(page, { identity });
      const header = page.getByTestId("app-header");
      for (const path of ["/", "/create"]) {
        await openFixturePage(page, path);
        // A lazy-loaded pushed screen replaces the first-paint brand with its Back control.
        // Measure the actual route's header, never the detached placeholder between renders.
        if (path === "/create") await expect(header.getByTestId("shell-back")).toBeVisible();
        else await expect(header.locator(".os-top__start.os-only-p .os-wordmark")).toBeVisible();
        const start = header.locator(".os-top__start.os-only-p > *").first();
        const end = header.locator(".os-top__end > *").first();
        await expect(start).toBeVisible();
        await expect(end).toBeVisible();
        if (identity === "none") await expect(end).toHaveText("Connect");
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const a = (await start.boundingBox())!;
        const b = (await end.boundingBox())!;
        const apart = a.x + a.width <= b.x + 0.5 || a.y + a.height <= b.y + 0.5;
        expect(apart, `${path}: start ${JSON.stringify(a)} meets end ${JSON.stringify(b)}`).toBe(true);
        for (const box of [a, b]) expect(box.x + box.width, `${path}: inside 320 px`).toBeLessThanOrEqual(320.5);
        // The whole word mark stays: no mark-only header.
        if (path === "/") {
          const word = header.locator(".os-top__start.os-only-p .os-wordmark");
          await expect(word).toBeVisible();
          expect((await word.boundingBox())!.width).toBeGreaterThan(100);
        }
        await assertNoHorizontalOverflow(page);
      }
      harness.assertClean();
    });
  }

  test("the header member count line shows under the squadron name", async ({ page }, info) => {
    const harness = await bootFixturePage(page, { identity: "wallet" });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}`);
    const line = page.getByTestId("shell-member-line").filter({ visible: true }).first();
    await expect(line).toBeVisible();
    await expect(line).toContainText(/\d+ of \d+/);
    await expect(line.locator("svg").first()).toBeVisible();
    if (isPhone(info)) await expect(page.getByTestId("shell-squadron-phone").getByTestId("shell-member-line")).toBeVisible();
    harness.assertClean();
  });

  test("the header over the sign sheet names the proposal's squadron with its member count line", async ({ page }, info) => {
    const harness = await bootFixturePage(page, { identity: "wallet" });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toBeVisible();
    // Development builds sign for the squadron at its derived address; the header follows the page there.
    const multisig = new URL(page.url()).pathname.split("/")[2]!;
    const line = page.getByTestId("shell-member-line").filter({ visible: true }).first();
    await expect(line).toBeVisible();
    await expect(line).toContainText(/\d+ of \d+/);
    const name = isPhone(info) ? page.getByTestId("shell-squadron-phone") : page.getByTestId("shell-squadron");
    await expect(name).toContainText(multisig.slice(0, 4));
    if (isPhone(info)) await expect(page.getByTestId("shell-squadron-phone").getByTestId("shell-member-line")).toBeVisible();
    harness.assertClean();
  });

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
