import { expect, test, type Page } from "@playwright/test";
import { detailPath, injectWatch, KEYS, listPath, PINNED_NOW, urlFor } from "./support.ts";

type Name = "useProposal" | "useProposals";
type State = "hold" | "fail" | "ready";
const settings = (name: Name, state: State) => ({ name, state });

async function start(page: Page, name: Name, state: State) {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.addInitScript(injectWatch, KEYS.controller);
  await page.addInitScript(reads => { Object.assign(window, { reads }); }, settings(name, state));
  await page.clock.setFixedTime(PINNED_NOW);
  await page.goto(urlFor("accessibility", name === "useProposal" ? detailPath("6") : listPath("active")));
}

async function resume(page: Page, state: State) {
  await page.evaluate(value => {
    (window as unknown as { reads: ReturnType<typeof settings> }).reads.state = value;
    window.dispatchEvent(new Event("resume-proposal"));
  }, state);
}

for (const name of ["useProposals", "useProposal"] as const) {
  const list = name === "useProposals";
  const purpose = list ? "Proposal list" : "Proposal 6";
  const status = list ? "Loading proposals…" : "Loading proposal #6…";
  const id = list ? "s09-error" : "s10-error";

  test(purpose + " names held data, hides placeholder facts and preserves loaded navigation", async ({ page }) => {
    await start(page, name, "hold");
    const main = page.getByRole("main");
    await expect(page.locator(list ? ".pp-skel" : ".pd-skel")).toBeAttached();
    await expect(main.getByRole("status").filter({ hasText: status })).toHaveCount(1);
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    await session.detach();
    const active = nodes.filter(n => !n.ignored && n.properties?.some(p => p.name === "busy" && p.value.value));
    expect(active.some(n => n.name?.value === purpose)).toBe(true);
    expect(nodes.filter(n => !n.ignored && n.role?.value === "StaticText" && n.name?.value === status)).toHaveLength(1);
    const snapshot = await main.ariaSnapshot();
    expect(snapshot).not.toMatch(/#00|0 of 0|0\.0000 SOL|Open a short position/);
    await expect(page.locator(".pd-skel, .pp-skel").locator("a,button,input,[tabindex]")).toHaveCount(0);
    if (!list && (page.viewportSize()?.width ?? 0) >= 900) {
      await expect(page.getByTestId("s09-row-6")).toBeVisible();
      await page.getByTestId("s09-row-6").focus();
      await expect(page.getByTestId("s09-row-6")).toBeFocused();
    }
    await resume(page, "ready");
    await expect(page.getByTestId(list ? "s09-row-6" : "s10-title")).toBeVisible();
    await expect(main.getByRole("status").filter({ hasText: status })).toHaveCount(0);
    await expect(main.getByLabel(purpose, { exact: true })).not.toHaveAttribute("aria-busy", "true");
  });

  test(purpose + " clears busy on failure and restores keyboard focus after retry", async ({ page }) => {
    await start(page, name, "fail");
    const failure = page.getByTestId(id);
    await expect(failure).toBeVisible({ timeout: 12_000 });
    await expect(page.locator(list ? ".pp-list-col" : ".pd").first()).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator(list ? ".pp-skel" : ".pd-skel")).toHaveCount(0);
    await resume(page, "hold");
    const retry = failure.getByRole("button", { name: "Try again" });
    await retry.focus();
    await retry.press("Enter");
    await expect(page.locator(list ? ".pp-skel" : ".pd-skel")).toBeAttached();
    await resume(page, "ready");
    await expect(page.getByTestId(list ? "s09-row-6" : "s10-title")).toBeVisible();
    await expect(failure).toHaveCount(0);
    await expect(list ? page.locator(".pp-list-col a.os-strip").first() : page.getByTestId("s10")).toBeFocused();
  });

  test(purpose + " distinguishes an offline read and recovers on reconnect", async ({ page }) => {
    await start(page, name, "hold");
    await expect(page.locator(list ? ".pp-skel" : ".pd-skel")).toBeAttached();
    // Use the query client's network events in this local-only fixture. No browser network is needed.
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await resume(page, "fail");
    await expect(page.getByRole("status").filter({ hasText: list ? "Offline. Reconnect to load proposals." : "Offline. Reconnect to load proposal #6." })).toBeVisible();
    await expect(page.locator(list ? ".pp-list-col" : ".pd").first()).not.toHaveAttribute("aria-busy", "true");
    await resume(page, "ready");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByTestId(list ? "s09-row-6" : "s10-title")).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Offline. Reconnect" })).toHaveCount(0);
  });
}
