import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { detailPath, injectWatch, KEYS, PINNED_NOW, urlFor } from "./support.ts";
import type { Scenario } from "./support.ts";

const link = "https://app.opensquadron.com" + detailPath("6");

async function start(page: Page, scenario: Scenario = "default") {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.clock.setFixedTime(PINNED_NOW);
  await page.addInitScript(injectWatch, KEYS.director);
  await page.goto(urlFor(scenario, detailPath("6") + "?tab=active#private"));
  await expect(page.getByTestId("s10-title")).toBeVisible();
}

test("watcher can hand off the exact proposal without sharing their identity or invoking a wallet", async ({ page }, info) => {
  const copies: string[] = [];
  const shares: ShareData[] = [];
  await page.exposeFunction("recordCopy", (v: string) => { copies.push(v); });
  await page.exposeFunction("recordShare", (v: ShareData) => { shares.push(v); });
  await page.addInitScript(() => {
    const sink = window as unknown as { recordCopy: (v: string) => Promise<void>; recordShare: (v: ShareData) => Promise<void> };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: sink.recordCopy } });
    Object.defineProperty(navigator, "share", { value: sink.recordShare });
  });
  await start(page);
  const opener = page.getByRole("button", { name: "Share proposal", exact: true });
  await opener.focus();
  await opener.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Share proposal" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("s10-share-url")).toHaveText(link);
  await expect(sheet).toContainText("Anyone with this link");
  await expect(sheet.getByTestId("s10-share-qr")).toBeVisible();
  await expect(sheet.getByText(/Approve|Execute/)).toHaveCount(0);
  expect(copies).toHaveLength(0);
  expect(shares).toHaveLength(0);
  const qr = await sheet.getByTestId("s10-share-qr").evaluate(svg => ({
    viewBox: svg.getAttribute("viewBox"), path: svg.querySelector("path")?.getAttribute("d"),
    ink: getComputedStyle(svg).color, paper: getComputedStyle(svg).backgroundColor,
    size: svg.clientWidth, height: svg.clientHeight,
  }));
  expect(qr.ink).toEqual("rgb(16, 20, 18)");
  expect(qr.paper).toEqual("rgb(255, 255, 255)");
  expect(qr.size).toEqual(qr.height);
  expect(qr.size).toBeGreaterThanOrEqual(180);
  if (process.env.SHARE_MATRIX) writeFileSync(process.env.SHARE_MATRIX + "-" + info.project.name + ".txt", [qr.viewBox, qr.path, link].join("\n"));
  await sheet.getByRole("button", { name: "Copy link" }).click();
  await expect(sheet.getByRole("status")).toHaveText("Link copied.");
  expect(copies).toEqual([link]);
  await sheet.getByRole("button", { name: "Share", exact: true }).click();
  await expect.poll(() => shares).toEqual([{ title: "Proposal #6", url: link }]);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(opener).toBeFocused();
  expect(new URL(page.url()).pathname).toBe(detailPath("6"));
  await opener.click();
  await expect(sheet.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect(sheet.getByRole("status")).toBeEmpty();
});

test("compact phones retain a selectable fallback when copying is blocked", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "share", { value: undefined });
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await start(page);
  await page.getByTestId("s10-share").click();
  const sheet = page.getByRole("dialog", { name: "Share proposal" });
  await expect(sheet.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Copy link" }).click();
  await expect(sheet.getByRole("status")).toContainText("Copy the selected link");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(link);
  expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await sheet.locator(".pd-share").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();
});

test("disagreeing proposal reads do not produce a share target", async ({ page }) => {
  await start(page, "mismatch");
  await expect(page.getByTestId("s10-share")).toHaveCount(0);
});
