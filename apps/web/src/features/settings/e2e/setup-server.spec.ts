import { expect, test } from "@playwright/test";
import { connectWallet, go, open } from "../../connect/e2e/harness/open.ts";

const key = "opensquadron.settings.v1";
const base = {
  version: 1, network: "mainnet-beta", serverUrl: "", rpcPrimary: null, rpcSecondary: null,
  explorer: "solscan", theme: "night",
};

test("server setup separates custom reads from member access, shows changes before saving", async ({ page }) => {
  const storage = { [key]: JSON.stringify(base) };
  const requests: string[] = [];
  page.on("request", req => {
    if (new URL(req.url()).pathname.startsWith("/v1/")) requests.push(req.method());
  });
  await page.route("**/v1/**", route => route.abort());
  await open(page, "/settings?help=server", { storage, wallets: ["Phantom"] });
  await expect(page.getByTestId("s02-help-server")).toContainText("No server set");
  await expect(page.getByTestId("s02-help-sheet")).toContainText("Ask your squadron");
  const form = page.getByTestId("s02-server-url");
  const save = page.getByTestId("s02-server-save");
  const preview = page.getByTestId("s02-server-access");
  const warning = page.getByTestId("s02-server-pair");
  await page.getByTestId("s02-help-server-settings").click();
  await expect(page.getByTestId("s02-help-sheet")).toBeHidden();
  await expect(form).toHaveValue("");
  await form.fill("https://public.example.org/v1?token=secret");
  await expect(save).toBeDisabled();
  await expect(preview).toHaveCount(0);
  await form.fill("https://public.example.org");
  await expect(preview).toContainText("A custom server can provide public data");
  await expect(warning).toContainText("Test both endpoints after saving");
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBe(storage[key]);
  await save.click();
  await expect(page.getByTestId("s02-rpc-1")).toContainText("public.example.org");
  await expect(page.getByTestId("s02-rpc-1")).not.toContainText("/v1");
  await expect(page.getByTestId("s02-rpc-2")).toContainText("solana-rpc.publicnode.com");
  await go(page, "/settings?help=server");
  await expect(page.getByTestId("s02-help-server")).toContainText("Custom server · Sign-in off");
  await page.getByTestId("s02-help-server-settings").click();
  const supplied = process.env.VITE_SERVER_URL;
  if (supplied?.startsWith("http://localhost:")) {
    await page.getByTestId("s02-server-default").click();
    await expect(form).toHaveValue(supplied);
  } else {
    await form.fill(await page.evaluate(() => location.origin));
  }
  await expect(preview).toContainText("This app allows member sign-in");
  await expect(preview).toContainText("Saving does not test the service");
  await save.click();
  await go(page, "/settings?help=server");
  await expect(page.getByTestId("s02-help-server")).toContainText("Wallet needed");
  await expect(page.getByTestId("s02-help-sheet")).toContainText("retry from Policy");
  await connectWallet(page);
  await go(page, "/settings?help=server");
  await expect(page.getByTestId("s02-help-server")).toContainText("Message signing unavailable");
  await expect(page.getByTestId("member-sign-in")).toHaveCount(0);
  await page.getByTestId("s02-help-server-settings").click();
  await form.fill("");
  await expect(warning).toContainText("only one RPC provider");
  await save.click();
  await expect(page.getByTestId("s02-rpc-2")).toContainText("Not set");
  expect(requests).toEqual([]);
});

test("changing the optional server respects two custom RPC endpoints", async ({ page }) => {
  const custom = {
    ...base, rpcPrimary: "https://primary.example.com/private?auth=secret",
    rpcSecondary: "https://second.example.net/private?auth=secret",
  };
  await open(page, "/settings?help=server", { storage: { [key]: JSON.stringify(custom) } });
  await page.getByTestId("s02-help-server-settings").click();
  await page.getByTestId("s02-server-url").fill("https://public.example.org");
  await expect(page.getByTestId("s02-server-pair")).toHaveCount(0);
  await page.getByTestId("s02-server-save").click();
  await expect(page.getByTestId("s02-server")).toContainText("public.example.org");
  const saved = await page.evaluate(k => JSON.parse(localStorage.getItem(k)!), key);
  expect(saved.rpcPrimary).toBe(custom.rpcPrimary);
  expect(saved.rpcSecondary).toBe(custom.rpcSecondary);
  expect(await page.getByTestId("s02").evaluate(el => el.outerHTML)).not.toMatch(/private\?|secret/);
});
