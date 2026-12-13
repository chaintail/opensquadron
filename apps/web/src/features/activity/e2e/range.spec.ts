import { expect, test, type Page } from "@playwright/test";
import { accounts } from "@sqds/multisig";
import { proposalPda, type ProposalRangeEvidence } from "@opensquadron/squads";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { context, LIVE_INDEX as highest, LIVE_MULTISIG as multisig, testSource } from "../../../data/live/testsupport/source.ts";
import { download, parseCsv } from "./download.ts";

const start = String(BigInt(highest) - 2n);
const newest = String(BigInt(highest) - 499n);
const label = '=SUM(5,6) "review" 🍐';
const nickname = '=Range "Treasury"';
const consent = (page: Page) => page.getByTestId("s15-range-labels");
const trigger = (page: Page) => page.getByTestId("s15-range-open");
const sheet = (page: Page) => page.getByRole("dialog", { name: "Export a range" });
const first = (page: Page) => page.getByRole("textbox", { name: "First proposal number" });
const last = (page: Page) => page.getByRole("textbox", { name: "Last proposal number" });
const check = (page: Page) => page.getByTestId("s15-range-check");
const refresh = (page: Page) => page.getByTestId("s15-range-refresh");
const preview = (page: Page) => page.getByTestId("s15-range-preview");
const action = (page: Page, name: string) => sheet(page).getByRole("button", { name, exact: true });

type Mode = "normal" | "group-error" | "behind" | "older-index" | "other-key" | "hold-group" | "pause" | "change" | "ahead" | "error" | "throttle" | "duplicate" | "truncate" | "mismatch";
type Driver = { mode: Mode; started: number; aborted: number; late: number; full: number; groups: number; release?: () => void };
type Harness = Window & { driver: Driver };
const state = (page: Page) => page.evaluate(() => {
  const { release, ...state } = (window as unknown as Harness).driver;
  return { ...state, held: !!release };
});
const steer = (page: Page, mode: Mode) => page.evaluate(mode => { (window as unknown as Harness).driver.mode = mode; }, mode);
const release = (page: Page) => page.evaluate(() => { (window as unknown as Harness).driver.release!(); });

/** Use the real paired provider on the local SDK account bank. The thin dev-only
 * bridge carries its coverage report and rows separately through the browser hook. */
async function setup(page: Page, names = false, oldThreshold = false) {
  const source = testSource();
  const key = proposalPda(multisig, highest);
  const account = source.store.get(key)!;
  const [p] = accounts.Proposal.fromAccountInfo({ data: Buffer.from(account.dataB64, "base64") } as never);
  const [data] = accounts.Proposal.fromArgs({ ...p, status: { __kind: "Executed", timestamp: 1796385590n as never } }).serialize();
  source.store.set(key, { ...account, dataB64: data.toString("base64") });
  const actual = await source.provider.read("useSquadron", { multisig }, context());
  const group = oldThreshold ? { ...actual, threshold: actual.threshold === 1 ? 2 : 1 } : actual;
  if (names) group.vaults = group.vaults.map(v => ({ ...v, name: nickname }));
  const row = await source.provider.read("useProposal", { multisig, index: highest }, context());
  const transfer = row.actions.find(a => a.kind === "transfer")!;
  const member = group.members[0]!.key;
  await page.context().route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await page.clock.install({ time: 1_796_385_604_000 });
  await page.addInitScript(({ member, multisig, highest, label, group, row }) => {
    localStorage.setItem("opensquadron.watch.v1", member);
    localStorage.setItem(["opensquadron.activity.labels.v2", "mainnet-beta", "watch", member, multisig].join(":"), JSON.stringify({ [highest]: label }));
    Object.assign(window, { group, row, driver: { mode: "normal", started: 0, aborted: 0, late: 0, full: 0, groups: 0 } });
  }, { member, multisig, highest, label, group, row });
  await page.exposeFunction("checkedGroup", () => source.provider.read("useSquadron", { multisig }, { ...context(), activityGroup: true }));
  await page.exposeFunction("checkedRange", async (range: { highest: string; from: string; to: string }) => {
    const reports: ProposalRangeEvidence[] = [];
    const rows = await source.provider.read("useProposals", { multisig }, {
      ...context(), archiveRange: { ...range, report: evidence => reports.push(evidence) },
    });
    return { reports, rows };
  });
  await page.route("**/features/activity/devStack.ts*", route => route.fulfill({
    contentType: "text/javascript",
    body: `import { createLocalStack as local } from "/src/features/activity/fixture/local.ts";
      import { LiveDataError } from "/src/data/live/errors.ts";
      export function createLocalStack() {
        const { port, provider } = local();
        return { port, provider: { async read(name, params, ctx) {
          const d = window.driver;
          if (name === "useSquadron") {
            if (!ctx.activityGroup) return window.group;
            d.groups++;
            if (d.mode === "group-error") throw new Error("https://private.invalid/NEVER_EXPORT");
            const group = await window.checkedGroup();
            if (d.mode === "behind") return { ...group, slot: group.slot - 1 };
            if (d.mode === "older-index") return { ...group, transactionIndex: String(BigInt(group.transactionIndex) - 1n) };
            if (d.mode === "other-key") return { ...group, createKey: group.multisig };
            if (d.mode === "hold-group") {
              ctx.signal.addEventListener("abort", () => d.aborted++, { once: true });
              await new Promise(resolve => { d.release = resolve; });
              delete d.release;
              d.late++;
            }
            if (d.mode === "ahead") return { ...group, slot: group.slot + 1 };
            return d.mode === "change" ? { ...group, timeLockSec: group.timeLockSec + 1 } : group;
          }
          if (name !== "useProposals") return provider.read(name, params, ctx);
          if (ctx.history) {
            ctx.history.report(window.row.index, false);
            return [window.row];
          }
          if (!ctx.archiveRange) {
            d.full++;
            throw new Error("Complete history unavailable");
          }
          d.started++;
          const mode = d.mode;
          const { from, to, highest, report } = ctx.archiveRange;
          if (mode === "error") throw new Error("https://private.invalid/NEVER_EXPORT");
          if (mode === "throttle") throw new LiveDataError("RATE_LIMITED", "NEVER_EXPORT");
          const { reports, rows } = await window.checkedRange({ from, to, highest });
          if (mode === "pause") {
            ctx.signal.addEventListener("abort", () => d.aborted++, { once: true });
            await new Promise(resolve => { d.release = resolve; });
            delete d.release;
            d.late++;
          }
          reports.forEach(report);
          if (mode === "duplicate") report(reports[0]);
          if (mode === "mismatch") rows[0].read.match = false;
          return mode === "truncate" ? [] : rows;
        }}};
      }`,
  }));
  await page.goto(`/s/${multisig}/activity?kind=hedge&vault=0`);
  await expect(trigger(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("s15-earlier")).toBeVisible();
  return { transfer, source, threshold: actual.threshold };
}

async function open(page: Page) {
  await trigger(page).focus();
  await page.keyboard.press("Enter");
  await expect(sheet(page)).toBeVisible();
  await expect(first(page)).toHaveValue(newest);
  await expect(last(page)).toHaveValue(highest);
}

async function noAuthority(page: Page) {
  await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
  await expect(page.getByTestId("s15-export-json")).toBeDisabled();
  for (const id of ["s15-export-payments", "s15-rent", "s15-hold"]) await expect(page.getByTestId(id)).toHaveCount(0);
}

test("a filtered watch-only session checks exact high indexes with paired SDK reads and downloads scoped CSV and JSON", async ({ page }) => {
  const { transfer, source } = await setup(page, true);
  await noAuthority(page);
  await open(page);
  await expect(sheet(page)).toContainText("All vaults · No filters");
  await expect(action(page, "Later")).toBeDisabled();
  await action(page, "Earlier").click();
  await expect(last(page)).toHaveValue(String(BigInt(newest) - 1n));
  await action(page, "Later").click();
  await expect(first(page)).toHaveValue(newest);
  await first(page).fill("01");
  await expect(check(page)).toBeDisabled();
  await action(page, "Newest").click();
  await first(page).fill(start);
  expect(await state(page)).toMatchObject({ started: 0, groups: 0, full: 0 });
  source.verifiedCalls.length = 0;
  await first(page).press("Enter");
  await expect(preview(page)).toContainText("3 checked · 2 absent");
  await expect(preview(page)).toContainText("1 retained · 1 fully executed");
  await expect(preview(page).getByRole("heading")).toBeFocused();
  await expectReadable(sheet(page).locator("form"));
  expect(source.verifiedCalls.map(keys => keys.length)).toEqual([1, 3, 3, 1]);
  await expect(consent(page)).not.toBeChecked();
  const publicJSON = (await download(page, "s15-range-json")).text;
  const publicCSV = (await download(page, "s15-range-csv")).text;
  const publicRow = JSON.parse(publicJSON).rows[2];
  expect(publicRow.label).toBeNull();
  expect(publicRow.vault).toBe("Vault " + publicRow.vault_index);
  expect(publicJSON + publicCSV).not.toMatch(/SUM|Treasury|kind=|vault=|NEVER_EXPORT|rpc-[ab]\.test/);
  const [columns, ...records] = parseCsv(publicCSV);
  expect(records[2]![columns!.indexOf("label")]).toBe("");
  expect(records[2]![columns!.indexOf("vault")]).toBe(publicRow.vault);
  await consent(page).check();
  const json = await download(page, "s15-range-json");
  const csv = await download(page, "s15-range-csv");
  const base = `opensquadron-activity-mainnet-beta-${multisig}-range-${start}-${highest}`;
  expect([csv.name, json.name]).toEqual([base + ".csv", base + ".json"]);
  expect(json.text + csv.text).not.toMatch(/rpc-[ab]\.test|https?:|NEVER_EXPORT|usd_price|fill_signature/);
  const file = JSON.parse(json.text);
  expect(file.scope).toMatchObject({ first_inclusive: start, last_inclusive: highest, multisig, vaults: "all", filters: "none",
    indexes_checked: 3, retained_proposals: 1, absent_accounts: 2, executed_proposals: 1 });
  expect(file.rows[0]).toMatchObject({ account: "absent", status_at: null, executed_at: null, amount: null });
  expect(file.rows[2]).toMatchObject({ proposal: highest, status: "executed", amount: transfer.amount, label, vault: nickname });
  await expect(consent(page)).toBeChecked();
  expect(file.rows[2].transfer_instructions[0]).toMatchObject({ from: transfer.from, to: transfer.to });
  const [header, ...lines] = parseCsv(csv.text);
  expect(lines.map(r => r[header!.indexOf("proposal")])).toEqual([start, String(BigInt(start) + 1n), highest]);
  expect(lines[2]![header!.indexOf("amount")]).toEqual(transfer.amount);
  expect(lines[2]![header!.indexOf("label")]).toEqual("'" + label);
  expect(lines[2]![header!.indexOf("vault")]).toEqual("'" + nickname);
  expect(file.rows[2].transfer_instructions).toEqual(publicRow.transfer_instructions);
  expect(source.verifiedCalls.map(keys => keys.length)).toEqual([1, 3, 3, 1]);
  expect(JSON.parse(lines[2]![header!.indexOf("transfer_instructions")]!)).toEqual(file.rows[2].transfer_instructions);
  await page.keyboard.press("Escape");
  await expect(trigger(page)).toBeFocused();
  await expect(page).toHaveURL(/kind=hedge&vault=0/);
  expect(await state(page)).toMatchObject({ started: 1, groups: 0, full: 0 });
  await noAuthority(page);
});
test("a checked empty 500-number interval preserves all absences without an execution claim", async ({ page }) => {
  const { source } = await setup(page);
  await open(page);
  await first(page).fill("2");
  await last(page).fill("3");
  await action(page, "Earlier").click();
  await expect(first(page)).toHaveValue("1");
  await expect(last(page)).toHaveValue("1");
  await expect(action(page, "Earlier")).toBeDisabled();
  await last(page).fill("501");
  await expect(check(page)).toBeDisabled();
  await last(page).fill("500");
  source.verifiedCalls.length = 0;
  await check(page).click();
  await expect(preview(page)).toContainText("500 checked · 500 absent");
  await expect(preview(page)).toContainText("0 retained · 0 fully executed");
  await expect(preview(page)).toContainText("past activity is unknown");
  expect(source.verifiedCalls.map(keys => keys.length)).toEqual([1, ...Array(50).fill(10), 1]);
  const { rows } = JSON.parse((await download(page, "s15-range-json")).text);
  expect(rows).toHaveLength(500);
  expect(rows.every((r: Record<string, unknown>, i: number) => r.proposal === String(i + 1)
    && r.account === "absent" && r.amount === null && r.executed_at === null)).toBe(true);
  expect(parseCsv((await download(page, "s15-range-csv")).text)).toHaveLength(501);
  await action(page, "Newest").click();
  await expect(preview(page)).toHaveCount(0);
  await expect(first(page)).toHaveValue(newest);
  await expect(last(page)).toHaveValue(highest);
  expect(await state(page)).toMatchObject({ started: 1, groups: 0, full: 0 });
  await noAuthority(page);
});

test("a failed full scan stays paused while the report renews an expired group and verifies late downloads", async ({ page }) => {
  await setup(page);
  await page.getByTestId("s15-read-all").click();
  await expect(page.getByTestId("s15-ledger")).toContainText("Full exports and rent checks are paused");
  const attempts = (await state(page)).full;
  expect(attempts).toBeGreaterThan(0);
  // The app independently retries failed full reads on a timer. Age the
  // observation alone to isolate any network work caused by this panel.
  await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_001);
  await open(page);
  await first(page).fill(start);
  await steer(page, "change");
  await check(page).press("Enter");
  await expect(sheet(page).getByRole("alert")).toContainText("squadron changed");
  expect(await state(page)).toMatchObject({ started: 0, groups: 1, full: attempts });
  await steer(page, "normal");
  await check(page).press("Enter");
  await expect(preview(page)).toContainText("1 retained");
  await consent(page).check();
  const extra: string[] = [];
  page.on("download", file => extra.push(file.suggestedFilename()));
  // Move the clock without delivering the UI's five-second tick.
  await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_001);
  await page.getByTestId("s15-range-json").evaluate(node => {
    if (!(node instanceof HTMLButtonElement) || node.disabled) throw new Error("Missing download button before the clock tick");
    node.click();
  });
  await expect(sheet(page)).toContainText("This check expired");
  await expect(page.getByTestId("s15-range-csv")).toHaveCount(0);
  expect(extra).toEqual([]);
  await check(page).click();
  await expect(preview(page)).toContainText("1 retained");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s15-read-all")).toHaveText("Retry full history");
  expect(await state(page)).toMatchObject({ started: 2, groups: 3, full: attempts });
  await noAuthority(page);
});

test("incomplete, repeated or mismatched reports never enable exports or reveal a provider's private URL", async ({ page }) => {
  await setup(page);
  await open(page);
  await first(page).fill(start);
  for (const mode of ["error", "throttle", "truncate", "duplicate", "mismatch"] as const) {
    await steer(page, mode);
    await check(page).click();
    await expect(sheet(page).getByRole("alert")).toContainText(mode === "throttle" ? "server is busy" : "Couldn’t verify");
    await expect(sheet(page)).not.toContainText(/private\.invalid|NEVER_EXPORT/);
    await expect(page.getByTestId("s15-range-csv")).toHaveCount(0);
    await expect(page.getByTestId("s15-range-json")).toHaveCount(0);
  }
  expect(await state(page)).toMatchObject({ started: 5, full: 0 });
  await steer(page, "normal");
  await check(page).click();
  await expect(preview(page)).toContainText("3 checked");
  await noAuthority(page);
});

test("cancelling, editing the bounds and closing all ignore a late paired result", async ({ page }) => {
  await setup(page);
  await open(page);
  await first(page).fill(start);
  await steer(page, "pause");
  for (const [i, action] of ["cancel", "edit", "close", "leave"].entries()) {
    await check(page).press("Enter");
    await expect.poll(async () => (await state(page)).held).toBe(true);
    await expect(check(page)).toHaveText("Cancel check");
    if (action === "cancel") {
      await check(page).press("Enter");
      await expect(sheet(page)).toContainText("Check cancelled.");
      await expect(check(page)).toBeFocused();
    } else if (action === "edit") {
      await first(page).fill(highest);
      await expect(first(page)).toBeFocused();
    } else if (action === "close") {
      await page.keyboard.press("Escape");
      await expect(trigger(page)).toBeFocused();
    } else {
      await page.evaluate(() => {
        history.pushState(null, "", "/s/4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf/activity");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect(sheet(page)).toHaveCount(0);
    }
    await expect.poll(async () => (await state(page)).aborted).toBe(i + 1);
    await release(page);
    await expect.poll(async () => (await state(page)).late).toBe(i + 1);
    await expect(preview(page)).toHaveCount(0);
    if (action === "close") {
      await open(page);
      await first(page).fill(start);
    }
  }
  expect(await state(page)).toMatchObject({ started: 4, aborted: 4, late: 4, full: 0 });
});

test("the oldest read governs freshness, and a current group can be renewed once while the range is in flight", async ({ page }) => {
  await setup(page);
  await open(page);
  await first(page).fill(start);
  await steer(page, "pause");
  await page.clock.fastForward(38_000);
  await check(page).click();
  await expect.poll(async () => (await state(page)).held).toBe(true);
  await page.clock.fastForward(27_000);
  await release(page);
  await expect(preview(page)).toContainText("1 retained");
  expect(await state(page)).toMatchObject({ started: 1, groups: 1, full: 0 });
  await check(page).click();
  await expect.poll(async () => (await state(page)).held).toBe(true);
  await page.clock.fastForward(61_001);
  await release(page);
  await expect(sheet(page).getByRole("alert")).toContainText("took over a minute");
  await expect(preview(page)).toHaveCount(0);
  await noAuthority(page);
});
test("a range older than its renewed group and a change of private labels both withdraw export authority", async ({ page }) => {
  await setup(page);
  await open(page);
  await first(page).fill(start);
  await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_001);
  await steer(page, "ahead");
  await check(page).click();
  await expect(sheet(page).getByRole("alert")).toContainText("Couldn’t verify");
  await expect(preview(page)).toHaveCount(0);
  await steer(page, "normal");
  await check(page).click();
  await expect(preview(page)).toContainText("1 retained");
  await consent(page).check();
  await page.evaluate(highest => {
    const key = Object.keys(localStorage).find(k => k.startsWith("opensquadron.activity.labels.v2:"))!;
    localStorage.setItem(key, JSON.stringify({ [highest]: "new label" }));
    dispatchEvent(new StorageEvent("storage", { key }));
  }, highest);
  await expect(sheet(page).getByRole("alert")).toContainText("Activity changed");
  await expect(preview(page)).toHaveCount(0);
  await check(page).click();
  await expect(consent(page)).not.toBeChecked();
  expect((await download(page, "s15-range-json")).text).not.toContain("new label");
  await consent(page).check();
  const { text } = await download(page, "s15-range-json");
  expect(JSON.parse(text).rows[2].label).toBe("new label");
  expect(await state(page)).toMatchObject({ started: 3, groups: 3, full: 0 });
  await noAuthority(page);
});

test("a new interval, a late cancelled read, a failed check and reopening always start with private labels off", async ({ page }) => {
  await setup(page);
  await open(page);
  await first(page).fill(start);
  const ready = async () => {
    await steer(page, "normal");
    await check(page).click();
    await expect(preview(page)).toContainText("1 retained");
    await expect(consent(page)).not.toBeChecked();
    expect((await download(page, "s15-range-json")).text).not.toContain("SUM");
    await consent(page).check();
  };
  await ready();
  await first(page).fill(highest);
  await expect(preview(page)).toHaveCount(0);
  await ready();
  await steer(page, "pause");
  await check(page).click();
  await expect.poll(async () => (await state(page)).held).toBe(true);
  await check(page).click();
  await release(page);
  await expect.poll(async () => (await state(page)).late).toBe(1);
  await expect(preview(page)).toHaveCount(0);
  await ready();
  await steer(page, "error");
  await check(page).click();
  await expect(sheet(page).getByRole("alert")).toBeVisible();
  await expect(consent(page)).toHaveCount(0);
  await ready();
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
  await open(page);
  await first(page).fill(start);
  await ready();
  expect((await state(page)).full).toBe(0);
});

test("refreshing after a threshold change preserves the interval and requires a separate fresh check", async ({ page }) => {
  const { threshold } = await setup(page, false, true);
  await expect(page.getByTestId("s15-refresh")).toHaveCount(0);
  await open(page);
  await first(page).fill(start);
  const files: string[] = [];
  page.on("download", file => files.push(file.suggestedFilename()));
  await check(page).press("Enter");
  await expect(sheet(page).getByRole("alert")).toContainText("refresh the squadron");
  await expect(refresh(page)).toHaveText("Refresh squadron");
  await expectReadable(sheet(page).locator("form"));
  await page.keyboard.press("Tab");
  await expect(refresh(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(sheet(page)).toContainText("Squadron refreshed for this range. Threshold " + threshold);
  await expect(first(page)).toHaveValue(start);
  await expect(last(page)).toHaveValue(highest);
  await expect(check(page)).toBeFocused();
  await expect(preview(page)).toHaveCount(0);
  await expect(page.getByTestId("s15-range-json")).toHaveCount(0);
  await expect(page.getByTestId("s15-range-csv")).toHaveCount(0);
  expect(files).toEqual([]);
  expect(await state(page)).toMatchObject({ started: 1, groups: 1, full: 0 });
  await page.keyboard.press("Enter");
  await expect(preview(page)).toContainText("3 checked · 2 absent");
  await expect(consent(page)).not.toBeChecked();
  const file = JSON.parse((await download(page, "s15-range-json")).text);
  expect(file.scope).toMatchObject({ first_inclusive: start, last_inclusive: highest });
  expect(file.rows[2].label).toBeNull();
  expect(await state(page)).toMatchObject({ started: 2, groups: 1, full: 0 });
  await noAuthority(page);
});

test("a failed, older or cancelled squadron refresh cannot carry over names or revive a paused full scan", async ({ page }) => {
  await setup(page);
  await page.getByTestId("s15-read-all").click();
  await expect(page.getByTestId("s15-ledger")).toContainText("Full exports and rent checks are paused");
  const attempts = (await state(page)).full;
  await open(page);
  await first(page).fill(start);
  await check(page).click();
  await consent(page).check();
  await steer(page, "error");
  await check(page).click();
  await expect(preview(page)).toHaveCount(0);
  for (const mode of ["group-error", "behind", "older-index", "other-key"] as const) {
    await steer(page, mode);
    await refresh(page).click();
    await expect(sheet(page).getByRole("alert")).toContainText(mode === "group-error" ? "Couldn’t refresh" : "too old");
    await expect(sheet(page)).not.toContainText(/private\.invalid|NEVER_EXPORT/);
    await expect(consent(page)).toHaveCount(0);
    await expect(page.getByTestId("s15-range-csv")).toHaveCount(0);
  }
  await steer(page, "hold-group");
  await refresh(page).press("Enter");
  await expect.poll(async () => (await state(page)).held).toBe(true);
  await expect(refresh(page)).toHaveText("Cancel refresh");
  await expect(check(page)).toBeDisabled();
  await refresh(page).press("Enter");
  await expect(sheet(page)).toContainText("Refresh cancelled.");
  await expect(check(page)).toBeFocused();
  await release(page);
  await expect.poll(async () => (await state(page)).late).toBe(1);
  await expect(preview(page)).toHaveCount(0);
  await expect(sheet(page)).not.toContainText("Squadron refreshed");
  await steer(page, "normal");
  await check(page).press("Enter");
  await expect(preview(page)).toContainText("1 retained");
  await expect(consent(page)).not.toBeChecked();
  expect(await state(page)).toMatchObject({ started: 3, groups: 5, aborted: 1, full: attempts });
  await noAuthority(page);
});
