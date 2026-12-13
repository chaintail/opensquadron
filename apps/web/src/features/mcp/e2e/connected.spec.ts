import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { approveMemberSignIn, openMemberPage } from "../../connect/e2e/harness/member.ts";

async function launch(page: Page, baseURL: string, variant: "active" | "wrong" | "foreign" | "custom" | "waiting" = "active") {
  let removed = false;
  const stats = { public: 0, reads: 0, revoked: 0 };
  const clientId = "g".repeat(43);
  const gate = Promise.withResolvers<void>();
  const app = await openMemberPage(page, baseURL, "/ai-apps", async ({ url, wallet, route, method, member }) => {
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      expect(member).toBe(false);
      expect(!!(await route.request().allHeaders()).cookie).toBe(false);
      stats.public++;
      return route.fulfill({ json: {
        resource: url.origin + "/mcp", authorization_servers: [variant === "wrong" ? "https://unrelated.invalid" : url.origin],
        scopes_supported: ["read", "write"], bearer_methods_supported: ["header"],
      } });
    }
    if (url.pathname === "/v1/mcp/clients") {
      expect(member).toBe(true);
      expect(method).toBe("GET");
      stats.reads++;
      if (variant === "waiting") await gate.promise;
      return route.fulfill({ json: removed ? [] : [{
        clientId, name: "Treasury assistant", mode: "oauth", key: variant === "foreign" ? "11111111111111111111111111111111" : wallet,
        scopes: ["read", "write"], pairedAt: Date.now() - 60_000, lastCallAt: null,
      }] });
    }
    if (url.pathname === "/v1/mcp/clients/" + clientId) {
      expect(member).toBe(true);
      expect(method).toBe("DELETE");
      stats.revoked++;
      removed = true;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  }, variant === "custom" ? { server: "https://custom.invalid" } : {});
  return { app, stats, gate, clientId };
}

test("signed-in management, a deliberate removal and clear sign-out", async ({ page, baseURL }) => {
  const { stats, app, clientId } = await launch(page, baseURL!);
  await expect(page.getByTestId("s27-address")).toHaveText(new URL(baseURL!).origin + "/mcp");
  expect(stats.reads).toBe(0);
  await page.getByTestId("s27-sign-in").click();
  await expect(page.getByTestId("member-sign-in")).toContainText(app.wallet);
  expect(app.stats.signed).toBe(0);
  await approveMemberSignIn(page);
  const row = page.getByTestId("s27-client-" + clientId);
  await expect(row).toContainText("Treasury assistant");
  await expect(row).toContainText("Propose");
  expect(app.stats.proofs).toBe(1);
  await app.assertPrivate();
  const remove = page.getByTestId("s27-client-remove-" + clientId);
  await remove.click();
  expect(stats.revoked).toBe(0);
  await remove.focus();
  await page.keyboard.down("Space");
  try { await expect(page.getByTestId("s27-clients-empty")).toBeVisible(); }
  finally { await page.keyboard.up("Space"); }
  expect(stats.revoked).toBe(1);
  await page.getByTestId("s27-sign-out").click();
  await expect(page.getByTestId("s27-session")).toBeVisible();
  await expect(row).toHaveCount(0);
  await app.assertPrivate();
});

test("a changed account cannot receive a delayed list", async ({ page, baseURL }) => {
  const { stats, gate } = await launch(page, baseURL!, "waiting");
  await page.getByTestId("s27-sign-in").click();
  await approveMemberSignIn(page);
  await expect.poll(() => stats.reads).toBeGreaterThan(0);
  await page.evaluate(() => window.__changeKey.Phantom!());
  gate.resolve();
  await expect(page.getByTestId("s27-session")).toBeVisible();
  await expect(page.getByText("Treasury assistant")).toHaveCount(0);
});

test("an unexpected account response is never shown", async ({ page, baseURL }) => {
  await launch(page, baseURL!, "foreign");
  await page.getByTestId("s27-sign-in").click();
  await approveMemberSignIn(page);
  await expect(page.getByTestId("s27-clients-error")).toBeVisible();
  await expect(page.getByText("Treasury assistant")).toHaveCount(0);
});

test("wrong issuer keeps removal available without recommending the address", async ({ page, baseURL }) => {
  await launch(page, baseURL!, "wrong");
  await expect(page.getByTestId("s27-unverified")).toBeVisible();
  await expect(page.getByTestId("s27-copy")).toHaveCount(0);
  await page.getByTestId("s27-sign-in").click();
  await approveMemberSignIn(page);
  await expect(page.getByText("Treasury assistant")).toBeVisible();
});

test("custom server gets no session or background discovery", async ({ page, baseURL }) => {
  const { app, stats } = await launch(page, baseURL!, "custom");
  await expect(page.getByTestId("s27-no-server")).toContainText("custom");
  await expect(page.getByRole("link", { name: "Server setup" })).toHaveAttribute("href", "/settings?help=server");
  await expect(page.getByTestId("s27-sign-in")).toHaveCount(0);
  expect(app.stats.signed).toBe(0);
  expect(stats.public + stats.reads).toBe(0);
  await expect(page.getByTestId("s27-local")).toBeVisible();
});
