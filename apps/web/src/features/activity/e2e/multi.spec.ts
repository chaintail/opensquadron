import { expect, test, type Page } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { btc, group, rows, sol } from "../fixture/composite.ts";
import { download, parseCsv } from "./download.ts";

const secret = "\t=PRIVATE_NOTE";
const withheld = /PRIVATE_|Operations|FORGED|deadbeef|private-url/;
const byId = (page: Page, id: string) => page.getByTestId("s15-" + id);
const pair = [
  { position: "1", kind: "perp.open", market: "SOL", venue: "jupiter", side: "short", account: sol.account,
    notional_usd: "14.97", collateral: { amount: "5", raw_amount: "5000000", asset: "USDC", mint: sol.collateral.asset.mint } },
  { position: "2", kind: "perp.open", market: "BTC", venue: "jupiter", side: "short", account: btc.account,
    notional_usd: "17.123456", collateral: { amount: "7.000001", raw_amount: "7000001", asset: "USDC", mint: btc.collateral.asset.mint } },
];

/** Synthetic decoded rows at the provider boundary. The production rehearsal
 * tests independent venue decoding separately. No write provider or wallet. */
async function start(page: Page) {
  await page.context().route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await page.clock.install({ time: 1_796_385_604_000 });
  await page.addInitScript(({ group, rows, secret }) => {
    const actor = group.members[0]!.key;
    localStorage.setItem("opensquadron.watch.v1", actor);
    localStorage.setItem(["opensquadron.activity.labels.v2", "mainnet-beta", "watch", actor, group.multisig].join(":"),
      JSON.stringify({ "599": secret }));
    Object.assign(window, { group, rows });
  }, { group, rows, secret });
  await page.route("**/features/activity/devStack.ts*", route => route.fulfill({
    contentType: "text/javascript",
    body: `import { createLocalStack as local } from "/src/features/activity/fixture/local.ts";
      export function createLocalStack() {
        const { port, provider } = local();
        return { port, provider: { async read(name, params, ctx) {
          const { group, rows } = window;
          if (name === "useSquadron") return group;
          if (name !== "useProposals") return provider.read(name, params, ctx);
          if (ctx.history) {
            if (ctx.history.beforeIndex === null) { ctx.history.report("600", false); return rows.slice(0, 1); }
            ctx.history.report(null, true);
            return rows.slice(1);
          }
          if (!ctx.archiveRange) return rows;
          const { from, to, highest, report } = ctx.archiveRange;
          const kept = rows.filter(p => BigInt(from) <= BigInt(p.index) && BigInt(p.index) <= BigInt(to));
          report({ from, to, highest, checked: Number(BigInt(to) - BigInt(from) + 1n), multisig: group.multisig,
            retained: kept.map(p => p.index), endpoints: rows[0].read.endpoints });
          return kept;
        }}};
      }`,
  }));
  await page.goto("/s/" + group.multisig + "/activity");
  await expect(byId(page, "earlier")).toBeVisible({ timeout: 30_000 });
}

test("find the older second market and export both legs without a settlement claim or a private label", async ({ page }, info) => {
  await start(page);
  await expect(byId(page, "row-599")).toHaveCount(0);
  await expect(byId(page, "export-csv")).toBeDisabled();
  await byId(page, "earlier").click();
  await expect(byId(page, "export-csv")).toBeEnabled();
  await expect(byId(page, "row-600-basis")).toHaveText("Collateral");
  await expect(byId(page, "row-599-title")).toHaveText("2 position orders");
  await expect(byId(page, "row-599-amount")).toHaveText("See details");
  await expect(byId(page, "row-599-usd")).toHaveCount(0);
  await expect(byId(page, "row-599-signature")).toHaveCount(0);
  await expect(byId(page, "row-598")).toHaveCount(0);
  const trigger = byId(page, "row-599-details").locator("summary");
  await expect(trigger).toHaveAccessibleName("View actions for proposal #599");
  if (info.project.name === "phone") await trigger.tap();
  else { await trigger.focus(); await page.keyboard.press("Enter"); }
  const lines = byId(page, "row-599-details").getByRole("listitem");
  await expect(lines).toHaveCount(2);
  for (const [i, entry] of pair.entries()) {
    const item = lines.nth(i);
    await expect(item).toContainText("Open short · " + entry.market + " · Jupiter Perps");
    await expect(item).toContainText(entry.notional_usd + " USD notional");
    await expect(item).toContainText("Collateral " + entry.collateral.amount + " USDC");
    await expect(item).toContainText(entry.account);
    await expect(item).toContainText(entry.collateral.mint);
  }
  await expectReadable(byId(page, "row-599-details"));
  await byId(page, "row-597-details").locator("summary").click();
  await expect(byId(page, "row-597-details")).toContainText("Effects unknown");
  await expect(byId(page, "row-597-details")).not.toContainText("deadbeef");
  await expectReadable(byId(page, "row-597-details"));
  await byId(page, "kind-send").click();
  await expect(byId(page, "row-597")).toBeVisible();
  await expect(byId(page, "row-599")).toHaveCount(0);
  await byId(page, "kind-hedge").click();
  await byId(page, "find").click();
  await byId(page, "search").fill("17.123456");
  await expect(byId(page, "row-599")).toBeVisible();
  await expect(byId(page, "row-600")).toHaveCount(0);
  await expect(byId(page, "row-597")).toBeVisible();
  const csv = (await download(page, "s15-export-csv")).text;
  const json = (await download(page, "s15-export-json")).text;
  expect(csv + json).not.toMatch(withheld);
  const [columns, ...linesCSV] = parseCsv(csv);
  const file = JSON.parse(json);
  expect(file.columns).toEqual(columns);
  expect(columns!.at(-1)).toBe("action_details");
  expect(file.rows.map((r: { proposal: string }) => r.proposal)).toEqual(["597", "599"]);
  expect(linesCSV).toEqual(file.rows.map((r: Record<string, string | null>) => file.columns.map((field: string) => r[field] ?? "")));
  expect(file.rows[1]).toMatchObject({ amount: null, asset: null, usd: null, usd_price_at: null, fill_signature: null, label: null });
  expect(JSON.parse(file.rows[1].action_details)).toMatchObject(pair);
  expect(file.payments).toMatchObject([{ proposal: "597", raw_amount: "9007199254740993" }]);
  await byId(page, "export-labels").check();
  const named = parseCsv((await download(page, "s15-export-csv")).text);
  expect(named[2]![columns!.indexOf("label")]).toBe("'=PRIVATE_NOTE"); // Local labels normalize whitespace before CSV escaping.
  await byId(page, "search").fill("BTC");
  await expect(byId(page, "export-labels")).not.toBeChecked();
  await page.clock.fastForward(65_000);
  await expect(byId(page, "export-csv")).toBeDisabled();
  await expect(byId(page, "export-labels")).toBeDisabled();
});

test("the range report preserves exact action order, abstains on active or missing rows and expires", async ({ page }) => {
  await start(page);
  await byId(page, "range-open").click();
  await byId(page, "range-from").fill("596");
  await byId(page, "range-check").click();
  await expect(byId(page, "range-preview")).toContainText("5 checked · 1 absent");
  await expect(byId(page, "range-preview")).toContainText("ordered action details");
  const rawJSON = (await download(page, "s15-range-json")).text;
  const rawCSV = (await download(page, "s15-range-csv")).text;
  expect(rawCSV + rawJSON).not.toMatch(withheld);
  const records = JSON.parse(rawJSON).rows;
  const [header, ...csv] = parseCsv(rawCSV);
  expect(records.map((r: { proposal: string }) => r.proposal)).toEqual(["596", "597", "598", "599", "600"]);
  expect(records[0]).toMatchObject({ account: "absent", action_details: null });
  expect(records[1].transfer_instructions[0].raw_amount).toBe("9007199254740993");
  expect(records[2]).toMatchObject({ status: "active", executed_at: null, action_details: null });
  expect(records[3]).toMatchObject({ status: "executed", action_details: pair, asset: null, quantity_basis: null, amount: null });
  expect(records[4]).toMatchObject({ asset: "USDC", quantity_basis: "collateral", amount: "5", action_details: null });
  expect(csv).toHaveLength(5);
  for (const [i, line] of csv.entries()) {
    expect(line[header!.indexOf("proposal")]).toBe(records[i].proposal);
    const details = line[header!.indexOf("action_details")];
    expect(details ? JSON.parse(details) : null).toEqual(records[i].action_details);
  }
  await page.clock.fastForward(65_000);
  await expect(byId(page, "range-json")).toHaveCount(0);
  await expect(byId(page, "range-csv")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(byId(page, "export-csv")).toBeDisabled();
});
