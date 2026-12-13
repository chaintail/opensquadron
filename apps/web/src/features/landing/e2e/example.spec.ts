import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { FIXTURE_MULTISIG } from "../../../data/fixture/index.ts";
import { go, open } from "../../connect/e2e/harness/open.ts";
import { WALLET_BYTES, WALLET_KEY } from "../../connect/e2e/harness/wallet.ts";
import { BOOK_KEY, addSquadron, emptyBook, serializeBook } from "../../squadrons/book.ts";

const scenario = { list: "empty" } as const;
const launch = (page: Page) => page.getByTestId("landing-example");
const sheet = (page: Page) => page.getByRole("dialog", { name: "Local payment example" });

/** Observe the actual installed test wallet even when a feature would reject.
 * Check writes as well as end state so a write followed by removal still fails. */
async function observe(page: Page) {
  const state = await page.evaluateHandle(() => {
    const changes: string[] = [];
    const watched: string[] = [];
    type Wallet = { features: Record<string, Record<string, unknown>> };
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: {
      register: (wallet: Wallet) => {
        for (const [key, feature] of Object.entries(wallet.features)) {
          const method = key.split(":")[1]!;
          if (typeof feature[method] !== "function") continue;
          watched.push(method);
          feature[method] = async () => {
            changes.push(method);
            throw new Error("Unexpected wallet request");
          };
        }
      },
    } }));
    for (const op of ["setItem", "removeItem", "clear"] as const) {
      const fn = Storage.prototype[op];
      Object.defineProperty(Storage.prototype, op, { configurable: true, value(this: Storage, ...args: string[]) {
        changes.push(op);
        return Reflect.apply(fn, this, args);
      } });
    }
    const snapshot = () => JSON.stringify([localStorage, sessionStorage, document.cookie]);
    const initial = snapshot();
    return { watched, check: () => ({ changes, unchanged: initial === snapshot() }) };
  });
  expect(await state.evaluate(probe => probe.watched)).toEqual(expect.arrayContaining(["connect", "disconnect", "signMessage", "signTransaction"]));
  const requests: string[] = [];
  let local = true;
  const origin = new URL(page.url()).origin;
  page.on("request", request => {
    const url = new URL(request.url());
    // Only real routes may load additional application modules.
    if (local || url.origin !== origin || request.method() !== "GET" || ["fetch", "xhr"].includes(request.resourceType())) {
      requests.push(request.resourceType());
    }
  });
  return async () => {
    expect(requests).toEqual([]);
    expect(await state.evaluate(probe => probe.check())).toEqual({ changes: [], unchanged: true });
    local = false;
  };
}

async function geometry(scope: Locator) {
  await expectReadable(scope);
  expect(await scope.evaluate(el => {
    const panel = el.querySelector(".os-sheet__panel")!;
    const blocks = [...el.querySelectorAll(".lp-payment > *, .lp-example-actions > button")];
    const boxes = blocks.map(node => node.getBoundingClientRect());
    const collision = boxes.some((box, i) => boxes.some((other, j) => i < j &&
      !blocks[i]!.contains(blocks[j]!) && box.left < other.right && other.left < box.right &&
      box.top < other.bottom && other.top < box.bottom));
    return { overflow: panel.scrollWidth > panel.clientWidth + 1, collision };
  })).toEqual({ overflow: false, collision: false });
}

test("learn the payment by keyboard, then replay it or dismiss it without a wallet", async ({ page, isMobile }) => {
  await open(page, "/", { scenario });
  const entry = launch(page);
  await expect(entry).toBeVisible();
  await expect(page.getByTestId("example-maths")).toHaveCount(0);
  await expect(entry).toHaveAccessibleDescription("No wallet or setup needed.");
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 800 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectReadable(page.locator(".lp-example-entry"));
    }
  }
  await entry.focus();
  await page.keyboard.press("Enter");
  const dialog = sheet(page);
  await expect(dialog).toHaveAttribute("data-settled", "true");
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(dialog.getByRole("link")).toHaveCount(0);
  await expect(dialog).toContainText("Nothing is signed or sent.");
  await page.keyboard.press("Tab");
  const advance = dialog.getByTestId("example-next");
  const maths = dialog.getByTestId("example-maths");
  const status = dialog.getByRole("status");
  for (const stage of [0, 1, 2]) {
    await expect(advance).toBeFocused();
    await expect(advance).toHaveText(["Show Leo’s vote", "Show execution", "Start over"][stage]!);
    await expect(maths).toContainText(stage === 2 ? "Vault now10 SOL" : "Vault now12 SOL");
    await expect(maths).toContainText("Room rental−2 SOL");
    await expect(status).toContainText(["1 of 2 approvals", "2 of 2 approvals", "Executed in this example"][stage]!);
    await expect(status).toContainText(["1 more vote", "No more votes needed", "Uma executed"][stage]!);
    await expect(dialog.locator('[data-approved="true"]')).toHaveCount(stage === 0 ? 1 : 2);
    if (stage === 2) await expect(dialog).toContainText("Two independent Solana providers");
    for (const width of isMobile ? [390, 320] : [1280]) {
      await page.setViewportSize({ width, height: width === 320 ? 640 : 800 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await geometry(dialog);
      }
    }
    await page.keyboard.press("Enter");
  }
  await expect(status).toContainText("1 of 2 approvals");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(entry).toBeFocused();
  await expect(page.getByTestId("example-maths")).toHaveCount(0);
});

test("Back closes the example at the same URL and another Back goes to the previous screen", async ({ page }) => {
  await open(page, "/settings", { scenario });
  await go(page, "/");
  const before = await page.evaluate(() => [location.href, history.state]);
  await launch(page).click();
  await sheet(page).getByTestId("example-next").click();
  await expect(sheet(page)).toContainText("2 of 2 approvals");
  expect(await page.evaluate(() => [location.href, history.state])).toEqual(before);
  await page.goBack();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL("/");
  await expect(launch(page)).toBeFocused();
  await launch(page).click();
  await expect(sheet(page)).toContainText("1 of 2 approvals");
  await sheet(page).getByRole("button", { name: "Close" }).click();
  await expect(launch(page)).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL("/settings");
  await expect(page.getByTestId("example-maths")).toHaveCount(0);
});

test("the lesson is local and leaves ordinary address, wallet and setup flows untouched", async ({ page, isMobile }) => {
  await open(page, "/", { scenario, wallets: ["Studio"], walletPublicKey: WALLET_BYTES });
  await expect(launch(page)).toBeVisible();
  await expect(page.getByTestId("landing")).not.toContainText("Looking for squadrons");
  const clean = await observe(page);
  const press = (el: Locator) => isMobile ? el.tap() : el.click();
  await press(launch(page));
  await press(sheet(page).getByTestId("example-next"));
  await press(sheet(page).getByTestId("example-next"));
  await expect(sheet(page)).toContainText("Executed in this example");
  await press(sheet(page).getByTestId("example-exit"));
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL("/");
  await clean();
  await page.getByTestId("landing-connect").click();
  await expect(page.getByTestId("s01-wallet-studio")).toBeVisible();
  await page.getByTestId("s01-watch").click();
  await expect(page.getByTestId("s01-watch-input")).toHaveValue("");
  await page.getByTestId("s01-watch-input").fill(WALLET_KEY);
  await expect(page.getByTestId("s01-watch-open")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await go(page, "/settings");
  await page.getByTestId("s02-help").click();
  await expect(page.getByTestId("s02-help-sheet")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await go(page, "/");
  await page.getByTestId("landing-add").click();
  await page.getByTestId("s03-add").click();
  await page.getByTestId("s03-add-paste").click();
  const input = page.getByLabel("Address", { exact: true });
  await expect(input).toHaveValue("");
  await input.fill(FIXTURE_MULTISIG);
  await expect(page.getByTestId("s03-preview")).toContainText("Read from 2 endpoints");
  await expect(page.getByTestId("example-maths")).toHaveCount(0);
  await clean();
  // The visitor now deliberately saves the independently read address.
  await page.getByTestId("s03-preview-add").click();
  await expect(page.getByTestId(`s03-row-${FIXTURE_MULTISIG}`)).toBeVisible();
  await go(page, "/");
  await expect(launch(page)).toHaveCount(0);
  await expect(page.getByTestId("landing-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("landing")).not.toContainText("Room rental");
});

test("a saved squadron keeps priority over learning", async ({ page }) => {
  await open(page, "/", { scenario, storage: { [BOOK_KEY]: serializeBook(addSquadron(emptyBook(), FIXTURE_MULTISIG)) } });
  await expect(page.getByTestId("landing-overview")).toBeVisible();
  await expect(launch(page)).toHaveCount(0);
});

test("returning to a watched key never suggests an example, even without a roster", async ({ page }) => {
  await open(page, "/", { scenario, storage: { "opensquadron.watch.v1": WALLET_KEY } });
  await expect(page.getByTestId("identity-button")).toContainText("Watch only");
  await expect(page.getByTestId("landing-add")).toBeVisible();
  await expect(launch(page)).toHaveCount(0);
});
