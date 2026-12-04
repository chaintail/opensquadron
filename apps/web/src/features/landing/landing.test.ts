import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureData, FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { httpsUrl, readLinks } from "./links.ts";
import { assetSegments, hedgeTitle, pickHedge, positionRows, priceReading, ruleLine, signerRows, stripState, voterCount } from "./model.ts";

test("links come from configuration and are absent while unset", () => {
  assert.deepEqual(readLinks({}), {});
  assert.deepEqual(readLinks({ VITE_REPO_URL: "", VITE_APK_URL: "  " }), {});
  assert.deepEqual(readLinks({ VITE_REPO_URL: "https://example.org/a/b", VITE_APK_URL: "https://example.org/app.apk", VITE_LANDING_SQUADRON: " abc " }), {
    squadron: "abc",
    repo: "https://example.org/a/b",
    apk: "https://example.org/app.apk",
  });
});

test("only https links are kept", () => {
  assert.equal(httpsUrl("http://example.org"), undefined);
  assert.equal(httpsUrl("javascript:alert(1)"), undefined);
  assert.equal(httpsUrl("/relative"), undefined);
  assert.equal(httpsUrl(7), undefined);
  assert.equal(httpsUrl("https://example.org/x"), "https://example.org/x");
});

test("the hedge is the latest executed one, never a draft", () => {
  const { proposals } = createFixtureData();
  const hedge = pickHedge(proposals);
  assert.equal(hedge?.index, "4");
  assert.equal(stripState(hedge!), "executed");
  assert.equal(hedgeTitle(hedge!), "Open a short SOL-PERP position on Jupiter");
  const noExecuted = proposals.filter((p) => p.status !== "executed");
  assert.equal(pickHedge(noExecuted), undefined, "the only other hedge is a draft");
  assert.equal(pickHedge([]), undefined);
});

test("signers are the voting members and show what each key did", () => {
  const data = createFixtureData();
  const hedge = pickHedge(data.proposals)!;
  const rows = signerRows(data.overview, hedge);
  assert.equal(rows.length, voterCount(data.overview));
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => !r.agent));
  assert.equal(rows.filter((r) => r.approved).length, hedge.approved.length);
  assert.equal(ruleLine(2, 3), "2 of 3 signers approve before anything moves.");
});

test("holdings group by asset, largest first, shares from exact values", () => {
  const { overview } = createFixtureData();
  const segs = assetSegments(overview.balances);
  assert.deepEqual(segs.map((s) => s.label), ["USDC", "SOL"]);
  assert.equal(segs[0]?.value, "15620.029");
  assert.equal(segs[1]?.value, "967.4");
  assert.deepEqual(segs.map((s) => s.share), ["94.2%", "5.8%"]);
  assert.equal(priceReading(overview.balances)?.source, "pyth");
});

test("positions name their venue and the vault that owns them", () => {
  const { snapshot, positions } = createFixtureData();
  const rows = positionRows(snapshot, positions);
  assert.equal(rows.length, positions.length);
  assert.equal(rows[0]?.venue, "Jupiter Perps");
  assert.equal(rows[0]?.side, "Short");
  assert.ok(FIXTURE_MULTISIG.length > 30);
});
