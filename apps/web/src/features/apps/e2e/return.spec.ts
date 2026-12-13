import { expect, test } from "@playwright/test";
import { first, origin, prepare, second, type Controls } from "./testsupport/prepare.ts";
import { log } from "./testsupport/profile.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { go } from "../../connect/e2e/harness/open.ts";
import { base58 } from "../../connect/e2e/harness/wallet.ts";

for (const kind of ["payment", "swap"] as const) {
  test(`${kind} answers once and closes the active channel`, async ({ page, baseURL }) => {
    const flow = await prepare(page, baseURL!, kind, 1280);
    await flow.request();
    await flow.confirm("submitted");
    await flow.assertCalls(1, [{ kind: "result", id: first, status: "submitted", index: "1" }]);
    await flow.back();
    expect((await log(page)).filter(e => e.kind === "open")).toHaveLength(1);
  });
}

for (const width of [1280, 390]) for (const kind of ["payment", "swap"] as const)
  for (const status of ["submitted", "pending"] as const) {
    test(`return to the exact ${status} ${kind} without signing again · ${width}`, async ({ page, baseURL }) => {
      const flow = await prepare(page, baseURL!, kind, width);
      await flow.request();
      await flow.confirm(status);
      const result = [{ kind: "result", id: first, status, index: "1" }];
      await flow.assertCalls(1, result);
      await flow.back();
      const item = page.getByTestId("apps-outcome");
      await expect(item).toBeVisible({ timeout: 2000 });
      await expect(page.getByTestId("apps-key")).toHaveText(flow.address);
      await expect(item).toContainText(status === "submitted" ? "proposal #1 created" : "not yet confirmed");
      await expect(item).not.toContainText(origin);
      if (status === "pending") await expect(item).not.toContainText("#1");
      const action = item.getByRole("link");
      expect(await action.evaluate(link => {
        const box = link.getBoundingClientRect();
        return box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth &&
          document.documentElement.scrollWidth <= innerWidth + 1 && link.scrollWidth <= link.clientWidth + 1;
      })).toBe(true);
      await expect(action).toHaveAttribute("href", flow[status]);
      await action.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL("https://app.opensquadron.com" + flow[status]);
      if (status === "pending") {
        if (kind === "swap") await page.evaluate(() => { (window as unknown as Controls).swapFixture.splitStatus = false; });
        const check = kind === "payment" ? page.getByTestId("s14-resume") : page.getByRole("button", { name: "Check status" });
        await check.click({ timeout: 5_000 });
        await expect(page).toHaveURL("https://app.opensquadron.com" + flow.submitted);
        await go(page, flow.path);
        await expect(page.getByTestId("apps-vault")).toBeVisible();
        await expect(item).toHaveCount(0);
        await expect(page.getByTestId("apps-saved")).toHaveCount(0);
      } else {
        await flow.back();
        await item.getByRole("button", { name: "Dismiss" }).press("Enter");
        await expect(item).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "Apps", level: 1 })).toBeFocused();
      }
      await flow.assertCalls(1, result);
    });
  }

const created = { kind: "result", id: first, status: "submitted", index: "1" };
const pending = { ...created, status: "pending" };

test("a lost site reply after broadcast retains the exact result, with no site data on disk", async ({ page, baseURL }) => {
  const flow = await prepare(page, baseURL!, "payment", 390);
  await flow.request();
  await page.evaluate(() => { window.__appsProfile.failResult = true; });
  await flow.confirm("submitted");
  await flow.back();
  const action = page.getByTestId("apps-outcome").getByRole("link");
  await expect(action).toHaveAttribute("href", flow.submitted);
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]));
  for (const value of [origin, first, "apps-outcome", "submitted"]) expect(stored.includes(value)).toBe(false);
  await page.getByTestId("apps-url").fill(origin);
  await page.getByTestId("apps-check-site").click();
  const previous = page.getByTestId("apps-before-repeat").getByRole("link");
  await expect(previous).toHaveAttribute("href", flow.submitted);
  await previous.press("Enter");
  await expect(page).toHaveURL("https://app.opensquadron.com" + flow.submitted);
  await flow.assertCalls(1, []);
});

test("an explicit new connection cannot reuse or answer with an earlier proposal", async ({ page, baseURL }) => {
  const flow = await prepare(page, baseURL!, "payment", 1280);
  await flow.request();
  await flow.confirm("submitted");
  await flow.back();
  await expect(page.getByTestId("apps-outcome")).toBeVisible();
  await flow.request(second, "https://other.example.test");
  await expect(page.getByTestId("apps-outcome")).toHaveCount(0);
  await expect(page.getByTestId("s14-app")).not.toContainText(origin);
  await page.getByTestId("s14-decline").click();
  await page.getByTestId("apps-end").click();
  await expect(page.getByTestId("apps-outcome")).toHaveCount(0);
  await expect(page.getByTestId("apps-notice")).not.toContainText("other.example.test");
  await expect(page.getByTestId("apps-notice")).toHaveText("Disconnected from the site.");
  await expect(page.getByTestId("apps-url")).toHaveValue("");
  await flow.assertCalls(1, [created, { kind: "result", id: second, status: "declined" }], 1, 2);
});

test("a closed wallet creates no receipt and a rejected request returns only a decline", async ({ page, baseURL }) => {
  const flow = await prepare(page, baseURL!, "payment", 1280);
  await flow.request();
  await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "reject"; });
  await flow.review();
  await page.keyboard.down("Space");
  try { await expect(page.getByTestId("s14-sign-stopped")).toBeVisible(); }
  finally { await page.keyboard.up("Space"); }
  await page.keyboard.press("Escape");
  await page.getByTestId("s14-decline").click({ timeout: 5_000 });
  await page.getByTestId("apps-end").click();
  await expect(page.getByTestId("apps-outcome")).toHaveCount(0);
  await expect(page.getByTestId("apps-saved")).toHaveCount(0);
  await flow.assertCalls(0, [{ kind: "result", id: first, status: "declined" }], 1);
});

test("losing the grant after sending but before confirmation only offers the original signature check", async ({ page, baseURL }) => {
  const flow = await prepare(page, baseURL!, "payment", 1280);
  await flow.request();
  await flow.review();
  await page.evaluate(() => {
    const bank = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
    const original = bank.rpc.confirm;
    bank.rpc.confirm = async () => {
      bank.rpc.confirm = original;
      window.__appsProfile.expire();
      throw new Error("Worker interrupted");
    };
  });
  await page.keyboard.down("Space");
  try { await expect(page.getByTestId("apps-notice")).toContainText("companion disconnected"); }
  finally { await page.keyboard.up("Space"); }
  await expect(page.getByTestId("apps-outcome")).toHaveCount(0);
  const check = page.getByTestId("apps-saved");
  await expect(check).not.toContainText("#1");
  await expect(check).not.toContainText(origin);
  await check.getByRole("link").click({ timeout: 5_000 });
  await expect(page.getByTestId("s14-recovery")).toBeVisible();
  await page.getByTestId("s14-resume").click();
  await expect(page).toHaveURL("https://app.opensquadron.com" + flow.submitted);
  await flow.assertCalls(1, []);
});

test("another tab replacing the pending signature invalidates attribution even for the same index", async ({ page, baseURL }) => {
  const flow = await prepare(page, baseURL!, "payment", 390);
  await flow.request();
  await flow.confirm("pending");
  await flow.back();
  await expect(page.getByTestId("apps-outcome")).toBeVisible();
  const key = "opensquadron.import.pending.v1:Mainnet:" + flow.multisig;
  const replace = (value: string | null) => page.evaluate(({ key, value }) => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  }, { key, value });
  const original = JSON.parse((await page.evaluate(key => localStorage.getItem(key), key))!);
  await replace(JSON.stringify({ ...original, signature: base58(new Array(64).fill(7)) }));
  await expect(page.getByTestId("apps-outcome")).toHaveCount(0);
  const saved = page.getByTestId("apps-saved");
  await expect(saved.getByRole("link")).toHaveAttribute("href", "/s/" + flow.multisig + "/import");
  await expect(saved).not.toContainText("#1");
  await replace("broken");
  await expect(saved).toContainText("can’t be read");
  await expect(saved.getByRole("link")).toHaveAttribute("href", "/s/" + flow.multisig + "/proposals");
  await replace(null);
  await expect(saved).toHaveCount(0);
  await flow.assertCalls(1, [pending]);
});

for (const changed of ["vault", "account", "network", "expiry"] as const) {
  test(`changing ${changed} clears a submitted result`, async ({ page, baseURL }) => {
    if (changed === "expiry") await page.clock.install();
    const flow = await prepare(page, baseURL!, "payment", 1280);
    await flow.request();
    await flow.confirm("submitted");
    await flow.back();
    const item = page.getByTestId("apps-outcome");
    await expect(item).toBeVisible();
    if (changed === "vault") {
      await page.getByTestId("apps-vault-select").selectOption("0");
      await expect(item).toHaveCount(0);
      await page.getByTestId("apps-vault-select").selectOption("1");
    } else if (changed === "account") {
      await page.evaluate(() => (window as unknown as Controls).__sendWallet.disconnect());
    } else if (changed === "network") {
      for (const network of ["devnet", "mainnet-beta"]) {
        await page.evaluate(({ key, network }) => {
          localStorage.setItem(key, JSON.stringify({ network }));
          window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
        }, { key: STORAGE_KEY, network });
        await expect(page.getByTestId("apps-vault")).toContainText(network === "devnet" ? "devnet" : "mainnet");
      }
    } else {
      await page.clock.fastForward(15 * 60_000);
    }
    await expect(item).toHaveCount(0);
    await flow.assertCalls(1, [created]);
  });
}

test("a failed broadcast is never attributed, even after dismissal and reconnect", async ({ page, baseURL }) => {
  const flow = await prepare(page, baseURL!, "payment", 1280);
  await flow.request();
  await flow.review();
  await flow.failPayment();
  await page.keyboard.down("Space");
  try { await expect(page.getByTestId("s14-sign-stopped")).toContainText("Proposal creation failed"); }
  finally { await page.keyboard.up("Space"); }
  await flow.assertCalls(1, []);
  await page.keyboard.press("Escape");
  await page.getByTestId("s14-decline").click({ timeout: 5_000 });
  await page.getByTestId("apps-end").click();
  await expect(page.getByTestId("apps-outcome")).toHaveCount(0);
  await expect(page.getByTestId("apps-saved")).toHaveCount(0);
  await flow.request(second);
  await expect(page.getByTestId("s14-create")).toBeEnabled();
  await flow.assertCalls(1, [{ kind: "result", id: first, status: "declined" }], 1, 2);
});
