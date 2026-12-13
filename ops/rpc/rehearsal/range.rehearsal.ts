/** Signed-out Activity against the real queue and two deterministic RPC legs.
 * No date override, seeded window, simulated wait or broad archive fallback. */
import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import { multisig } from "./capacityLedger.ts";
import { origin } from "./capacityProxy.ts";
import { expect, home, paused, rehearsal, type Visit } from "./desktop.ts";

const end = 3650, missing = 3645;
const label = "Study ledger note";
const filter = "private search text";
const sheet = (page: Page) => page.getByRole("dialog", { name: "Export a range" });
const trigger = (page: Page) => page.getByTestId("s15-range-open");
const preview = (page: Page) => page.getByTestId("s15-range-preview");
const check = (page: Page) => page.getByTestId("s15-range-check");
const optIn = (page: Page) => page.getByTestId("s15-range-labels");

function reset({ site }: Visit) {
  for (const leg of Object.values(site.seen)) {
    leg.proposals.clear();
    leg.transactions.clear();
  }
}

async function independent(page: Page) {
  await paused(page);
  await expect(page.getByTestId("s15-ledger")).toContainText("Full exports and rent checks need the full history.");
  await expect(page.getByTestId("s15-read-all")).toBeEnabled();
  await expect(page.getByTestId("s15-export-payments")).toHaveCount(0);
}

async function select(page: Page, first: number, last: number) {
  await page.getByTestId("s15-range-from").fill(String(first));
  await page.getByTestId("s15-range-to").fill(String(last));
  await expect(check(page)).toBeEnabled();
  await noFile(page);
}

async function noFile(page: Page) {
  for (const ext of ["csv", "json"]) await expect(page.getByTestId("s15-range-" + ext)).toHaveCount(0);
  await expect(optIn(page)).toHaveCount(0);
}

async function open(visit: Visit, first: number, hole = false) {
  const { page, record, site } = visit;
  assert.equal(origin, "http://127.0.0.1:5819");
  if (hole) site.ledger.closeProposal(missing);
  await page.addInitScript(({ multisig, origin, end, label }) => {
    if (location.origin === origin) localStorage.setItem(
      "opensquadron.activity.labels.v2:mainnet-beta:none:local:" + multisig,
      JSON.stringify({ [end]: label, "3700": label }),
    );
  }, { multisig, origin, end, label });
  const start = performance.now();
  await page.goto(home + "/activity");
  const latest = page.getByTestId("s15-row-3700");
  await expect(latest).toContainText(label);
  await expect(page.getByTestId("s15-row-" + end)).toHaveCount(0);
  await independent(page);
  await record("firstPage", start);
  for (const leg of Object.values(site.seen)) {
    assert.ok(leg.transactions.has(3700) && !leg.transactions.has(end));
    assert.ok(!leg.proposals.has(end));
  }

  const edited = performance.now();
  await page.getByTestId("s15-find").click();
  await page.getByTestId("s15-search").fill(filter);
  await expect(page.getByTestId("s15-empty-filtered")).toBeVisible();
  await trigger(page).click();
  await expect(sheet(page)).toContainText("All vaults · No filters");
  await expect(page.getByTestId("s15-range-from")).toHaveValue("3202");
  await expect(page.getByTestId("s15-range-to")).toHaveValue("3701");
  await select(page, first, end);
  await record("edit", edited);
}

async function verify(visit: Visit, phase: string, first: number, last = end, hole = false) {
  const { page, record, site } = visit;
  const count = last - first + 1;
  const headers = Array.from({ length: count }, (_, n) => first + n);
  const payloads = headers.filter(i => !hole || i !== missing);
  reset(visit);
  const start = performance.now();
  await check(page).click();
  await expect(preview(page)).toContainText(`${count} checked · ${count - payloads.length} absent`, { timeout: 65_000 });
  await expect(preview(page)).toContainText(`${payloads.length} retained · ${payloads.length} fully executed`);
  await expect(page.getByTestId("s15-range-json")).toBeEnabled();
  await expect(page.getByTestId("s15-range-csv")).toBeEnabled();
  await expect(optIn(page)).not.toBeChecked();
  await record(phase, start);
  for (const leg of Object.values(site.seen)) {
    assert.deepEqual(leg.proposals, new Set(headers));
    assert.deepEqual(leg.transactions, new Set(payloads));
  }
  await independent(page);
}

async function readFile(page: Page, ext: "json" | "csv", first: number, last: number) {
  const pending = page.waitForEvent("download");
  await page.getByTestId("s15-range-" + ext).click();
  const file = await pending;
  assert.equal(file.suggestedFilename(), `opensquadron-activity-mainnet-beta-${multisig}-range-${first}-${last}.${ext}`);
  const parts: Buffer[] = [];
  for await (const part of await file.createReadStream()) parts.push(part as Buffer);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
  for (const term of [label, filter, "127.0.0.1", "publicnode.com"]) assert.ok(!text.includes(term));
  return text;
}

async function files(visit: Visit, first: number, last = end, hole = false) {
  const { page, record, site } = visit;
  const start = performance.now();
  const { rows, scope } = JSON.parse(await readFile(page, "json", first, last));
  const csv = await readFile(page, "csv", first, last);
  const lines = csv.trimEnd().split("\r\n");
  const column = lines.shift()!.split(",");
  const count = last - first + 1, retained = count - Number(hole);
  assert.deepEqual([scope.network, scope.multisig, scope.first_inclusive, scope.last_inclusive, scope.highest,
    scope.indexes_checked, scope.retained_proposals, scope.absent_accounts, scope.executed_proposals, scope.vaults, scope.filters],
    ["mainnet-beta", multisig, String(first), String(last), "3701", count, retained, count - retained, retained, "all", "none"]);
  assert.equal(rows.length, count);
  assert.equal(lines.length, count);
  for (let i = 0; i < count; i++) {
    const row = rows[i], index = first + i;
    const absent = hole && index === missing;
    assert.equal(row.proposal, String(index));
    assert.equal(row.label, null);
    assert.equal(row.account, absent ? "absent" : "retained");
    assert.equal(row.status, absent ? null : "executed");
    assert.equal(row.amount, absent ? null : "9007199.254740993");
    const payments = row.transfer_instructions;
    assert.equal(payments.length, absent ? 0 : 1);
    if (!absent) {
      assert.equal(payments[0].raw_amount, "9007199254740993");
      assert.equal(payments[0].from, site.ledger.vaultAddress);
      assert.equal(payments[0].to, "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A");
    } else assert.equal(row.executed_at, null);
    // Bounded metadata columns precede any title or quoted instruction list.
    const cells = lines[i]!.split(",", column.indexOf("account") + 1);
    for (const [key, value] of Object.entries({ first_inclusive: first, last_inclusive: last, proposal: index, account: row.account }))
      assert.equal(cells[column.indexOf(key)], String(value));
    assert.equal(lines[i]!.includes("9007199254740993"), !absent);
  }
  await record(retained ? "files" : "emptyFile", start);
}

async function close(page: Page) {
  await page.keyboard.press("Escape");
  await expect(trigger(page)).toBeFocused();
  const search = page.getByTestId("s15-search");
  await expect(search).toHaveValue(filter);
  await search.press("Escape");
  await expect(page.getByTestId("s15-row-3700")).toContainText(label);
  await expect(page.getByTestId("s15-row-" + end)).toHaveCount(0);
  await independent(page);
}

for (const [scenario, count, phase] of [
  ["rangeOne", 1, "one"], ["rangeTen", 10, "ten"], ["rangeMax", 500, "fiveHundred"],
] as const) rehearsal(scenario, 3701, async visit => {
  const first = end - count + 1;
  const hole = count === 10;
  await open(visit, first, hole);
  await verify(visit, phase, first, end, hole);
  await files(visit, first, end, hole);
  if (hole) {
    // A second request on this tab checks absence independently, including
    // the final unchanged group. A previously verified gap is not reused.
    const started = performance.now();
    await select(visit.page, missing, missing);
    await visit.record("selectAbsent", started);
    await verify(visit, "absent", missing, missing, true);
    await expect(preview(visit.page)).toContainText("Their past activity is unknown");
    await files(visit, missing, missing, true);
  }
  await close(visit.page);
});

rehearsal("rangeRecovery", 3701, async visit => {
  const { page, site, record } = visit;
  const first = end - 59;
  let downloads = 0;
  page.on("download", () => downloads++);
  await open(visit, first);
  for (const phase of ["cancelled", "disagreement", "threshold"] as const) {
    // Stop one payload response only after both index legs have run. Any
    // following checks must tolerate the late, superseded answer safely.
    reset(visit);
    const wait = site.holdStrictRead("secondary", end);
    const start = performance.now();
    try {
      await check(page).click();
      await expect.poll(wait.waiting).toBe(true);
      for (const leg of Object.values(site.seen)) assert.equal(leg.proposals.size, 60);
      await noFile(page);
      if (phase === "cancelled") {
        await expect(check(page)).toHaveText("Cancel check");
        await check(page).click();
        await expect(sheet(page)).toContainText("Check cancelled.");
      } else if (phase === "disagreement") site.mode("disagree");
      else site.ledger.changeGroupThreshold();
    } finally { wait.release(); }
    if (phase !== "cancelled") await expect(sheet(page).getByRole("alert")).toBeVisible();
    await record(phase, start);
    await noFile(page);
    await independent(page);
    assert.equal(downloads, 0);
    if (phase === "disagreement") {
      assert.ok(site.unequalReplies() > 0);
      site.mode("none");
      await verify(visit, "recovered", first);
      await optIn(page).check();
    }
  }
  const start = performance.now();
  const refresh = page.getByTestId("s15-range-refresh");
  await expect(refresh).toHaveText("Refresh squadron");
  await refresh.press("Enter");
  await expect(sheet(page)).toContainText("Threshold 1 · Latest #3701");
  await expect(page.getByTestId("s15-range-from")).toHaveValue(String(first));
  await expect(page.getByTestId("s15-range-to")).toHaveValue(String(end));
  await expect(check(page)).toBeFocused();
  await noFile(page);
  await independent(page);
  assert.equal(downloads, 0);
  await record("refresh", start);
  await verify(visit, "rechecked", first);
  await files(visit, first);
  assert.equal(downloads, 2);
  await close(page);
});

rehearsal("rangeExpiry", 3701, async visit => {
  const { page, record } = visit;
  await open(visit, end);
  await verify(visit, "one", end);
  const start = performance.now();
  await optIn(page).check();
  await expect(preview(page).getByRole("status")).toContainText("This check expired", { timeout: 75_000 });
  await noFile(page);
  await independent(page);
  await record("expired", start);
  await verify(visit, "renewed", end);
  await files(visit, end);
  await close(page);
});
