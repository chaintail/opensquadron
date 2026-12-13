import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { extractSignatures } from "../extract.ts";

const archive = new URL("../../../../../../proof/cut1/signatures.json", import.meta.url);
const source = JSON.parse(readFileSync(archive, "utf8"));
const records = extractSignatures(source, "signatures.json");
const chunk = "**/assets/published-*.js";

test.beforeEach(async ({ context, baseURL }) => {
  await context.route("**/*", (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
  await context.routeWebSocket(/.*/, (socket) => socket.close());
});

async function layout(page: Page) {
  await expect(page.locator("main h1")).toHaveCount(1);
  const failures = await page.locator("main").evaluate(async (main) => {
    await document.fonts.ready;
    const problems: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth || main.scrollWidth > main.clientWidth) problems.push("page overflow");
    for (const item of main.querySelectorAll("a,button")) {
      const box = item.getBoundingClientRect();
      if (!box.height && !box.width) continue;
      if (box.width < 44 || box.height < 44 || box.left < 0 || box.right > innerWidth) {
        problems.push(`${item.getAttribute("data-testid") ?? item.getAttribute("aria-label")} ${box.width}×${box.height}`);
      }
    }
    return problems;
  });
  expect(failures).toEqual([]);
}

test("a first visit offers setup and the exact recorded mainnet rehearsal without a wallet", async ({ page, isMobile }) => {
  const errors: string[] = [];
  const remote: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const { hostname } = new URL(request.url());
    if (hostname && hostname !== "127.0.0.1") remote.push(hostname);
  });
  if (isMobile) {
    await page.addInitScript((key) => {
      localStorage.setItem(key, JSON.stringify({ theme: "night", network: "devnet", explorer: "solana-explorer" }));
    }, STORAGE_KEY);
  }
  const gate = Promise.withResolvers<void>();
  let requests = 0;
  await page.route(chunk, async (route) => {
    requests++;
    await gate.promise;
    await route.continue();
  });
  await page.goto("/");
  await expect(page.getByTestId("landing-welcome")).toContainText("without signing");
  await expect(page.getByTestId("landing-hero")).toHaveCount(0);
  await expect(page.getByTestId("landing-add")).toHaveAttribute("href", "/squadrons");
  await expect(page.getByTestId("landing-connect")).toHaveAttribute("href", "/connect");
  await expect(page.getByTestId("landing-create")).toHaveAttribute("href", "/create");
  await layout(page);
  expect(requests).toBe(0);
  const proof = page.getByTestId("landing-proof");
  await expect(proof).toHaveAttribute("href", "/proof");
  try {
    if (isMobile) await proof.tap();
    else {
      await page.locator("main").focus();
      for (const id of ["add", "connect", "create", "example", "proof"]) {
        await page.keyboard.press("Tab");
        await expect(page.getByTestId(`landing-${id}`)).toBeFocused();
      }
      await page.keyboard.press("Enter");
    }
    const pending = page.getByTestId("proof-loading");
    await expect(pending).toBeVisible();
    await expect(pending).toHaveAttribute("aria-busy", "true");
    await expect(pending.locator("a,button,[title]")).toHaveCount(0);
    await expect(pending).toHaveText("Loading transaction records…");
    expect(requests).toBe(1);
  } finally {
    gate.resolve();
  }

  await expect(page).toHaveURL("/proof");
  const rehearsal = page.getByTestId("proof-rehearsal");
  await expect(rehearsal).toContainText("Mainnet rehearsal");
  await expect(rehearsal).toContainText("Jupiter Perps");
  await expect(rehearsal).toContainText(`Run ${source.journals[0].runIndex}`);
  await expect(rehearsal).toContainText("proof/cut1/signatures.json");
  await expect(page.getByTestId("proof").getByRole("note")).toHaveCount(0);
  await expect(page.getByTestId(/^proof-open-/)).toHaveCount(0);
  await expect(page.getByTestId(/^proof-row-/)).toHaveCount(records.length);
  await expect(page.getByTestId(/^proof-explorer-/)).toHaveCount(records.length);
  const venue = source.venues[0];
  await expect(page.getByTestId("proof-file-open")).toContainText(`Open · Proposal #${venue.openProposalIndex}`);
  await expect(page.getByTestId("proof-file-close")).toContainText(`Close · Proposal #${venue.closeProposalIndex}`);
  const host = isMobile ? "explorer.solana.com" : "solscan.io";
  for (const [i, record] of records.entries()) {
    const row = page.getByTestId(`proof-row-${i}`);
    await expect(row).toContainText(record.expectedError === null ? "Succeeded" : "Failed");
    const link = page.getByTestId(`proof-explorer-${i}`);
    await expect(link).toHaveAttribute("href", `https://${host}/tx/${record.signature}`);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(page.getByTestId(`proof-signature-${i}`).locator("[title]")).toHaveAttribute("title", record.signature);
  }
  await layout(page);
  const copy = page.getByTestId("proof-signature-0").getByRole("button");
  if (isMobile) await copy.tap();
  else {
    await copy.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("proof-explorer-0")).toBeFocused();
  }
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(records[0]!.signature);
  await page.goBack();
  await expect(page.getByTestId("landing-welcome")).toBeVisible();
  expect(errors).toEqual([]);
  expect(remote).toEqual([]);
});

test("a failed archive load can be retried without displaying invented transactions", async ({ page }) => {
  await page.route(chunk, (route) => route.abort("failed"));
  await page.goto("/proof");
  await expect(page.getByTestId("proof-error")).toBeVisible();
  await expect(page.getByTestId(/^proof-row-/)).toHaveCount(0);
  await page.unroute(chunk);
  await page.getByTestId("proof-retry").click();
  await expect(page.getByTestId(/^proof-row-/)).toHaveCount(records.length);
});
