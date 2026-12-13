import { test, expect, type Page } from "@playwright/test";
import { injectWallet } from "./wallet.ts";

type View = Window & {
  __s20Probe: { prompts: number; cycle(): void };
  __s20Signed: string[];
  __s20Release?: () => void;
  __s20Resume?: string;
  __s20Pending?: string;
};

const harness = "/src/features/hedge/e2e/harness.html?case=";
const member = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const cycle = (page: Page) => page.evaluate(() => (window as unknown as View).__s20Probe.cycle());
const counts = (page: Page) => page.evaluate(() => {
  const probe = window as unknown as View;
  return [probe.__s20Probe.prompts, probe.__s20Signed.length, Number(!!probe.__s20Pending)];
});
async function visit(page: Page, flow = "pending", delay = false) {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await injectWallet(page, member, delay);
  await page.goto(harness + flow);
  const setup = flow === "phoenix-setup";
  const start = page.getByTestId(setup ? "s20-venue-phoenix-setup" : "s20-create");
  await expect(start).toBeEnabled({ timeout: 15_000 });
  await start.press("Enter");
  const hold = page.getByTestId(setup ? "s20-setup-start" : "s20-hold");
  await expect(hold).toBeEnabled();
  return { start, hold };
}

async function approve(page: Page) {
  const hold = page.getByTestId("s20-hold");
  await expect(hold).toBeEnabled();
  await hold.hover();
  await page.mouse.down();
  await expect.poll(async () => (await counts(page))[0]).toBe(1);
  await page.mouse.up();
}

for (const flow of ["pending", "phoenix-setup"]) {
  test("a same-key return retires the current " + flow + " review", async ({ page }) => {
    const { start, hold } = await visit(page, flow);
    await cycle(page);
    await expect(hold).not.toBeVisible();
    expect(await counts(page)).toEqual([0, 0, 0]);
    await expect(start).toBeFocused();
    await start.press("Enter");
    await expect(hold).toBeEnabled();
    if (flow === "pending") {
      await page.evaluate(() => { (window as unknown as View).__s20Resume = "sent"; });
      await approve(page);
      await expect(page.getByTestId("perps-result")).toContainText("Proposal #3 created");
      expect(await counts(page)).toEqual([1, 1, 1]);
    }
  });
}

test("a late hedge signature is discarded after a same-tick account cycle", async ({ page }) => {
  const { hold } = await visit(page, "pending", true);
  await approve(page);
  await cycle(page);
  await page.evaluate(() => (window as unknown as View).__s20Release!());
  await expect.poll(() => counts(page)).toEqual([1, 1, 0]);
  await expect(hold).not.toBeVisible();
  await expect(page.getByTestId("perps-result")).toHaveCount(0);
});

test("an already submitted hedge keeps its receipt through an interruption", async ({ page }) => {
  await visit(page);
  await approve(page);
  await expect.poll(() => counts(page)).toEqual([1, 1, 1]);
  await cycle(page);
  await page.evaluate(() => { (window as unknown as View).__s20Resume = "sent"; });
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #3 created", { timeout: 15_000 });
  expect(await counts(page)).toEqual([1, 1, 1]);
});
