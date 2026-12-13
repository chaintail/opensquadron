import { expect, test } from "@playwright/test";
import { FIXTURE_MULTISIG } from "../../../data/fixture/index.ts";
import { open } from "../../connect/e2e/harness/open.ts";
import { NEXT_KEY } from "../../connect/e2e/harness/wallet.ts";
import { BOOK_KEY } from "../book.ts";

const path = "/s/" + FIXTURE_MULTISIG + "/proposals/6";
const url = "https://app.opensquadron.com" + path;
const watch = "opensquadron.watch.v1";
const devnet = { "opensquadron.settings.v1": JSON.stringify({
  version: 1, network: "devnet", serverUrl: "", rpcPrimary: null, rpcSecondary: null, explorer: "solscan",
}) };

for (const listed of [true, false]) {
  test("paste a proposal link for a " + (listed ? "listed" : "new") + " squadron and jump to review", async ({ page }) => {
    const roster = JSON.stringify({ version: 1, added: listed ? [FIXTURE_MULTISIG] : [], seeded: true, archived: [], names: {}, current: null });
    await open(page, "/squadrons", { storage: { [BOOK_KEY]: roster } });
    await page.getByTestId("s03-add").click();
    await page.getByTestId("s03-add-link").click();
    await page.getByTestId("s03-input").fill(url);
    if (listed) await expect(page.getByTestId("s03-preview-listed")).toHaveText("Already added");
    else await expect(page.getByTestId("s03-preview-add")).toBeVisible();
    await page.getByTestId("s03-open-proposal").click();
    await expect(page).toHaveURL(new RegExp(path + "$"));
    await expect(page.getByTestId("s10-title")).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  });
}

test("a camera proposal is previewed before opening and preserves the watched key", async ({ page }) => {
  await open(page, "/connect", { camera: true, storage: { [watch]: NEXT_KEY } });
  await page.getByTestId("s01-watch-another").click();
  await page.getByTestId("s01-watch-scan").click();
  await expect(page.getByTestId("scan-view")).toBeVisible();
  await page.evaluate(text => { (window as unknown as { __qr: string }).__qr = text; }, url);
  await expect(page.getByTestId("s01-watch-open")).toHaveText("Open proposal #6");
  await expect(page).toHaveURL(/\/connect$/);
  await page.getByTestId("s01-watch-open").click();
  await expect(page).toHaveURL(new RegExp(path + "$"));
  await expect(page.getByTestId("s10-title")).toBeVisible();
  expect(await page.evaluate(k => localStorage.getItem(k), watch)).toBe(NEXT_KEY);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

test("invalid routes and signing links do not become saved proposals", async ({ page }) => {
  await open(page, "/squadrons");
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-link").click();
  const field = page.getByTestId("s03-input");
  for (const value of [url + "/sign/approve", url + "#x", url.replace(".com", ".com.example")]) {
    await field.fill(value);
    await expect(page.getByTestId("s03-invalid")).toBeVisible();
    await expect(page.getByTestId("s03-open-proposal")).toHaveCount(0);
  }
  await expect(page).toHaveURL(/\/squadrons$/);
});

for (const origin of ["connect", "squadrons"]) {
  test("a Mainnet proposal cannot be opened on Devnet via " + origin, async ({ page }) => {
    await open(page, "/" + origin, { storage: devnet });
    if (origin === "connect") {
      await page.getByTestId("s01-watch").click();
      await page.getByTestId("s01-watch-input").fill(url);
      await expect(page.getByTestId("s01-watch-open")).toBeDisabled();
      await page.getByTestId("s01-watch-input").press("Enter");
    } else {
      await page.getByTestId("s03-add").click();
      await page.getByTestId("s03-add-link").click();
      await page.getByTestId("s03-input").fill(url);
      await expect(page.getByTestId("s03-open-proposal")).toHaveCount(0);
    }
    await expect(page.getByText(/Switch to Mainnet in Settings/)).toBeVisible();
    await expect(page).toHaveURL(new RegExp("/" + origin + "$"));
    expect(await page.evaluate(k => localStorage.getItem(k), watch)).toBeNull();
  });
}
