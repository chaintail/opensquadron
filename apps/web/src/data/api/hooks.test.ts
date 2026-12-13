import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient } from "@tanstack/react-query";
import { DATA_HOOK_NAMES } from "@opensquadron/contracts";
import { createFixtureProvider, createFixtureData, FIXTURE_MULTISIG } from "../fixture/index.ts";
import { fixtureParams } from "../fixture/cases.ts";
import { dataQueryOptions } from "./query.ts";
import { useSquadrons } from "./hooks.ts";

test("cache identity covers provider, hook and every contract parameter", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  try {
    const a = createFixtureProvider();
    const changed = createFixtureData();
    changed.snapshot.threshold = 3;
    const b = createFixtureProvider(changed);
    assert.equal((await client.fetchQuery(dataQueryOptions(a, "useSquadron", fixtureParams.useSquadron))).threshold, 2);
    assert.equal((await client.fetchQuery(dataQueryOptions(b, "useSquadron", fixtureParams.useSquadron))).threshold, 3);
    for (const name of DATA_HOOK_NAMES) {
      assert.ok(await client.fetchQuery(dataQueryOptions(a, name, fixtureParams[name])) !== undefined);
    }
    const first = dataQueryOptions(a, "useProposal", { multisig: FIXTURE_MULTISIG, index: "4" });
    const second = dataQueryOptions(a, "useProposal", { multisig: FIXTURE_MULTISIG, index: "5" });
    assert.notDeepEqual(first.queryKey, second.queryKey);
    assert.equal((await client.fetchQuery(first)).index, "4");
    assert.equal((await client.fetchQuery(second)).index, "5");
    const params = { multisig: FIXTURE_MULTISIG, index: "4" };
    const detached = dataQueryOptions(a, "useProposal", params);
    params.index = "5";
    assert.equal((await client.fetchQuery(detached)).index, "4");
  } finally { client.clear(); }
});

test("roster searches require explicit activation and discard cancelled or superseded browser results", async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./roster-check.ts", import.meta.url))],
    bundle: true, write: false, format: "iife", platform: "browser", define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.route("**/*", route => route.abort());
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const mount = async (person: number, source: number, count: number) => {
      await page.evaluate(([person, source]) => window.rosterGate.mount(person!, source!), [person, source]);
      await page.waitForFunction(count => window.rosterGate.calls.length === count &&
        window.rosterGate.roster?.data?.length === 1 && !window.rosterGate.roster.searching, count);
    };
    const advance = async (next = 21) => {
      await page.evaluate(() => { window.rosterGate.roster!.advance(); window.rosterGate.roster!.advance(); });
      await page.waitForFunction(next => window.rosterGate.roster?.progress?.next === next, next);
    };
    await mount(0, 0, 1);
    await advance();
    await page.evaluate(() => window.rosterGate.roster!.cancelSearch());
    await page.waitForFunction(() => !window.rosterGate.roster?.searching);
    await page.evaluate(() => window.rosterGate.finish());
    assert.deepEqual(await page.evaluate(() => window.rosterGate.calls), ["initial", "next"]);
    await advance();
    await page.evaluate(() => window.rosterGate.finish());
    await page.waitForFunction(() => window.rosterGate.roster?.data?.length === 2);
    await advance(41);
    await mount(1, 0, 5);
    await page.evaluate(() => { window.rosterGate.finish(); window.rosterGate.oldAdvance(); });
    await advance();
    await mount(1, 1, 7);
    await page.evaluate(() => { window.rosterGate.finish(); window.rosterGate.oldAdvance(); });
    await page.waitForFunction(() => window.rosterGate.aborted === 3);
    assert.deepEqual(await page.evaluate(() => window.rosterGate.calls),
      ["initial", "next", "next", "next", "initial", "next", "initial"]);
    assert.equal(await page.evaluate(() => window.rosterGate.leaks), 0);
  } finally { await browser.close(); }
});

test("hooks require an explicitly selected data provider", () => {
  function Probe() { useSquadrons(); return null; }
  assert.throws(() => renderToString(createElement(Probe)), /DataProviderRoot/);
});

test("the production API entry bundles without fixtures or server modules", async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
    bundle: true, write: false, format: "esm", platform: "browser", metafile: true,
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent",
  });
  const inputs = Object.keys(bundle.metafile!.inputs);
  assert.ok(inputs.length > 0);
  assert.ok(inputs.every(path => !/[/\\](fixture|fixtures|server)[/\\]/.test(path)));
});

test("all contract hooks mount in React: loading, success, selection, errors, source changes and cancellation", async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./browser-check.ts", import.meta.url))],
    bundle: true, write: false, format: "iife", platform: "browser", define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => route.abort());
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const waitStatus = async (status: string) => page.waitForFunction(({ status, count }) => {
      const states = Object.values(window.web02a.states);
      return states.length === count && states.every(s => s.status === status);
    }, { status, count: DATA_HOOK_NAMES.length });

    await page.evaluate(() => window.web02a.mount("waiting"));
    await waitStatus("pending");
    assert.equal(await page.evaluate(() => window.web02a.calls.waiting), 18);
    await page.evaluate(() => window.web02a.release());
    await waitStatus("success");
    const loaded = await page.evaluate(() => window.web02a.states);
    assert.equal(Object.keys(loaded).length, DATA_HOOK_NAMES.length);
    assert.deepEqual(loaded.useProposals!.data, createFixtureData().proposals);
    assert.deepEqual(loaded.useSquadron!.data, createFixtureData().snapshot);
    assert.deepEqual(loaded.usePositions!.data, createFixtureData().positions);
    assert.deepEqual(loaded.useSettlement!.data, createFixtureData().settlements["4"]);
    assert.ok((loaded.useProposal!.data as { executeCheck: { reason: string } }).executeCheck.reason === "locked");

    await page.evaluate(() => window.web02a.mount("fixture", {}, false));
    await waitStatus("pending");
    assert.equal(await page.evaluate(() => window.web02a.calls.fixture), 0);
    assert.ok(await page.evaluate(() => Object.values(window.web02a.states).every(s => s.fetchStatus === "idle")));
    await page.evaluate(() => window.web02a.mount("fixture"));
    await waitStatus("success");

    await page.evaluate(multisig => window.web02a.mount("fixture", { useProposal: { multisig, index: "7" }, useBalances: { multisig, vaultIndex: 1 } }), FIXTURE_MULTISIG);
    await waitStatus("success");
    assert.equal(await page.evaluate(() => (window.web02a.states.useProposal!.data as { index: string }).index), "7");
    assert.ok(await page.evaluate(() => (window.web02a.states.useBalances!.data as { vaultIndex: number }[]).every(b => b.vaultIndex === 1)));

    await page.evaluate(() => window.web02a.mount("changed"));
    await waitStatus("success");
    assert.equal(await page.evaluate(() => (window.web02a.states.useSquadron!.data as { threshold: number }).threshold), 3);
    assert.equal(await page.evaluate(() => (window.web02a.states.useProposals!.data as { read: { match: boolean } }[])[0]!.read.match), false);
    await page.evaluate(() => window.web02a.mount("failing"));
    await waitStatus("error");
    assert.ok(await page.evaluate(() => Object.values(window.web02a.states).every(s => s.error === "Read source unavailable" && s.data === undefined)));
    await page.evaluate(() => window.web02a.mount("fixture"));
    await waitStatus("success");
    assert.equal(await page.evaluate(() => (window.web02a.states.useSquadron!.data as { threshold: number }).threshold), 2);
    assert.deepEqual(errors, []);

    // A new page provides a fresh, unreleased source for cancellation.
    await page.close();
    const cancelPage = await browser.newPage();
    await cancelPage.route("**/*", route => route.abort());
    await cancelPage.setContent('<div id="root"></div>');
    await cancelPage.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await cancelPage.evaluate(() => window.web02a.mount("waiting"));
    await cancelPage.waitForFunction(() => window.web02a.calls.waiting === 18);
    await cancelPage.evaluate(() => window.web02a.mount("fixture"));
    await cancelPage.waitForFunction(() => window.web02a.aborted === 18);
    assert.equal(await cancelPage.evaluate(() => window.web02a.aborted), 18);

    // One-shot reads have no query client, do not auto-fetch, and cannot
    // carry a pending request or callable reference across sources.
    const range = await browser.newPage();
    await range.route("**/*", route => route.abort());
    await range.setContent('<div id="root"></div>');
    await range.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const mount = async (kind: "fixture" | "waiting" | "changed" | "failing", renders: number) => {
      await range.evaluate(k => window.web02a.mountRange(k), kind);
      await range.waitForFunction(n => window.web02a.renders === n, renders);
    };
    const input = { multisig: FIXTURE_MULTISIG, from: "1", to: "1", highest: "1" };
    const read = () => range.evaluate(p => window.web02a.range!(p, new AbortController().signal)
      .catch(error => error.name), input);
    await mount("fixture", 1);
    await mount("fixture", 2);
    assert.equal(await range.evaluate(() => window.web02a.versions), 1);
    assert.equal(await range.evaluate(() => window.web02a.calls.fixture), 0);
    assert.deepEqual(await read(), []);
    assert.deepEqual(await read(), []);
    assert.equal(await range.evaluate(() => window.web02a.calls.fixture), 2);
    const group = () => range.evaluate(ms => window.web02a.group!(ms, new AbortController().signal)
      .then(value => value.threshold).catch(error => error.name), FIXTURE_MULTISIG);
    assert.equal(await group(), 2);
    assert.equal(await range.evaluate(() => window.web02a.calls.fixture), 3);
    await mount("waiting", 3);
    const pending = read();
    const pendingGroup = group();
    await range.waitForFunction(() => window.web02a.calls.waiting === 2);
    await mount("changed", 4);
    assert.equal(await pending, "AbortError");
    assert.equal(await pendingGroup, "AbortError");
    assert.equal(await range.evaluate(() => window.web02a.aborted), 2);
    assert.equal(await range.evaluate(p => window.web02a.previous!(p, new AbortController().signal)
      .catch(error => error.name), input), "AbortError");
    assert.equal(await range.evaluate(() => window.web02a.calls.waiting), 2);
    assert.equal(await group(), 3);
    assert.deepEqual(await read(), []);
    assert.equal(await range.evaluate(() => window.web02a.versions), 3);
    await mount("failing", 5);
    assert.equal(await read(), "Error");
    assert.equal(await range.evaluate(() => window.web02a.calls.failing), 1);
  } finally { await browser.close(); }
});
