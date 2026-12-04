/**
 * The address book on this device: the numbers are the targets of the design intent in the task
 * summary; the rest walks add, edit, remove, export and import, and shows Send reads what is saved.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PAGE = "/src/features/addressbook/check/harness.html";
const KEY = "opensquadron.addressbook.v1";
const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const C = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

async function open(page: Page, saved?: unknown) {
  if (saved !== undefined) await page.addInitScript(([k, v]) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem(k as string, v as string); sessionStorage.setItem("seeded", "1"); } }, [KEY, typeof saved === "string" ? saved : JSON.stringify(saved)]);
  await page.goto(PAGE);
  await page.getByTestId("ab").waitFor();
}
const saved = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), KEY);

test.describe("numeric targets", () => {
  test("rows are 44 px or more, a full address is on screen, and nothing scrolls sideways", async ({ page }, info) => {
    await open(page, [{ label: "Payroll", address: A }, { label: "Landlord", address: B }]);
    const rows = page.getByTestId("ab-row");
    await expect(rows).toHaveCount(2);
    for (const row of await rows.all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(rows.first()).toContainText(B);
    if (info.project.name === "phone") expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await page.getByTestId("ab-submit").boundingBox())!.height).toBe(52);
  });

  test("the address is two lines or fewer at 390 and one at 1280", async ({ page }, info) => {
    await open(page, [{ label: "Payroll", address: A }]);
    const lines = await page.locator(".ab-key").evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines).toBe(info.project.name === "phone" ? 2 : 1);
  });
});

test.describe("states", () => {
  test("empty says what appears here and how to fill it", async ({ page }) => {
    await open(page);
    await expect(page.getByTestId("ab")).toHaveAttribute("data-state", "empty");
    await expect(page.getByTestId("ab-empty")).toContainText("Add a label for a key you pay often.");
    await expect(page.getByTestId("ab-export")).toBeDisabled();
  });

  test("a list that cannot be read is reported, kept as it is, and read again on request", async ({ page }) => {
    await open(page, "{not json");
    await expect(page.getByTestId("ab-error")).toContainText("The address book could not be read.");
    await expect(page.getByTestId("ab-add")).toHaveCount(0);
    expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBe("{not json");
    await page.evaluate((k) => localStorage.setItem(k, "[]"), KEY);
    await page.getByTestId("ab-retry").click();
    await expect(page.getByTestId("ab-empty")).toBeVisible();
  });

  test("a browser that keeps no site data says so", async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } }));
    await page.goto(PAGE);
    await expect(page.getByTestId("ab-error")).toContainText("This browser does not keep site data.");
  });
});

test.describe("using it", () => {
  test("add keeps the whole address, sorts by label, and Send's reader finds it", async ({ page }) => {
    await open(page);
    await page.getByTestId("ab-label").fill("Payroll");
    await page.getByTestId("ab-address").fill(A);
    await page.getByTestId("ab-submit").click();
    await page.getByTestId("ab-label").fill("Acme");
    await page.getByTestId("ab-address").fill(B);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByTestId("ab-row")).toHaveCount(2);
    await expect(page.getByTestId("ab-row").first()).toContainText("Acme");
    expect(await saved(page)).toEqual([{ label: "Acme", address: B }, { label: "Payroll", address: A }]);
    await expect(page.getByTestId("ab-label")).toHaveValue("");
  });

  test("each problem sits under its field in words", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("Enter a label.")).toBeVisible();
    await page.getByTestId("ab-label").fill("New");
    await page.getByTestId("ab-address").fill("7xKXtg2CW87");
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("That is not a Solana address.")).toBeVisible();
    await page.getByTestId("ab-address").fill(A);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("Already saved as Payroll.")).toBeVisible();
    await page.getByTestId("ab-label").fill("payroll");
    await page.getByTestId("ab-address").fill(B);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("That label names another address.")).toBeVisible();
  });

  test("rename, then remove with undo", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    await page.getByRole("button", { name: "Edit Payroll" }).click();
    await expect(page.getByTestId("ab-edit-address")).toHaveText(A);
    await page.getByTestId("ab-edit-label").fill("Payroll team");
    await page.getByTestId("ab-save").click();
    await expect(page.getByTestId("ab-row")).toContainText("Payroll team");
    await page.getByRole("button", { name: "Edit Payroll team" }).click();
    await page.getByTestId("ab-remove").click();
    await expect(page.getByTestId("ab-empty")).toBeVisible();
    await expect(page.getByTestId("ab-undo")).toContainText("Removed Payroll team.");
    await page.getByTestId("ab-undo-button").click();
    await expect(page.getByTestId("ab-row")).toContainText("Payroll team");
    expect(await saved(page)).toEqual([{ label: "Payroll team", address: A }]);
  });

  test("export downloads the list; import merges a file and counts what it skipped", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("ab-export").click()]);
    expect(download.suggestedFilename()).toBe("address-book.json");
    const dir = mkdtempSync(join(tmpdir(), "ab-"));
    const path = join(dir, "book.json");
    await download.saveAs(path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([{ label: "Payroll", address: A }]);

    const file = join(dir, "in.json");
    writeFileSync(file, JSON.stringify([{ label: "Payroll", address: A }, { label: "Landlord", address: B }, { label: "Bad", address: "x" }]));
    await page.getByTestId("ab-file").setInputFiles(file);
    await expect(page.getByTestId("ab-note")).toHaveText("1 added, 2 skipped.");
    await expect(page.getByTestId("ab-row")).toHaveCount(2);

    writeFileSync(file, "hello");
    await page.getByTestId("ab-file").setInputFiles(file);
    await expect(page.getByTestId("ab-note")).toContainText("That file is not an address book.");
    await expect(page.getByTestId("ab-row")).toHaveCount(2);
  });

  test("a second tab sees the change", async ({ page, context }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    const other = await context.newPage();
    await other.goto(PAGE);
    await other.getByTestId("ab").waitFor();
    await other.getByTestId("ab-label").fill("Landlord");
    await other.getByTestId("ab-address").fill(C);
    await other.getByTestId("ab-submit").click();
    await expect(page.getByTestId("ab-row")).toHaveCount(2);
  });
});
