import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { openMemberPage, approveMemberSignIn } from "../../../features/connect/e2e/harness/member.ts";
import { go, smallTargets } from "../../../features/connect/e2e/harness/open.ts";
import { chain, MULTISIG } from "./chain.ts";
import { geometry } from "./geometry.ts";

type Bank = Awaited<ReturnType<typeof chain>>;
type Options = {
  edit?: (bank: Bank) => void;
  mode?: "day" | "night";
  server?: string;
  beforeRegistration?: (attempt: number) => Promise<void>;
  beforeRun?: () => Promise<void>;
};
const path = "/s/" + MULTISIG + "/proposals/6";
const agent = "/v1/squadrons/" + MULTISIG + "/agent";
const privateReason = "The selected hedge would reduce the exposure to 36.4%.";
const panel = (page: Page) => page.getByTestId("s10-panel-why");
const access = (page: Page) => page.getByTestId("s10-why-access");
const signIn = (page: Page) => page.getByTestId("s10-why-sign-in");

/** The real app, without its development run reader. Only the public account snapshot enters
 * the page module. Private reasoning arrives separately through the SIWS test service. */
async function open(page: Page, baseURL: string, options: Options = {}) {
  let bank: Bank;
  const count = { registrations: 0, records: 0, status: 200 };
  const result = await openMemberPage(page, baseURL, path, async ({ route, url, member, method }) => {
    if (url.pathname === agent) {
      const attempt = ++count.registrations;
      expect(member).toBe(false);
      expect(method).toBe("GET");
      const headers = await route.request().allHeaders();
      expect(Boolean(headers.cookie || headers.referer)).toBe(false);
      await options.beforeRegistration?.(attempt);
      return route.fulfill({ json: bank.agent });
    }
    if (url.pathname === agent + "/runs/" + bank.run.runId) {
      expect(member).toBe(true);
      expect(method).toBe("GET");
      count.records++;
      await options.beforeRun?.();
      return route.fulfill({ status: count.status, json: count.status === 200 ? bank.run : {} });
    }
    return route.fulfill({ status: 404, json: {} });
  }, {
    server: options.server, mode: options.mode,
    beforeConnect: async wallet => {
      bank = await chain(wallet);
      bank.run.chosen!.reason = privateReason;
      options.edit?.(bank);
      await page.route(/\/src\/app\/devAgentRuns\.ts(\?.*)?$/, route => route.fulfill({
        contentType: "text/javascript", body: "export function createDevAgentRuns() { return undefined; }",
      }));
      await page.route(/\/src\/app\/devProvider\.ts(\?.*)?$/, route => route.fulfill({
        contentType: "text/javascript",
        body: `
          import { createFixtureProvider, createFixtureData } from "/src/data/fixture/index.ts";
          export function createDevProvider() {
            const data = createFixtureData();
            data.snapshot = ${JSON.stringify(bank.snapshot)};
            const view = ${JSON.stringify(bank.view)};
            data.proposals = [view, { ...view, index: "7", creator: ${JSON.stringify(wallet)}, memo: undefined }];
            return createFixtureProvider(data);
          }`,
      }));
      await page.route(/^https:\/\/test-vault-[ab]\.invalid/, async route => {
        const request = route.request();
        const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" };
        if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
        const sent = await request.allHeaders();
        expect(Boolean(sent.authorization || sent.cookie || sent.referer)).toBe(false);
        const body = request.postDataJSON();
        return route.fulfill({ headers, json: Array.isArray(body) ? body.map(bank.reply) : bank.reply(body) });
      });
    },
  });
  await expect(page.getByTestId("s10")).toBeVisible();
  return { ...result, bank: bank!, count };
}

async function review(page: Page) {
  await signIn(page).focus();
  await page.keyboard.press("Enter");
  await approveMemberSignIn(page);
}

async function hidden(page: Page) {
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByText(privateReason)).toHaveCount(0);
}

test("the registered member chooses when to read a run and can inspect the verified link by keyboard", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!);
  await expect(signIn(page)).toBeEnabled();
  await hidden(page);
  expect([f.stats.signed, f.stats.proofs, f.stats.memberRequests, f.count.registrations]).toEqual([0, 0, 0, 1]);
  await review(page);
  await expect(panel(page)).toContainText(privateReason);
  await expect(panel(page)).toContainText("Projected");
  await expect(panel(page)).toContainText("36.4%");
  const evidence = page.getByTestId("s10-why-evidence");
  await evidence.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(evidence.getByText(f.bank.agent.key)).toBeVisible();
  await expect(evidence.getByRole("link")).toHaveAttribute("href", "https://solscan.io/tx/" + f.bank.run.proposal!.sig);
  expect(await smallTargets(page, ".wy")).toEqual([]);
  expect([f.stats.signed, f.stats.proofs, f.stats.memberRequests, f.count.records, f.stats.blocked]).toEqual([1, 1, 1, 1, 0]);
  expect(f.count.registrations).toBe(2);
  await f.assertPrivate();
  expect(await page.evaluate(text => JSON.stringify([localStorage, sessionStorage, location.href]).includes(text), privateReason)).toBe(false);
  await go(page, path.slice(0, -1) + "7");
  await expect(page.getByTestId("s10")).toHaveAttribute("aria-label", "Proposal 7");
  await hidden(page);
  await expect(access(page)).toHaveCount(0);
  expect(f.count.records).toBe(1);
});

test("an injected memo on a human proposal never confers attribution", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!, { edit: bank => {
    bank.view.memo = "agent:" + bank.run.runId;
    bank.view.creator = bank.scope.wallet;
  } });
  await expect(access(page)).toHaveAttribute("data-state", "unverified");
  await hidden(page);
  await expect(signIn(page)).toHaveCount(0);
  expect([f.count.records, f.stats.signed, f.bank.counter.transactions]).toEqual([0, 0, 0]);
});

test("a verified nonmember never sees a sign-in prompt or record", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!, { edit: bank => { bank.options.members = false; } });
  await expect(access(page)).toHaveAttribute("data-state", "membership");
  await hidden(page);
  await expect(signIn(page)).toHaveCount(0);
  expect([f.stats.signed, f.count.records]).toEqual([0, 0]);
});

test("a late public registration cannot unlock another proposal or replace a fresh check", async ({ page, baseURL }) => {
  let finish!: () => void;
  const delay = new Promise<void>(resolve => { finish = resolve; });
  const f = await open(page, baseURL!, { beforeRegistration: async n => { if (n === 1) await delay; } });
  await expect.poll(() => f.count.registrations).toBe(1);
  await go(page, path.slice(0, -1) + "7");
  await expect(page.getByTestId("s10")).toHaveAttribute("aria-label", "Proposal 7");
  await expect.poll(() => f.count.registrations).toBe(2);
  finish();
  await hidden(page);
  await expect(signIn(page)).toHaveCount(0);
  await go(page, path);
  await expect(signIn(page)).toBeEnabled();
  expect([f.stats.signed, f.stats.proofs, f.stats.memberRequests, f.count.registrations]).toEqual([0, 0, 0, 3]);
});

for (const change of ["registration", "permissions"] as const) {
  test("a changed " + change + " after the prompt prevents any private run read", async ({ page, baseURL }) => {
    const f = await open(page, baseURL!);
    await expect(signIn(page)).toBeEnabled();
    expect(f.count.registrations).toBe(1);
    if (change === "registration") f.bank.agent.state = "notMember";
    else f.bank.options.mask = 3; // Initiate and Vote.
    await review(page);
    await expect(access(page)).toHaveAttribute("data-state", "unverified");
    await hidden(page);
    await expect(signIn(page)).toHaveCount(0);
    expect([f.stats.signed, f.stats.proofs, f.stats.memberRequests, f.count.registrations]).toEqual([1, 1, 0, 2]);
    await f.assertPrivate();
  });
}

test("losing the Initiate-only role during a delayed record read withholds the explanation", async ({ page, baseURL }) => {
  let finish!: () => void;
  const delay = new Promise<void>(resolve => { finish = resolve; });
  const f = await open(page, baseURL!, { beforeRun: () => delay });
  await review(page);
  await expect.poll(() => f.count.records).toBe(1);
  f.bank.options.mask = 5; // Initiate and Execute.
  finish();
  await expect(access(page)).toHaveAttribute("data-state", "unverified");
  await hidden(page);
  f.bank.options.mask = 1;
  await page.getByTestId("s10-why-retry").click();
  await expect(panel(page)).toContainText(privateReason);
  expect([f.stats.signed, f.stats.memberRequests, f.count.registrations]).toEqual([1, 2, 3]);
  await f.assertPrivate();
});

test("wrong server record is withheld and retry uses the same active session", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!, { edit: bank => { bank.run.proposal!.index = "7"; } });
  await review(page);
  await expect(access(page)).toHaveAttribute("data-state", "unverified");
  await hidden(page);
  f.bank.run.proposal!.index = "6";
  await page.getByTestId("s10-why-retry").click();
  await expect(panel(page)).toContainText(privateReason);
  expect([f.stats.signed, f.count.records]).toEqual([1, 2]);
});

for (const action of ["disconnect", "account", "session", "server", "provider"] as const) {
  test(action + " change immediately removes the explanation", async ({ page, baseURL }) => {
    const f = await open(page, baseURL!);
    await review(page);
    await expect(panel(page)).toContainText(privateReason);
    await page.evaluate(({ action, key }) => {
      if (action === "account") return window.__changeKey.Phantom!();
      if (action === "disconnect") return window.__cycleAccount.Phantom!();
      if (action === "session") return window.dispatchEvent(new PageTransitionEvent("pagehide"));
      const settings = JSON.parse(localStorage.getItem(key)!);
      if (action === "server") settings.serverUrl = "https://custom.invalid";
      else settings.rpcSecondary = "https://other.invalid";
      localStorage.setItem(key, JSON.stringify(settings));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, { action, key: STORAGE_KEY });
    await hidden(page);
    expect(f.count.records).toBe(1);
    await f.assertPrivate();
  });
}

test("a late response after a same-account reconnect cannot reappear", async ({ page, baseURL }) => {
  let finish!: () => void;
  const delay = new Promise<void>(resolve => { finish = resolve; });
  const f = await open(page, baseURL!, { beforeRun: () => delay });
  await review(page);
  await expect.poll(() => f.count.records).toBe(1);
  await page.evaluate(() => window.__cycleAccount.Phantom!());
  finish();
  await expect(signIn(page)).toBeEnabled();
  await hidden(page);
  expect(f.count.records).toBe(1);
});

test("hide clears private data and a revoked grant fails on return", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!);
  await review(page);
  await expect(panel(page)).toContainText(privateReason);
  const hide = (hidden: boolean) => page.evaluate(value => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await hide(true);
  await hidden(page);
  f.count.status = 403;
  await hide(false);
  await expect(access(page)).toHaveAttribute("data-state", "membership");
  await hidden(page);
  expect([f.stats.signed, f.count.records]).toEqual([1, 2]);
});

test("an expired grant returns to member review without another automatic prompt", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!);
  f.count.status = 401;
  await review(page);
  await expect.poll(() => f.count.records).toBe(1);
  await expect(signIn(page)).toBeEnabled();
  await hidden(page);
  expect([f.stats.signed, f.stats.proofs]).toEqual([1, 1]);
});

test("signed-out custom servers cannot request public or private agent data", async ({ page, baseURL }) => {
  const f = await open(page, baseURL!, {
    server: "https://custom.invalid",
    edit: bank => { bank.view.memo = "agent:" + bank.run.runId; },
  });
  await expect(access(page)).toHaveAttribute("data-state", "offline");
  await expect(signIn(page)).toHaveCount(0);
  await hidden(page);
  expect([f.count.registrations, f.count.records, f.stats.signed, f.stats.blocked]).toEqual([0, 0, 0, 0]);
});

for (const mode of ["day", "night"] as const) {
  for (const smaller of [false, true]) {
    test("legible and operable in " + mode + " mode at " + (smaller ? "narrower" : "standard") + " width", async ({ page, baseURL }) => {
      // Crossing the split-view breakpoint remounts the proposal and intentionally drops the record.
      // Start at the measured width so the opened disclosure and its layout share a single lifetime.
      if (smaller) await page.setViewportSize(page.viewportSize()!.width < 700
        ? { width: 320, height: 640 } : { width: 768, height: 800 });
      await open(page, baseURL!, { mode });
      await expect(signIn(page)).toBeEnabled();
      await geometry(page, mode, "access");
      await review(page);
      await expect(panel(page)).toContainText(privateReason);
      await geometry(page, mode, "record");
      const evidence = page.getByTestId("s10-why-evidence");
      await evidence.locator("summary").click();
      await expect(evidence.getByRole("link")).toBeVisible();
      await geometry(page, mode, "expanded");
    });
  }
}
