import { expect, test } from "@playwright/test";
import { MULTISIG, READ_AT, RECIPIENT, TREASURER } from "./constants.ts";

const assets = `/s/${MULTISIG}/assets`;
const harness = "/src/features/send/check/harness.html?";

test.beforeEach(async ({ page }) => {
  await page.route(url => !["localhost", "127.0.0.1"].includes(url.hostname), route => route.abort());
  await page.clock.setFixedTime(READ_AT + 4_000);
});

test("Back to Assets keeps only the explicit verified vault and supports another round trip", async ({ page, isMobile }) => {
  await page.goto(harness + `case=draft&vault=1&mint=${TREASURER}&recipient=${RECIPIENT}`);
  const fallback = page.getByTestId("s07-missing").getByRole("link");
  const pinned = assets + "?vault=1";
  await expect(fallback).toHaveAttribute("href", pinned);
  const back = page.getByRole("button", { name: "Back to Assets" });
  if (isMobile) await back.tap();
  else await fallback.click();
  await expect(page).toHaveURL(pinned);
  const selected = page.getByTestId("s06-vault-select-1");
  await expect(selected).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("s06-send").click();
  await expect(page.getByTestId("s07-vault")).toContainText("Vault 1");
  await expect(page.getByTestId("s07-recipient")).toHaveValue("");
  if (isMobile) await back.tap();
  else await page.goBack();
  await expect(page).toHaveURL(pinned);
  await expect(selected).toHaveAttribute("aria-checked", "true");
});

test("Back to Assets never pins an absent, ambiguous or unverified source", async ({ page, isMobile }) => {
  for (const [query, state] of [
    ["case=reserve&vault=1", "s07-missing"], // The unmodified snapshot address is not this vault PDA.
    ["case=draft&vault=0&vault=1", "s07-invalid-selection"],
    ["case=draft&vault=7", "s07-error"],
    ["case=draft", "s07-missing"],
  ] as const) {
    await page.goto(harness + query + "&mint=" + TREASURER);
    const notice = page.getByTestId(state);
    await expect(notice).toBeVisible();
    const fallback = notice.getByRole("link");
    if (state === "s07-error") {
      await expect(notice).toContainText("Couldn’t load Vault 7");
      await expect(fallback).toHaveCount(0);
      if (!isMobile) continue;
    } else await expect(fallback).toHaveAttribute("href", assets);
    if (isMobile) await page.getByRole("button", { name: "Back to Assets" }).tap();
    else await fallback.click();
    await expect(page).toHaveURL(assets);
  }
});
