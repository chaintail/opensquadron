import { expect, test, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { multisigPda } from "@opensquadron/txcheck";
import { createFixtureData } from "../../../data/fixture/index.ts";

const squad = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const wallet = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const other = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const settings = "opensquadron.settings.v1";
const pair = { rpcPrimary: "https://alpha.example.org", rpcSecondary: "https://beta.example.net" };
const sign = "opensquadron.sign.pending.v1:" + squad + ":" + wallet;
const execution = (index: string) => "opensquadron.sign.pending.v1:execute:" + squad + ":" + index;
const change = "opensquadron.members.pending.v1:mainnet-beta:" + squad + ":" + wallet;
const trade = "opensquadron.mainnet.perps.v1." + squad + ".proposal";
const setup = "opensquadron.mainnet.perps.v1." + squad + ".setup";
const receipt = (index: string, n: string) => ({ index, signature: "1".repeat(63) + n, lastValidBlockHeight: 200 });
const combined = {
  ...receipt("5", "2"), v: 1, action: "approveAndExecute", multisig: squad, signer: wallet, createdAt: 120, network: "mainnet-beta",
};
const proposal = { ...receipt("7", "3"), venue: "jupiter", step: "close" };
const registration = { ...receipt("0", "4"), venue: "phoenix", step: "register" };
const changeRequest = receipt("9007199254740993", "5");
const four = {
  [sign]: JSON.stringify([combined]), [execution("5")]: JSON.stringify([combined]), [change]: JSON.stringify(changeRequest),
  [trade]: JSON.stringify(proposal), [setup]: JSON.stringify(registration),
};

test.beforeEach(async ({ context }) => {
  await context.route(/^https?:\/\/(?!localhost:)/, route => route.abort());
});

async function open(page: Page, data: Record<string, string>, state = "default") {
  await page.addInitScript(entries => {
    for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
  }, { [settings]: JSON.stringify(pair), ...data });
  await page.goto("/src/features/overview/tests/harness.html?state=" + state);
  await expect(page.getByTestId("s05")).toBeVisible();
}

test("four interruptions coexist without loading the status handler or signing page, provider calls or implied ownership", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", request => {
    // The shell itself already requests sign/intent and sign/engine on a blank Overview.
    if (request.method() === "POST" ||
      /\/(?:overview\/checkSaved|sign\/(?:reconcile|entry|SignPage)|members-change\/engine|hedge\/engine\/guard)\.tsx?\b/.test(request.url())) {
      requests.push(request.url());
    }
  });
  await open(page, four);
  const group = page.getByTestId("resume-local");
  await expect(group).toContainText("Approval and execution");
  await expect(group).toContainText("Squadron change");
  await expect(group).toContainText("#9007199254740993");
  await expect(group).toContainText("Jupiter close");
  await expect(group).toContainText("Phoenix setup");
  await expect(group).toContainText("This wallet");
  await expect(group).toContainText("Shared on this device");
  await expect(group.getByRole("button", { name: /Check status/ })).toHaveCount(4);
  const markup = await group.evaluate(el => el.outerHTML);
  for (const hidden of [wallet, combined.signature, changeRequest.signature, proposal.signature, registration.signature,
    pair.rpcPrimary, pair.rpcSecondary]) expect(markup).not.toContain(hidden);
  await expectReadable(group);
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("a changed receipt, vanished key or stale same-tab button cannot open a new action", async ({ page }) => {
  const rpc = await providers(page);
  await open(page, four);
  const replacement = JSON.stringify(receipt("29", "9"));
  await page.evaluate(({ change, replacement, trade, sign, execution }) => {
    localStorage.setItem(change, replacement);
    localStorage.removeItem(trade);
    localStorage.removeItem(sign);
    localStorage.removeItem(execution);
    // The same tab receives no storage event. Its existing buttons are deliberately stale.
  }, { change, replacement, trade, sign, execution: execution("5") });
  await page.getByTestId("resume-change").getByRole("button").click();
  await expect(page.getByTestId("resume-result")).toContainText("changed or was cleared");
  await expect(page.getByTestId("resume-change")).toContainText("#29");
  await expect(page.getByTestId("resume-sign")).toHaveCount(0);
  await expect(page.getByTestId("resume-trade")).toHaveCount(1);
  expect(rpc.methods).toEqual([]);
  expect(await saved(page, change)).toBe(replacement);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

for (const race of ["replacement", "navigation", "disconnect", "network"] as const) {
  test("in-flight status check cancels on " + race, async ({ page }) => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const rpc = await providers(page, { hold });
    const key = race === "replacement" ? trade : race === "navigation" ? change : sign;
    const label = race === "replacement" ? "Jupiter close" : race === "navigation" ? "Squadron change" : "Approval and execution";
    const next = JSON.stringify({ ...proposal, step: "open", ...receipt("19", "9") });
    await open(page, four);
    await page.getByRole("button", { name: "Check status of " + label }).click();
    try {
      await expect.poll(() => rpc.statuses.length).toBe(2);
      if (race === "replacement") {
        await replace(page, key, next);
        await expect(page.getByTestId("resume-local")).toContainText("Jupiter open");
      } else if (race === "navigation") {
        await visit(page, "/s/" + other);
        await expect(page.getByTestId("resume-change")).toHaveCount(0);
      } else if (race === "network") {
        await replace(page, settings, JSON.stringify({ ...pair, network: "devnet" }));
        await expect(page.getByTestId("resume-sign")).toHaveCount(0);
      } else {
        await page.evaluate(next => window.__s05.changeAccount!(next, true), other);
        await expect(page.getByTestId("resume-sign")).toHaveCount(0);
      }
    } finally { release(); }
    if (race === "replacement") await expect(page.getByTestId("resume-result")).toContainText("changed or was cleared");
    else await page.waitForLoadState("networkidle");
    expect(await saved(page, key)).toBe(race === "replacement" ? next : four[key]);
    expect(rpc.blocked).toEqual([]);
    expect(rpc.methods.filter(method => method === "getGenesisHash")).toHaveLength(2);
    expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
  });
}

test("pure execution uses only the recent page or one exact number on Activity", async ({ page }) => {
  const rpc = await providers(page);
  const large = "18446744073709551615";
  // Activity's offline chain relocates its fixture squadron to the canonical derived address.
  const derived = multisigPda(createFixtureData().snapshot.createKey);
  const atActivity = (index: string) => execution(index).replace(squad, derived);
  const row = { ...combined, action: "execute", index: large };
  const another = { ...combined, action: "execute", index: "3", signature: receipt("3", "6").signature };
  await open(page, {
    [execution("3")]: JSON.stringify([another]),
    [atActivity(large)]: JSON.stringify([{ ...row, multisig: derived }]),
    [atActivity("3")]: JSON.stringify([{ ...another, multisig: derived }]),
    [atActivity("2")]: JSON.stringify([{ ...another, multisig: derived, index: "2", signer: other }]),
  });
  await expect(page.getByTestId("resume-sign")).toHaveCount(1);
  await expect(page.getByTestId("resume-sign")).toContainText("#3");
  await visit(page, "/s/" + squad + "/activity");
  await expect(page).toHaveURL(new RegExp("/s/" + derived + "/activity$"));
  await expect(page.getByTestId("s15-export-csv")).toBeVisible();
  await expect(page.getByTestId("resume-sign")).toContainText("#3");
  const summary = page.getByText("Find a saved execution", { exact: true });
  await summary.focus();
  await page.keyboard.press("Enter");
  const input = page.getByRole("textbox", { name: "Proposal number" });
  await input.fill("18446744073709551616");
  await input.press("Enter");
  await expect(page.getByText(/positive proposal number/)).toBeVisible();
  await input.fill("2");
  await input.press("Enter");
  await expect(page.getByText(/No matching execution/)).toBeVisible();
  const history = () => page.evaluate(() => window.__s05.client.getQueryCache().getAll()
    .filter(q => q.queryKey[5] === "history").map(q => q.state.dataUpdateCount));
  const before = await history();
  expect(before.length).toBeGreaterThan(0);
  await input.fill(large);
  await input.press("Enter");
  await expect(page.getByText(/Found a saved execution/)).toBeVisible();
  await expect(page.getByTestId("resume-sign").first()).toContainText("#" + large);
  expect(await history()).toEqual(before);
  expect(rpc.methods).toEqual([]);
  await page.getByRole("button", { name: "Check status of Execution #" + large }).click();
  await expect(page.getByTestId("resume-result")).toContainText("Transaction confirmed.");
  expect(await saved(page, atActivity(large))).toBeNull();
  expect(await saved(page, atActivity("3"))).toBeTruthy();
  expect(await saved(page, execution("3"))).toBeTruthy();
  expect(rpc.blocked).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("scope follows account, network, disconnect and reconnect without disclosing earlier records", async ({ page }) => {
  const rpc = await providers(page);
  const own = page.getByTestId("resume-sign");
  const changes = page.getByTestId("resume-change");
  await open(page, {
    ...four, [change.replace(wallet, other)]: JSON.stringify(receipt("19", "7")),
    [change.replace("mainnet-beta", "devnet")]: JSON.stringify(receipt("23", "8")),
  });
  await expect(own).toContainText("#5");
  await page.evaluate(next => window.__s05.changeAccount!(next), other);
  await expect(changes).toContainText("#19");
  await expect(own).toHaveCount(0);
  await page.evaluate(() => window.__s05.changeAccount!(null));
  await expect(changes).toHaveCount(0);
  await expect(page.getByTestId("resume-trade")).toHaveCount(2);
  // A disconnected device may check a shared transaction without claiming its authorship.
  await page.getByRole("button", { name: /Check status of Phoenix setup/ }).click();
  await expect(page.getByTestId("resume-result")).toContainText("Transaction confirmed.");
  // Disconnect deselects the adapter. A passive event cannot authorize reconnection.
  await visit(page, "/connect");
  await page.getByTestId("s01-wallets").getByText("Browser wallet", { exact: true }).click();
  await expect(page.getByTestId("s01-key")).toBeVisible();
  await visit(page, "/s/" + squad);
  await expect(changes).toContainText("#9007199254740993");
  await expect(own).toContainText("#5");
  await replace(page, settings, JSON.stringify({ ...pair, network: "devnet" }));
  await expect(changes).toContainText("#23");
  await expect(own).toHaveCount(0);
  await expect(page.getByTestId("resume-trade")).toHaveCount(0);
  await visit(page, "/s/" + other);
  await expect(changes).toHaveCount(0);
  expect(rpc.statuses).toEqual([registration.signature, registration.signature]);
  expect(rpc.blocked).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("watch mode never inherits wallet receipts, including legacy and broken keys", async ({ page }) => {
  const rpc = await providers(page);
  await open(page, { ...four, [change]: "{", [sign]: JSON.stringify([{ ...combined, network: undefined }]) }, "watch-key");
  await expect(page.getByTestId("resume-trade")).toHaveCount(2);
  await expect(page.getByTestId("resume-sign")).toHaveCount(0);
  await expect(page.getByTestId("resume-change")).toHaveCount(0);
  await expect(page.getByTestId("resume-help")).toHaveCount(0);
  await expect(page.getByTestId("resume-local")).not.toContainText(/This wallet|Your |you sent/i);
  expect(rpc.methods).toEqual([]);
});

test("unverifiable, damaged and unavailable records give local instructions without a status request", async ({ page }) => {
  const rpc = await providers(page);
  const damaged = JSON.stringify({ ...changeRequest, other: "https://untrusted.invalid" });
  await open(page, {
    [sign]: JSON.stringify([{ ...combined, action: "cancel", network: undefined }]),
    [change]: damaged, [trade]: JSON.stringify({ ...proposal, venue: "unknown" }),
    [setup]: JSON.stringify({ ...registration, step: "close" }),
  });
  const help = page.getByTestId("resume-help");
  await expect(help).toContainText("no saved network");
  await expect(help).toContainText("squadron change is unreadable");
  await expect(help).toContainText("trading receipt is unreadable");
  await expect(help).toContainText("Phoenix setup receipt is unreadable");
  await expect(help).not.toContainText(/untrusted|clear site data|9007199254740993/);
  await expect(page.getByTestId("resume-local")).toHaveCount(0);
  expect(await saved(page, change)).toBe(damaged);
  await page.evaluate(key => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (k) {
      if (k === key) throw new DOMException("blocked");
      return get.call(this, k);
    };
    window.dispatchEvent(new Event("focus"));
  }, sign);
  await expect(help).toContainText("Allow site storage");
  expect(rpc.methods).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("approval, rejection and cancellation stay separate even after proposal permissions change", async ({ page }) => {
  const rpc = await providers(page);
  const pending = ["approve", "reject", "cancel"].map((action, i) => ({
    ...combined, action, ...receipt(String(i + 1), String(i + 2)),
  }));
  await open(page, {
    [sign]: JSON.stringify(pending),
    [change]: JSON.stringify(changeRequest),
  }, "former-member");
  for (const name of ["Approval #1", "Rejection #2", "Cancellation vote #3", "Squadron change #9007199254740993"]) {
    await page.getByRole("button", { name: "Check status of " + name }).click();
    await expect(page.getByTestId("resume-result")).toContainText(name.split(" #")[0]!);
  }
  expect(await saved(page, sign)).toBeNull();
  expect(await saved(page, change)).toBeNull();
  expect(rpc.blocked).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("missing providers keep saved items available locally with bounded paging", async ({ page }) => {
  const rpc = await providers(page);
  const records = Array.from({ length: 8 }, (_, i) => ({
    ...combined, action: "approve", ...receipt(String(i + 1), String(i + 2)),
  }));
  await open(page, { [settings]: "{}", [sign]: JSON.stringify(records) });
  const group = page.getByTestId("resume-local");
  await expect(group.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
  await expect(page.getByTestId("resume-sign")).toHaveCount(5);
  await expect(group.getByRole("button", { name: /Check status/ }).first()).toBeDisabled();
  await group.getByRole("button", { name: "Show 3 more saved actions" }).click();
  await expect(page.getByTestId("resume-sign")).toHaveCount(8);
  await replace(page, settings, JSON.stringify(pair));
  await expect(group.getByRole("button", { name: /Check status/ }).first()).toBeEnabled();
  expect(rpc.methods).toEqual([]);
  expect(await saved(page, sign)).toBe(JSON.stringify(records));
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

type Behavior = { wrong?: boolean; disagree?: boolean; hold?: Promise<void>; missing?: boolean };
async function providers(page: Page, behavior: Behavior = {}) {
  const statuses: string[] = [];
  const methods: string[] = [];
  const blocked: string[] = [];
  await page.route(/^https:\/\/(?:alpha\.example\.org|beta\.example\.net)\/?$/, async route => {
    const request = route.request();
    const second = request.url().includes("beta.");
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const body = request.postDataJSON();
    const reply = ({ id, method, params }: { id: string | number; method: string; params: [string[]] }) => {
      methods.push(method);
      let result: unknown;
      if (method === "getGenesisHash") result = GENESIS_HASH[behavior.wrong && second ? "devnet" : "mainnet-beta"];
      else if (method === "getSignatureStatuses") {
        statuses.push(...params[0]);
        result = { context: { slot: 508 }, value: [behavior.missing ? null : {
          confirmationStatus: "confirmed", err: behavior.disagree && second ? "AccountInUse" : null, slot: 500,
        }] };
      } else if (method === "getEpochInfo") {
        result = { absoluteSlot: 550, epoch: 0, slotIndex: 550, slotsInEpoch: 1024, blockHeight: 490 };
      } else blocked.push(method);
      return { jsonrpc: "2.0", id, result };
    };
    const json = Array.isArray(body) ? body.map(reply) : reply(body);
    if (request.postData()?.includes("getSignatureStatuses")) await behavior.hold;
    await route.fulfill({ status: 200, json, headers });
  });
  return { statuses, methods, blocked };
}

const saved = (page: Page, key: string) => page.evaluate(key => localStorage.getItem(key), key);

async function replace(page: Page, key: string, text: string | null) {
  await page.evaluate(({ key, text }) => {
    if (text === null) localStorage.removeItem(key);
    else localStorage.setItem(key, text);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "ignored" }));
  }, { key, text });
}

async function visit(page: Page, path: string) {
  await page.evaluate(path => {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

test("keyboard status checks retire only each exact saved action using both providers", async ({ page }) => {
  const rpc = await providers(page);
  await open(page, four);
  const group = page.getByTestId("resume-local");
  const result = page.getByTestId("resume-result");
  for (const [action, key, signature, expected] of [
    ["Approval and execution", sign, combined.signature, "Transaction confirmed."],
    ["Squadron change", change, changeRequest.signature, "Proposal creation confirmed."],
    ["Jupiter close", trade, proposal.signature, "Proposal creation confirmed."],
    ["Phoenix setup", setup, registration.signature, "Transaction confirmed."],
  ] as const) {
    const button = group.getByRole("button", { name: "Check status of " + action });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(result).toContainText(action);
    await expect(result).toContainText(expected);
    await expect(result).toBeFocused();
    if (key === sign) {
      expect(await saved(page, change)).toBe(four[change]);
      expect(await saved(page, execution("5"))).toBeNull();
      expect(await saved(page, trade)).toBe(four[trade]);
    }
    if (key === setup) await expect(result.getByRole("link")).toHaveCount(0);
    else await expect(result.getByRole("link")).toHaveAttribute("href", /^\/s\/[^/]+\/proposals\/[0-9]+$/);
    expect(await saved(page, key)).toBeNull();
    expect(rpc.statuses.splice(0)).toEqual([signature, signature]);
    expect(rpc.methods.splice(0)).toEqual([
      "getGenesisHash", "getGenesisHash", "getSignatureStatuses", "getSignatureStatuses", "getGenesisHash", "getGenesisHash",
    ]);
    await expect(page).toHaveURL(new RegExp("/s/" + squad + "\\?state=default$"));
  }
  expect(rpc.blocked).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("wrong cluster, disagreement and paired expiry never trigger a replacement action", async ({ page }) => {
  const behavior: Behavior = { wrong: true };
  const rpc = await providers(page, behavior);
  await open(page, { [sign]: four[sign]!, [change]: four[change]! });
  const check = page.getByTestId("resume-sign").getByRole("button");
  const notice = page.getByTestId("resume-result");
  await check.click();
  await expect(notice).toContainText("Couldn’t verify");
  expect(rpc.statuses).toEqual([]);
  behavior.wrong = false;
  behavior.disagree = true;
  await check.click();
  await expect(notice).toContainText("same result");
  expect(await saved(page, sign)).toBe(four[sign]);
  behavior.disagree = false;
  behavior.missing = true;
  await check.click();
  await expect(notice).toContainText("expired without confirmation");
  expect(await saved(page, sign)).toBeNull();
  expect(await saved(page, change)).toBe(four[change]);
  await expect(page.getByTestId("resume-sign")).toHaveCount(0);
  expect(rpc.blocked).toEqual([]);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});
