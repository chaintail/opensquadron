/** Isolated browser harness. A disposable Ed25519 key can only sign the page's
 * member challenge. Both network providers are local Playwright responses. */
import { expect } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { decodeBase58 } from "../../../../app/address.ts";
import { GENESIS_HASH } from "../../../../app/cluster.ts";
import { STORAGE_KEY } from "../../../../app/settings.ts";
import { base58, walletScript } from "./wallet.ts";
import { connectWallet, go } from "./open.ts";

export type MemberRequest = {
  route: Route;
  url: URL;
  wallet: string;
  member: boolean;
  method: string;
};

export async function openMemberPage(
  page: Page, baseURL: string, path: string,
  serve: (request: MemberRequest) => Promise<void>,
  options: { server?: string; mode?: "day" | "night"; beforeConnect?: (wallet: string) => Promise<void> } = {},
) {
  const { publicKey, privateKey } = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const bytes = [...new Uint8Array(await crypto.subtle.exportKey("raw", publicKey))];
  const wallet = base58(bytes);
  const origin = new URL(baseURL).origin;
  const stats = { signed: 0, proofs: 0, memberRequests: 0, blocked: 0 };
  let message = "", token = "";
  await page.exposeFunction("__memberProof", async (input: number[]) => {
    const body = Uint8Array.from(input);
    const text = new TextDecoder().decode(body);
    if (!text.startsWith(new URL(baseURL).host + " wants you to sign in with your Solana account:\n" + wallet + "\n\n") ||
        !text.includes("\nURI: " + origin + "/\nVersion: 1\nChain ID: mainnet\n") ||
        !/\nNonce: [a-f0-9]{32}\n/.test(text) || !text.endsWith("Z")) {
      throw new Error("Unexpected test sign request");
    }
    message = text;
    stats.signed++;
    return [...new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, body))];
  });
  await page.addInitScript(walletScript(["Phantom"], bytes));
  await page.addInitScript(({ key, serverUrl, theme }) => {
    localStorage.setItem(key, JSON.stringify({
      version: 1, network: "mainnet-beta", explorer: "solscan", theme, serverUrl,
      rpcPrimary: "https://test-vault-a.invalid", rpcSecondary: "https://test-vault-b.invalid",
    }));
    document.cookie = "ambient=forbidden; Path=/; SameSite=Strict";
  }, { key: STORAGE_KEY, serverUrl: options.server ?? origin, theme: options.mode ?? "day" });
  await options.beforeConnect?.(wallet);
  await page.context().route("**/*", async route => {
    const request = route.request(), url = new URL(request.url()), method = request.method();
    if (["test-vault-a.invalid", "test-vault-b.invalid"].includes(url.hostname)) {
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" };
      if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (method !== "POST" || request.postDataJSON().method !== "getGenesisHash") return route.abort();
      return route.fulfill({ headers, json: { jsonrpc: "2.0", id: request.postDataJSON().id, result: GENESIS_HASH["mainnet-beta"] } });
    }
    if (url.origin !== origin) { stats.blocked++; return route.abort(); }
    if (!url.pathname.startsWith("/v1/") && !url.pathname.startsWith("/.well-known/")) return route.continue();
    const headers = await request.allHeaders();
    if (url.pathname === "/v1/session") {
      const body = request.postDataJSON();
      expect(method).toBe("POST");
      expect(!!(headers.authorization || headers.cookie || headers.referer)).toBe(false);
      expect(body.address === wallet && body.message === message).toBe(true);
      expect(await crypto.subtle.verify("Ed25519", publicKey, Uint8Array.from(decodeBase58(body.signature)!), new TextEncoder().encode(message))).toBe(true);
      stats.proofs++;
      token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").slice(0, 43);
      return route.fulfill({ json: { token, address: wallet, expiresAt: Date.parse(message.split("Expiration Time: ")[1]!) } });
    }
    const member = !!headers.authorization;
    if (member) {
      expect(!!token && headers.authorization === "Bearer " + token).toBe(true);
      expect(!!(headers.cookie || headers.referer)).toBe(false);
      stats.memberRequests++;
    }
    return serve({ route, url, method, wallet, member });
  });
  await page.goto("/connect");
  await connectWallet(page);
  await go(page, path);
  return {
    wallet, stats,
    assertPrivate: async () => {
      const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }));
      if (token) expect(stored.includes(token)).toBe(false);
      if (message) expect(stored.includes(message)).toBe(false);
    },
  };
}

export async function approveMemberSignIn(page: Page) {
  const hold = page.getByTestId("member-sign-hold");
  await expect(hold).toBeEnabled();
  await hold.focus();
  await page.keyboard.down("Space");
  try { await expect(page.getByTestId("member-sign-in")).toHaveCount(0); }
  finally { await page.keyboard.up("Space"); }
}
