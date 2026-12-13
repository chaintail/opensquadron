/**
 * One isolated public desktop per case, served from a caller-pinned release.
 * Requires the repository root as cwd. No live provider or local wallet.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const regular = (path: string) => {
  assert.ok(lstatSync(path).isFile() && realpathSync(path) === resolve(path), "Expected a regular local file");
  return readFileSync(path);
};

export function verifyRelease(dir: string, pin: string) {
  assert.match(pin, /^[a-f0-9]{64}$/);
  const manifest = regular(join(dir, "SHA256SUMS"));
  assert.equal(sha(manifest), pin, "Release pin mismatch");
  const www = resolve(dir, "www");
  const expected = new Map<string, string>();
  for (const line of manifest.toString("utf8").trimEnd().split("\n")) {
    const m = /^([a-f0-9]{64})  (?:\.\/)?(?:www\/)?([^\r\n\\]+)$/.exec(line);
    assert.ok(m, "Invalid manifest entry");
    const name = m[2]!;
    assert.ok(!expected.has(name) && name.split("/").every(x => x && x !== "." && x !== ".."), "Duplicate or unsafe path");
    expected.set(name, m[1]!);
  }
  assert.ok(expected.has("index.html"), "Missing release entry");
  const count = expected.size;
  function check(folder: string) {
    const base = resolve(www, folder);
    assert.ok(lstatSync(base).isDirectory() && realpathSync(base) === base, "Unexpected release directory");
    for (const item of readdirSync(base, { withFileTypes: true })) {
      const name = folder + item.name;
      if (item.isDirectory()) check(name + "/");
      else {
        assert.ok(item.isFile() && expected.has(name), "Unlisted entry or link");
        assert.equal(sha(regular(join(www, name))), expected.get(name), "Release file changed");
        expected.delete(name);
      }
    }
  }
  check("");
  assert.equal(expected.size, 0, "Incomplete release");
  return { count, www };
}

const suites = {
  "journey-8": ["overview", "inbox", "history", "verified"],
  "journey-1001": ["overview", "inbox", "history", "activity", "verified", "reopened", "limited", "rechecked"],
  "blocked-8": ["withheld", "updated"],
  "busy-8": ["withheld", "updated"],
  "disagree-8": ["withheld", "updated"],
  "fallback-8": ["fallback"],
  "keyless-8": ["prices"],
  "temporary-8": ["prices"],
  "delayed-8": ["prices"],
  "lag-8": ["behind", "aligned"],
  "stop-1001": ["firstPage", "stopped", "restarted"],
  "restart-1001": ["opened", "idleRead", "refused", "retried", "interrupted", "returned", "resumed"],
  "revisit-1001": ["direct", "initial", "recent", "reused", "reloaded", "reread", "later", "laterRead",
    "explicit", "changed", "changedRead", "expired", "expiredRead", "group", "groupRead"],
  "noindex-1001": ["unindexed", "earlier"],
  "control-8": ["sharing", "expired", "queued", "seeded", "reset"],
};
const archives = {
  "archive-3201": ["firstPage", "verified"],
  "archive-3701": ["firstPage", "limited", "renewed"],
  "archive-1001": ["firstPage", "stopped", "expired", "refreshed"],
};
const ranges = {
  "rangeOne-3701": ["firstPage", "edit", "one", "files"],
  "rangeTen-3701": ["firstPage", "edit", "ten", "files", "selectAbsent", "absent", "emptyFile"],
  "rangeMax-3701": ["firstPage", "edit", "fiveHundred", "files"],
  "rangeRecovery-3701": ["firstPage", "edit", "cancelled", "disagreement", "recovered", "threshold", "refresh", "rechecked", "files"],
  "rangeExpiry-3701": ["firstPage", "edit", "one", "expired", "renewed", "files"],
  "archive-3701": archives["archive-3701"],
};
const methods = new Set(["getAccountInfo", "getBalance", "getMultipleAccounts", "getProgramAccounts", "getTokenAccountsByOwner"]);
const counts = [
  "ms", "primary", "projections", "replies", "publicLimit", "proxyLimit", "busy", "unavailable",
  "auxiliary", "auxiliaryLimited", "marketPrices", "marketComposite", "marketHistory", "agentLookups",
  "historyAbsent", "historyUnavailable", "historyBusy", "historyOk", "historyRetryMs",
  "retrySeconds", "queueMs", "forwarded", "blocked", "throttled", "fallback", "peak", "listings",
  "proposals", "transactions", "secondaryProposals", "secondaryTransactions", "primaryKeys", "secondary",
  "secondaryKeys", "secondaryDenied", "lagged", "prices", "faults",
] as const;
export type Phase = Record<typeof counts[number], number> & { phase: string; methods: Record<string, number> };
const count = (x: number) => Number.isSafeInteger(x) && x >= 0 && x <= 1_000_000;
const keys = (o: object, expected: string[]) => assert.deepEqual(Object.keys(o).sort(), expected.sort());

/** Reject missing or unrecognized data. Every observed RPC here carries one read item. */
export function summarize(rows: Phase[]) {
  assert.ok(rows.length > 0);
  let rpc = 0, rest = 0, accepted = 0, withheld = 0, upstream = 0, denied = 0, secondary = 0;
  let ms = 0;
  for (const r of rows) {
    keys(r, [...counts, "phase", "methods"]);
    assert.ok(counts.every(k => count(r[k])) && r.ms >= ms);
    ms = r.ms;
    assert.ok(Object.entries(r.methods).every(([k, n]) => methods.has(k) && count(n)));
    assert.equal(Object.values(r.methods).reduce((a, b) => a + b, 0), r.primary);
    assert.equal(r.primary, r.replies + r.publicLimit + r.proxyLimit + r.busy + r.unavailable);
    assert.equal(r.auxiliary, r.agentLookups + r.marketPrices + r.marketComposite + r.marketHistory);
    assert.equal(r.auxiliaryLimited + r.secondaryDenied + r.faults, 0);
    assert.equal(r.marketHistory, r.historyAbsent + r.historyUnavailable + r.historyBusy + r.historyOk);
    assert.ok(!r.historyBusy || r.historyRetryMs >= 2_000);
    assert.ok(r.lagged <= r.secondary);
    assert.ok(r.primaryKeys <= 100 && r.secondaryKeys <= 10 && r.forwarded <= r.replies);
    assert.ok(r.projections <= r.primary && r.peak <= r.primary && r.replies - r.forwarded <= r.projections);
    assert.ok(r.queueMs <= r.primary * 6_000);
    assert.ok(!(r.publicLimit + r.proxyLimit + r.busy) || r.retrySeconds > 0);
    rpc += r.primary;
    rest += r.auxiliary;
    accepted += r.replies;
    withheld += r.publicLimit + r.proxyLimit + r.busy + r.unavailable;
    upstream += r.forwarded;
    denied += r.blocked + r.throttled;
    secondary += r.secondary;
  }
  return { http: rpc + rest, rpc, rest, accepted, withheld, upstream, denied, shared: accepted - upstream, secondary };
}

/** The first page and any explicit Activity refresh have separate charges.
 * Missing headers are checked, while their payloads cannot be requested. */
export function rangeSummary(rows: Phase[], timings: Record<string, number>) {
  keys(timings, rows.map(r => r.phase));
  assert.equal(summarize(rows).withheld, 0);
  const checks: Record<string, [number, number]> = {
    one: [1, 1], ten: [10, 9], fiveHundred: [500, 500], absent: [1, 0],
    recovered: [60, 60], rechecked: [60, 60], renewed: [1, 1],
  };
  return Object.fromEntries(rows.map((r, i) => {
    const totals = summarize([r]);
    const ms = timings[r.phase]!;
    const span = r.ms - (rows[i - 1]?.ms ?? 0);
    assert.ok(count(ms) && ms <= span + 1, "Inconsistent monotonic timing");
    if (["edit", "files", "selectAbsent", "emptyFile", "expired"].includes(r.phase)) {
      assert.equal(totals.http + totals.upstream + totals.secondary + r.prices, 0);
    }
    if (r.phase === "expired") assert.ok(r.ms >= 60_000);
    if (r.phase !== "firstPage") assert.equal(r.listings, 0);
    if (r.phase === "refresh") {
      assert.ok(totals.upstream && totals.secondary && !r.projections);
      assert.equal(r.proposals + r.transactions + r.secondaryProposals + r.secondaryTransactions, 0);
    }
    const expected = checks[r.phase];
    if (expected) {
      const [headers, payloads] = expected;
      assert.deepEqual([r.proposals, r.transactions, r.secondaryProposals, r.secondaryTransactions],
        [headers, payloads, headers, payloads]);
      assert.ok(totals.upstream && totals.secondary && !totals.shared && !r.projections);
    }
    return [r.phase, { ms, elapsedMs: r.ms, ...totals }];
  }));
}

export function report(dir: string, pin: string, files: number, profile: "capacity" | "archive" | "range" = "capacity") {
  const results: Record<string, object> = {};
  const hashes: Record<string, string> = {};
  const plan = profile === "archive" ? archives : profile === "range" ? ranges : suites;
  for (const [key, phases] of Object.entries(plan)) {
    const bytes = regular(join(dir, key + ".json"));
    const data = JSON.parse(bytes.toString("utf8"));
    const bounded = key.startsWith("range");
    keys(data, ["version", "scenario", "size", "pin", "rateLimitMax", "rateLimitWindowMs", "phases", ...(bounded ? ["timings"] : [])]);
    const [scenario, size] = key.split("-");
    assert.ok(data.version === 1 && data.pin === pin && data.scenario === scenario && data.size === Number(size));
    assert.ok(data.rateLimitMax === 120 && data.rateLimitWindowMs === 60_000);
    const rows: Phase[] = data.phases;
    assert.deepEqual(rows.map(r => r.phase), phases);
    const total = summarize(rows);
    if (bounded) {
      results[key] = rangeSummary(rows, data.timings);
    } else if (scenario === "archive") {
      const last = rows.at(-1)!;
      assert.equal(total.withheld, data.size === 3701 ? 1 : 0);
      if (data.size === 3201) {
        assert.ok(total.http <= data.rateLimitMax && last.ms < data.rateLimitWindowMs);
      } else {
        const [first, middle, third] = rows as [Phase, Phase, Phase];
        assert.ok(last.ms >= data.rateLimitWindowMs);
        if (data.size === 3701) {
          assert.equal(middle.publicLimit, 1);
          assert.equal(summarize([first, middle]).http, data.rateLimitMax + 1);
          assert.equal(last.methods.getProgramAccounts, 1);
          assert.ok(last.replies <= data.rateLimitMax);
        } else {
          assert.ok(middle.secondaryTransactions > 0 && middle.secondaryTransactions < data.size);
          assert.ok(third.ms - middle.ms > data.rateLimitWindowMs);
        }
        assert.deepEqual([last.proposals, last.transactions, last.secondaryProposals, last.secondaryTransactions], Array(4).fill(data.size));
      }
      results[key] = Object.fromEntries(rows.map(r => [r.phase, { ms: r.ms, retrySeconds: r.retrySeconds, ...summarize([r]) }]));
    } else if (scenario === "journey") {
      const first = rows.slice(0, phases.indexOf("verified") + 1);
      const visit = summarize(first);
      // One 100-key primary read can split into ten 10-key secondary requests.
      assert.ok(!visit.withheld && visit.http <= data.rateLimitMax && visit.secondary <= visit.rpc * 10);
      const remaining = data.rateLimitMax - visit.http;
      if (data.size === 1001) {
        const [reopened, limited, rechecked] = rows.slice(-3) as [Phase, Phase, Phase];
        assert.ok(limited.publicLimit > 0 && !limited.proxyLimit && limited.ms < data.rateLimitWindowMs);
        assert.equal(summarize([reopened, limited]).http - limited.publicLimit, remaining);
        assert.ok(rechecked.ms >= data.rateLimitWindowMs && rechecked.replies === rechecked.primary);
        for (const row of [first.at(-1)!, rechecked]) {
          assert.deepEqual([row.proposals, row.transactions, row.secondaryProposals, row.secondaryTransactions], Array(4).fill(data.size));
        }
        results[key] = { visit, remaining, refresh: summarize([reopened, limited]), publicLimit: limited.publicLimit, recovery: summarize([rechecked]) };
      } else results[key] = { visit, remaining };
    } else if (scenario === "revisit") {
      const window = summarize(rows.slice(0, 6));
      assert.ok(window.http <= data.rateLimitMax && !total.withheld && rows[5]!.ms < data.rateLimitWindowMs);
      for (const i of [3, 7]) {
        const r = rows[i]!;
        assert.equal(r.primary + r.auxiliary + r.secondary + r.prices, 0);
      }
      for (const i of [8, 10, 12, 14]) assert.ok(rows[i]!.transactions >= 950 && rows[i]!.secondaryTransactions >= 950);
      results[key] = {
        direct: summarize(rows.slice(0, 2)),
        recentReturn: summarize([rows[2]!]), recentFull: summarize([rows[3]!]),
        reload: summarize(rows.slice(4, 6)), remaining: data.rateLimitMax - window.http,
        laterReturn: summarize([rows[6]!]), laterFull: summarize([rows[7]!]),
        explicit: summarize([rows[8]!]), changed: summarize(rows.slice(9, 11)),
        expired: summarize(rows.slice(11, 13)), group: summarize(rows.slice(13)),
      };
    } else if (scenario === "stop") {
      const [first, stopped, restarted] = rows as [Phase, Phase, Phase];
      assert.ok(!total.withheld && stopped.secondaryTransactions > 0 && stopped.secondaryTransactions < data.size);
      assert.ok(restarted.transactions >= 950 && restarted.secondaryTransactions >= 950);
      results[key] = {
        opened: summarize([first]), stopped: summarize([stopped]), beforeStop: stopped.secondaryTransactions,
        restarted: summarize([restarted]),
      };
    } else if (scenario === "restart") {
      const [opened, idle, failed, retried, interrupted, returned, resumed] = rows as
        [Phase, Phase, Phase, Phase, Phase, Phase, Phase];
      assert.ok(!total.withheld && failed.lagged > 0 && !failed.secondaryTransactions);
      assert.ok(idle.ms - opened.ms > 60_000 && retried.ms - failed.ms > 60_000);
      for (const row of [idle, retried, resumed]) assert.ok(row.transactions >= 950 && row.secondaryTransactions >= 950);
      assert.ok(interrupted.transactions > 0 && interrupted.secondaryTransactions > 0 &&
        interrupted.secondaryTransactions < data.size && returned.transactions);
      results[key] = {
        idle: summarize([idle]), refused: summarize([failed]), lagged: failed.lagged,
        retried: summarize([retried]), interrupted: summarize([interrupted]), resumed: summarize([returned, resumed]),
      };
    } else if (scenario === "lag") {
      assert.ok(rows[0]!.lagged >= 2 && rows[1]!.lagged === 0);
      results[key] = { ...total, behind: rows[0]!.lagged };
    } else if (scenario === "keyless" || scenario === "temporary" || scenario === "delayed") {
      const r = rows[0]!;
      assert.deepEqual([r.historyAbsent, r.historyUnavailable, r.historyBusy, r.historyOk],
        scenario === "keyless" ? [1, 0, 0, 0] : scenario === "temporary" ? [0, 1, 0, 1] : [0, 0, 1, 1]);
      results[key] = { ...total, historyRequests: r.marketHistory, historyOk: r.historyOk, historyRetryMs: r.historyRetryMs };
    } else results[key] = total;
    hashes[key] = sha(bytes);
  }
  return { pin, files, results, hashes };
}

function run() {
  const [release, pin, destination, profile = "capacity", ...extra] = process.argv.slice(2);
  assert.ok(release && pin && destination && !extra.length && (profile === "archive" || profile === "capacity" || profile === "range"),
    "Expected RELEASE PIN OUTPUT [archive|range]");
  const { www, count: files } = verifyRelease(release, pin);
  const output = resolve(destination);
  const test = resolve(`ops/rpc/rehearsal/${profile}.rehearsal.ts`);
  assert.ok(lstatSync(test).isFile() && !output.startsWith(www + "/"));
  mkdirSync(output, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { OSQ_CAPACITY_WWW: www, OSQ_CAPACITY_PIN: pin, OSQ_CAPACITY_OUTPUT: output };
  for (const key of ["HOME", "PATH", "LANG", "TZ", "TMPDIR", "XDG_CACHE_HOME", "PLAYWRIGHT_BROWSERS_PATH"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (profile === "range") env.OSQ_CAPACITY_PORT = "5819";
  function runTests(...args: string[]) {
    const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=spec", ...args], { env, stdio: "inherit" });
    assert.equal(result.status, 0, "Incomplete desktop rehearsal");
  }
  try {
    runTests(test);
    // Same assets, clock and queue. Reuse the full 3,701 control and all of its
    // assertions, without generating the other two archive studies.
    if (profile === "range") runTests("--test-name-pattern=^archive 3701$", resolve("ops/rpc/rehearsal/archive.rehearsal.ts"));
  } finally {
    assert.equal(verifyRelease(release, pin).count, files);
  }
  const summary = JSON.stringify(report(output, pin, files, profile), null, 2) + "\n";
  writeFileSync(join(output, "summary.json"), summary, { flag: "wx", mode: 0o600 });
  console.log(`Validated ${files} release files twice. Summary SHA256 ${sha(summary)}`);
}

if (import.meta.main) run();
