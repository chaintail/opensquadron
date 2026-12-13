import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { qrMatrix } from "../../connect/bridge/qr.ts";

const owner = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";
const reserve = "DYZrDF9yTNMUnRhJvv9nWxqvaYXbYMV2RJUZLgKNdzir";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const address = (page: Page) => page.getByTestId("s06-receive-address");
const amount = (page: Page) => page.getByTestId("s06-request-amount");
const button = (page: Page) => page.getByTestId("s06-request-show");
const request = (page: Page) => page.getByTestId("s06-request-start");

async function receive(page: Page) {
  await page.route((url) => url.hostname !== "127.0.0.1", route => route.abort());
  await page.clock.setFixedTime(1796385604000);
  await page.goto("/src/features/assets/e2e/harness.html?case=default");
  await page.getByTestId("s06-receive").click();
  await expect(page.getByTestId("s06-receive-qr")).toBeVisible();
}

async function code(page: Page, text: string, info: TestInfo, name: string) {
  const img = page.getByTestId("s06-request-qr");
  await expect(img).toBeVisible();
  await expect(page.getByTestId("s06-receive-qr")).toHaveCount(0);
  const path = await img.locator("path").getAttribute("d");
  const bounds = await img.getAttribute("viewBox");
  const matrix = qrMatrix(text);
  expect(bounds).toBe("0 0 " + (matrix.length + 8) + " " + (matrix.length + 8));
  const observed = matrix.map(line => line.map(() => false));
  for (const match of path!.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    const [, left, top, span, back] = match;
    if (span !== back || Number(left) < 4 || Number(top) < 4) throw new Error("Broken QR span");
    for (let i = 0; i < Number(span); i++) observed[Number(top) - 4]![Number(left) - 4 + i] = true;
  }
  expect(observed).toEqual(matrix);
  const folder = process.env.ASSETS_REQUEST_VECTORS;
  if (folder) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, info.project.name + "-" + name + ".txt"), [bounds, path, text].join("\n"));
  }
  for (const el of [page.getByTestId("s06-receive-sheet"), img]) {
    expect(await el.evaluate(node => {
      const r = node.getBoundingClientRect();
      return r.left >= -1 && r.right <= innerWidth + 1 && node.scrollWidth - node.clientWidth <= 1;
    })).toBe(true);
  }
}

test("one lamport can be shared, copied or edited without losing the raw address", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "share", { value: async (input: ShareData) => {
      Object.assign(window, { shared: input });
    } });
  });
  await receive(page);
  const original = page.url();
  await request(page).press("Enter");
  await expect(amount(page)).toBeFocused();
  await expect(button(page)).toBeDisabled();
  await amount(page).fill("0.000000001");
  await amount(page).press("Enter");
  await expect(page.getByTestId("s06-request-total")).toBeFocused();
  const uri = "solana:" + owner + "?amount=0.000000001";
  await code(page, uri, info, "one");
  await page.getByTestId("s06-request-copy").click();
  await expect(page.getByTestId("s06-request-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(uri);
  await page.getByTestId("s06-request-share").click();
  expect(await page.evaluate(() => (window as unknown as { shared: ShareData }).shared)).toEqual({ text: uri });
  await page.getByTestId("s06-request-edit").click();
  await expect(amount(page)).toHaveValue("0.000000001");
  await expect(page.getByTestId("s06-request-qr")).toHaveCount(0);
  await page.getByTestId("s06-request-back").click();
  await expect(request(page)).toBeFocused();
  await page.getByTestId("s06-receive-copy").click();
  await expect(page.getByTestId("s06-receive-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(owner);
  expect(page.url()).toBe(original);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(uri);
});

test("watch-only Mainnet requests retain exact token precision, owner, mint and copy fallback", async ({ page }, info) => {
  await page.addInitScript(key => {
    localStorage.setItem("opensquadron.watch.v1", key);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("blocked")) } });
  }, owner);
  await receive(page);
  await request(page).click();
  await amount(page).fill("1");
  await page.getByRole("radio", { name: "USDC", exact: true }).click();
  await expect(amount(page)).toHaveValue("");
  await amount(page).fill("100.0000001");
  await expect(button(page)).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "6 decimal" })).toBeVisible();
  await amount(page).fill("18446744073709.551615");
  await button(page).click();
  await expect(page.getByTestId("s06-request-total")).toContainText("18446744073709.551615 USDC");
  const uri = "solana:" + owner + "?amount=18446744073709.551615&spl-token=" + USDC;
  await code(page, uri, info, "usdc-max");
  await page.getByText("Check USDC mint", { exact: true }).click();
  await expect(page.getByText(USDC, { exact: true })).toBeVisible();
  await page.getByTestId("s06-request-copy").click();
  await expect(page.getByTestId("s06-request-manual")).toHaveValue(uri);
  await expect(page.getByTestId("s06-request-manual")).toBeFocused();
  await page.getByTestId("s06-receive-vault-1").click();
  await expect(request(page)).toBeVisible();
  await expect(page.getByTestId("s06-request-manual")).toHaveCount(0);
  expect((await address(page).innerText()).replace(/\s+/g, "")).toEqual(reserve);
  await request(page).click();
  await expect(amount(page)).toHaveValue("");
  await page.getByRole("radio", { name: "USDT", exact: true }).click();
  await amount(page).fill("25.050000");
  await button(page).click();
  await code(page, "solana:" + reserve + "?amount=25.05&spl-token=" + USDT, info, "usdt");
});

test("malformed values, spreadsheet paste and reopening never leave a payment QR behind", async ({ page }) => {
  await receive(page);
  await request(page).click();
  for (const value of ["0", "-5", "1e3", "5,00", "1.", "18446744073.709551616", "0.0000000001"]) {
    await amount(page).fill(value);
    await expect(button(page)).toBeDisabled();
    await expect(page.getByTestId("s06-request-qr")).toHaveCount(0);
  }
  await amount(page).fill("20");
  await amount(page).evaluate(node => {
    const data = new DataTransfer();
    data.setData("text/plain", "1\n2");
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(amount(page)).toHaveValue("");
  await expect(button(page)).toBeDisabled();
  await amount(page).fill("33");
  await button(page).click();
  await expect(page.getByTestId("s06-request-qr")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s06-receive-sheet")).not.toBeVisible();
  await page.getByTestId("s06-receive").click();
  await expect(request(page)).toBeVisible();
  await expect(page.getByTestId("s06-request-qr")).toHaveCount(0);
  await request(page).click();
  await expect(amount(page)).toHaveValue("");
});

test("the network-free transfer format is unavailable on Devnet", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({ version: 1, network: "devnet" })));
  await receive(page);
  await expect(request(page)).toHaveCount(0);
  await expect(page.getByTestId("s06-receive-sheet")).toContainText("Solana Devnet");
});
