import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rangeSummary, report, summarize, verifyRelease, type Phase } from "./capacity.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const manifest = `${hash("home")}  index.html\n${hash("code")}  assets/main.js\n`;

function directory(run: (path: string) => void) {
  const path = mkdtempSync(join(tmpdir(), "capacity-"));
  try { run(path); }
  finally { rmSync(path, { recursive: true, force: true }); }
}

function release(dir: string) {
  mkdirSync(join(dir, "www/assets"), { recursive: true });
  writeFileSync(join(dir, "SHA256SUMS"), manifest);
  writeFileSync(join(dir, "www/index.html"), "home");
  writeFileSync(join(dir, "www/assets/main.js"), "code");
}

test("verify the caller's pin and the whole tree including nested files", () => directory(dir => {
  release(dir);
  assert.equal(verifyRelease(dir, hash(manifest)).count, 2);
  assert.throws(() => verifyRelease(dir, hash("wrong pin")));
  writeFileSync(join(dir, "www/assets/main.js"), "changed");
  assert.throws(() => verifyRelease(dir, hash(manifest)));
}));

test("release verification refuses changes to coverage or identity", () => {
  for (const change of ["extra", "missing", "link", "duplicate", "traversal"]) directory(dir => {
    release(dir);
    let list = manifest;
    if (change === "extra") writeFileSync(join(dir, "www/extra.js"), "code");
    if (change === "missing") rmSync(join(dir, "www/assets/main.js"));
    if (change === "link") {
      writeFileSync(join(dir, "copy.js"), "code");
      rmSync(join(dir, "www/assets/main.js"));
      symlinkSync(join(dir, "copy.js"), join(dir, "www/assets/main.js"));
    }
    if (change === "duplicate") list += manifest;
    if (change === "traversal") list = list.replace("index.html", "../www/index.html");
    writeFileSync(join(dir, "SHA256SUMS"), list);
    assert.throws(() => verifyRelease(dir, hash(list)));
  });
});

const phase: Phase = {
  phase: "overview", ms: 0, primary: 4, projections: 3, replies: 3, publicLimit: 1, proxyLimit: 0, busy: 0,
  unavailable: 0, auxiliary: 2, auxiliaryLimited: 0, marketPrices: 1, marketComposite: 1, marketHistory: 0,
  historyAbsent: 0, historyUnavailable: 0, historyBusy: 0, historyOk: 0, historyRetryMs: 0,
  agentLookups: 0, retrySeconds: 3, queueMs: 0, forwarded: 2, blocked: 1, throttled: 0, fallback: 1, peak: 2,
  listings: 0, proposals: 8, transactions: 8, secondaryProposals: 8, secondaryTransactions: 8,
  primaryKeys: 17, secondary: 3, secondaryKeys: 10, secondaryDenied: 0, lagged: 0, prices: 0, faults: 0,
  methods: { getMultipleAccounts: 4 },
};

test("public HTTP, proxy success, shared reads and upstream attempts are different counts", () => {
  assert.deepEqual(summarize([phase]), {
    http: 6, rpc: 4, rest: 2, accepted: 3, withheld: 1, upstream: 2, denied: 1, shared: 1, secondary: 3,
  });
  assert.equal(summarize([phase, phase]).http, 12);
});

test("reject inconsistent counters, unsupported requests, bad clocks and unrecognized fields", () => {
  for (const change of [
    { replies: 4 }, { publicLimit: -1 }, { historyAbsent: 1 }, { secondaryKeys: 11 }, { primaryKeys: 101 }, { faults: 1 },
    { retrySeconds: 0 }, { lagged: 4 }, { forwarded: 4 }, { projections: 0 }, { methods: { sendTransaction: 4 } },
    { methods: { getBalance: 3 } }, { arbitrary: "text" }, { auxiliary: 1.5 }, { queueMs: 24_001 },
  ]) assert.throws(() => summarize([{ ...phase, ...change } as Phase]));
  assert.throws(() => summarize([{ ...phase, ms: 1 }, phase]));
});

test("a delayed history attempt is neither an RPC denial nor a public limiter event", () => {
  const delayed = { ...phase, auxiliary: 4, marketHistory: 2, historyBusy: 1, historyOk: 1, historyRetryMs: 2_000 };
  assert.equal(summarize([delayed]).withheld, 1);
  assert.throws(() => summarize([{ ...delayed, historyRetryMs: 1_999 }]));
  assert.throws(() => summarize([{ ...delayed, historyUnavailable: 1 }]));
});

test("an incomplete, mixed-pin or reordered study cannot produce a summary", () => directory(dir => {
  const pin = hash(manifest);
  const first = {
    version: 1, pin, scenario: "journey", size: 8, rateLimitMax: 120, rateLimitWindowMs: 60_000,
    phases: ["overview", "inbox", "history", "verified"].map(name => ({ ...phase, phase: name, replies: 4, publicLimit: 0 })),
  };
  const path = join(dir, "journey-8.json");
  writeFileSync(path, JSON.stringify(first));
  assert.throws(() => report(dir, pin, 2), { code: "ENOENT" });
  assert.throws(() => report(dir, hash("other"), 2), assert.AssertionError);
  first.phases.reverse();
  writeFileSync(path, JSON.stringify(first));
  assert.throws(() => report(dir, pin, 2), assert.AssertionError);
}));

test("a large archive cannot hide an extra denial, missed group renewal or unconfirmed retry", () => directory(dir => {
  const pin = hash(manifest);
  function save(size: number, phases: Phase[]) {
    writeFileSync(join(dir, "archive-" + size + ".json"), JSON.stringify({
      version: 1, pin, scenario: "archive", size, rateLimitMax: 120, rateLimitWindowMs: 60_000, phases,
    }));
  }
  const first = { ...phase, phase: "firstPage", publicLimit: 0, replies: 4 };
  save(3201, [first, { ...first, phase: "verified" }]);
  const limited = { ...phase, phase: "limited", primary: 113, replies: 112, methods: { getMultipleAccounts: 113 }, projections: 113 };
  const renewed = {
    ...first, phase: "renewed", ms: 65_000, methods: { getMultipleAccounts: 3, getProgramAccounts: 1 },
    proposals: 3701, transactions: 3701, secondaryProposals: 3701, secondaryTransactions: 3701,
  };
  const summarizeArchive = () => report(dir, pin, 2, "archive");
  save(3701, [first, limited, renewed]);
  assert.throws(summarizeArchive, { code: "ENOENT" });
  for (const change of [{ methods: first.methods }, { secondaryTransactions: 3700 }, { ms: 59_999 }]) {
    save(3701, [first, limited, { ...renewed, ...change }]);
    assert.throws(summarizeArchive, assert.AssertionError);
  }
  save(3701, [first, { ...limited, publicLimit: 2, replies: 111 }, renewed]);
  assert.throws(summarizeArchive, assert.AssertionError);
}));

test("separate commands, wire charges and paired header coverage govern range reports", () => {
  const clean = { ...phase, publicLimit: 0, projections: 0, replies: 4, forwarded: 4, blocked: 0, fallback: 0,
    auxiliary: 0, marketPrices: 0, marketComposite: 0, agentLookups: 0, retrySeconds: 0 };
  const active = { ...clean, phase: "ten", ms: 5_400, proposals: 10, transactions: 9,
    secondaryProposals: 10, secondaryTransactions: 9, secondary: 6 };
  const edit = { ...clean, phase: "edit", ms: 5_000, primary: 0, forwarded: 0, peak: 0, replies: 0,
    methods: {}, primaryKeys: 0, secondaryKeys: 0, queueMs: 0, proposals: 0, transactions: 0,
    secondaryProposals: 0, secondaryTransactions: 0, secondary: 0 };
  const times = { edit: 20, ten: 318 };
  const ten = rangeSummary([edit, active], times).ten;
  assert.deepEqual(ten, { ms: 318, elapsedMs: 5400, http: 4, rpc: 4, rest: 0, accepted: 4,
    withheld: 0, upstream: 4, denied: 0, shared: 0, secondary: 6 });
  for (const change of [{ secondaryProposals: 9 }, { transactions: 10 }, { listings: 1 }, { projections: 1 }])
    assert.throws(() => rangeSummary([edit, { ...active, ...change }], times));
  const invalidTimes: Record<string, number>[] = [{ ten: -1 }, { ten: 402 }, { extra: 1 }];
  for (const change of invalidTimes) assert.throws(() => rangeSummary([edit, active], { ...times, ...change }));
  for (const change of [{ phase: "expired" }, { secondary: 1 }, { auxiliary: 1, agentLookups: 1 }])
    assert.throws(() => rangeSummary([{ ...edit, ...change }], { [change.phase ?? "edit"]: 20 }));
});
