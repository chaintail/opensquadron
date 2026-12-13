/**
 * Page boot, offline network isolation, hold-to-confirm interaction, and layout checks
 * shared across the QA-01 browser suite.
 */
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { installFixtureWallet } from "./wallet.ts";
import type { WalletBridgeState } from "./wallet.ts";

export const FIXTURE_MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
export const CONTROLLER_KEY = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
export const TREASURER_KEY = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
export const AGENT_KEY = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";

export interface LocalSignScenario {
  mismatch?: boolean;
  executeFails?: boolean;
  settlement?: "filled" | "refunded" | "failed";
  down?: boolean;
  stale?: boolean;
}

export interface BootOptions {
  identity?: "wallet" | "watch" | "none";
  address?: string;
  walletName?: string;
  autoConnect?: boolean;
  clock?: boolean;
  scenario?: LocalSignScenario;
}

export interface PageHarness {
  readonly errors: string[];
  assertClean(): void;
}

function isLocalUrl(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Configures a Playwright page for offline fixture runs: blocks all non-loopback requests,
 * captures uncaught page errors, and installs either the injected wallet or watch-only identity.
 */
export async function bootFixturePage(page: Page, options: BootOptions = {}): Promise<PageHarness> {
  const {
    identity = "wallet",
    address = CONTROLLER_KEY,
    walletName = "Squadron Wallet",
    autoConnect = true,
    clock = false,
    scenario,
  } = options;

  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.context().route("**/*", (route) => (isLocalUrl(route.request().url()) ? route.continue() : route.abort()));

  if (clock) await page.clock.install();

  if (scenario !== undefined) {
    await page.addInitScript((s) => {
      (globalThis as { __opensquadronLocalChain?: unknown }).__opensquadronLocalChain = s;
    }, scenario);
  }

  if (identity === "wallet") {
    await page.addInitScript(installFixtureWallet, { address, name: walletName, autoConnect });
  } else if (identity === "watch") {
    await page.addInitScript((watchKey) => {
      window.localStorage.setItem("opensquadron.watch.v1", watchKey);
    }, address);
  }

  return {
    errors,
    assertClean() {
      expect(errors, `Uncaught browser errors: ${errors.join("; ")}`).toEqual([]);
    },
  };
}

/** Updates the development sign stack's local chain scenario while a page is open. */
export async function steerLocalChain(page: Page, scenario: LocalSignScenario): Promise<void> {
  await page.evaluate((s) => {
    (globalThis as { __opensquadronLocalChain?: unknown }).__opensquadronLocalChain = s;
  }, scenario);
}

/** Reads the injected fixture wallet's signature counter. */
export async function walletSignedCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __e2eWallet?: WalletBridgeState }).__e2eWallet?.signed ?? 0);
}

/** Configures whether the injected fixture wallet declines the next signature request. */
export async function setWalletReject(page: Page, reject: boolean): Promise<void> {
  await page.evaluate((next) => {
    const w = (window as unknown as { __e2eWallet?: WalletBridgeState }).__e2eWallet;
    if (w) w.reject = next;
  }, reject);
}

/** Presses and holds a HoldToConfirm button until it completes and leaves the DOM (or phase advances). */
export async function holdToConfirm(page: Page, testId = "s11-hold", timeout = 8_000): Promise<void> {
  const button = page.getByTestId(testId);
  await expect(button).toBeEnabled({ timeout: 15_000 });
  const box = await button.boundingBox();
  if (!box) throw new Error(`Hold button ${testId} has no bounding box`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  try {
    await button.waitFor({ state: "detached", timeout });
  } finally {
    await page.mouse.up();
  }
}

/** Verifies the document has no horizontal overflow at the active viewport width. */
export async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth, `Horizontal overflow: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`).toBeLessThanOrEqual(
    overflow.clientWidth + 1,
  );
}

/** Checks that visible interactive controls inside `<main>` meet the 44 px minimum touch target on phones. */
export async function findSmallTouchTargets(page: Page, minPx = 44): Promise<string[]> {
  return page.evaluate((min) => {
    const main = document.querySelector("main");
    if (!main) return [];
    const bad: string[] = [];
    for (const el of main.querySelectorAll("button, a[href], input[type=checkbox], select")) {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden" || style.display === "none") continue;
      if (el.closest("[aria-hidden='true']")) continue;
      if (rect.height < min - 1) {
        const id = el.getAttribute("data-testid") ?? el.textContent?.trim().slice(0, 28) ?? el.tagName;
        bad.push(`${id} (${Math.round(rect.width)}x${Math.round(rect.height)})`);
      }
    }
    return bad;
  }, minPx);
}

/** A VM network change can interrupt an unmounted development entry point on localhost.
 * Repeat only the document load in that case. No actions, RPC errors or assertions are retried. */
export async function openFixturePage(page: Page, path: string): Promise<void> {
  let interrupted = false;
  const failed = (request: import("@playwright/test").Request) => {
    if (request.resourceType() === "script" && isLocalUrl(request.url()) &&
      request.failure()?.errorText === "net::ERR_NETWORK_CHANGED") interrupted = true;
  };
  page.on("requestfailed", failed);
  try {
    await page.goto(path);
    if (interrupted && !(await page.locator("#root > *").count())) await page.goto(path);
  } finally {
    page.off("requestfailed", failed);
  }
}
