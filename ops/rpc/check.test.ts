import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { READ_METHODS } from "../../apps/server/src/routes/rpc/allowlist.ts";
import { config, genesis, inspectPair, maxSlotGap, maxTimeGap, reads } from "./check.ts";
import { summarize } from "./summary.ts";

const targets = { network: "devnet", primary: "https://alpha.invalid/v1/rpc",
  secondary: "https://beta.invalid/read?fixture=hidden-value" };
const now = 1_800_000_000_000;
const seconds = now / 1000;
type Call = { id: number; method: string; params: unknown[] };
type Override = (req: Call, answer: unknown) => Response | undefined;
async function fixture(override?: Override, network = "devnet") {
  const seen: Record<string, string[]> = { primary: [], secondary: [] };
  const report = await inspectPair({ ...targets, network }, async (url, init) => {
    const side = url === targets.primary ? "primary" : "secondary";
    const request = JSON.parse(String(init.body)) as Call;
    seen[side]!.push(request.method);
    assert.equal(init.credentials, "omit");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    const values: Record<string, unknown> = { getGenesisHash: genesis[network as keyof typeof genesis],
      getHealth: "ok", getSlot: side === "primary" ? 1024 : 1025, getBlockTime: seconds - 10 };
    if (request.method === "getSlot") assert.deepEqual(request.params, [{ commitment: "finalized" }]);
    if (request.method === "getBlockTime") assert.deepEqual(request.params, [values.getSlot]);
    const answer = values[request.method];
    const changed = side === "secondary" ? override?.(request, answer) : undefined;
    return changed ?? Response.json({ jsonrpc: "2.0", id: request.id, result: answer });
  }, AbortSignal.timeout(3000), () => now);
  return { report, seen };
}
function replace(method: string, value: unknown) {
  return fixture(req => req.method === method ? Response.json({ jsonrpc: "2.0", id: req.id, result: value }) : undefined);
}

test("constants agree with the wallet, exact read allowlist and signing tolerances", () => {
  const cluster = readFileSync("apps/web/src/app/cluster.ts", "utf8");
  for (const hash of Object.values(genesis)) assert.ok(cluster.includes(hash));
  const clock = readFileSync("packages/solana/src/clock.ts", "utf8");
  assert.ok(clock.includes(`MAX_SLOT_GAP = ${maxSlotGap};`));
  assert.ok(clock.includes(`MAX_CLOCK_SECONDS_GAP = ${maxTimeGap};`));
  assert.ok(reads.every(name => READ_METHODS.includes(name)));
});

test("both networks use exactly four bounded reads per host, without echoing URLs", async () => {
  for (const network of ["mainnet-beta", "devnet"]) {
    const { report, seen } = await fixture(undefined, network);
    assert.equal(report.ok, true);
    assert.deepEqual(seen, { primary: reads, secondary: reads });
    assert.equal(report.slotGap, 1);
    assert.ok(!JSON.stringify(report).includes("invalid"));
    assert.ok(!JSON.stringify(report).includes("hidden-value"));
  }
});

test("bad cluster, insecure URLs, identical domains and local aliases make zero requests", async () => {
  let count = 0;
  for (const change of [
    { network: "testnet" }, { primary: "http://alpha.invalid" }, { primary: targets.secondary },
    { primary: "https://first.example.co.uk", secondary: "https://other.example.co.uk:8443" },
    { primary: "http://localhost:8899", secondary: "http://127.0.0.1:9899" }, { network: undefined },
    { extra: "unsupported" }, { primary: targets.primary + "#fragment" },
  ]) {
    await assert.rejects(() => inspectPair({ ...targets, ...change }, async () => { count++; return new Response(); }));
  }
  assert.equal(count, 0);
  assert.equal(config({ ...targets, secondary: "https://beta.invalid/another" }).profile, config(targets).profile);
});

test("wrong genesis stops that host immediately and still reports the other one", async () => {
  const { report, seen } = await replace("getGenesisHash", genesis["mainnet-beta"]);
  assert.equal(report.ok, false);
  assert.equal(report.primary.ok, true);
  assert.equal(report.secondary.code, "wrong-cluster");
  assert.deepEqual(seen.secondary, ["getGenesisHash"]);
});

test("redirect, Access, rate limiting, malformed envelope and raised errors fail privately", async () => {
  for (const [response, reason] of ([
    [() => Response.redirect("https://outside.invalid"), "redirect"],
    [() => Response.redirect("https://example.cloudflareaccess.com/login"), "access-challenge"],
    [() => new Response("", { status: 429 }), "rate-limited"],
    [() => Response.json({ jsonrpc: "2.0", id: 3, result: genesis.devnet }), "invalid-reply"],
    [() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "hidden-value" } }), "rpc-error"],
    [() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "hidden-value" } }), "rate-limited"],
    [() => { throw new Error("hidden-value"); }, "unreachable"],
  ] as const)) {
    const { report } = await fixture(response);
    assert.equal(report.secondary.code, reason);
    assert.ok(!JSON.stringify(report).includes("hidden-value"));
  }
});

test("unhealthy hosts, unsafe numbers and stale or future blocks fail", async () => {
  for (const [method, value, reason] of ([
    ["getHealth", "behind", "unhealthy"], ["getSlot", 0, "invalid-slot"],
    ["getSlot", Number.MAX_SAFE_INTEGER + 1, "invalid-slot"], ["getSlot", "123", "invalid-slot"],
    ["getBlockTime", null, "invalid-block-time"], ["getBlockTime", seconds - 151, "stale-or-future"],
    ["getBlockTime", seconds + 31, "stale-or-future"],
  ] as const)) {
    const { report } = await replace(method, value);
    assert.equal(report.secondary.code, reason);
  }
});

test("slot or clock disagreement fails even with two individually healthy responses", async () => {
  async function gap(slot: number, time = seconds) {
    return inspectPair(targets, async (url, init) => {
      const { id } = JSON.parse(String(init.body)) as Call;
      const delta = url === targets.primary ? [1024, seconds - 150] : [slot, time];
      return Response.json({ jsonrpc: "2.0", id, result: [genesis.devnet, "ok", ...delta][id - 1] });
    }, AbortSignal.timeout(3000), () => now);
  }
  assert.equal((await gap(1174)).ok, true);
  assert.equal((await gap(1175)).code, "slot-disagreement");
  assert.equal((await gap(1024, seconds + 1)).code, "time-disagreement");
});

test("a shared expired deadline makes no new calls", async () => {
  let called = false;
  const report = await inspectPair(targets, async () => { called = true; return new Response(); }, AbortSignal.abort());
  assert.equal(called, false);
  assert.equal(report.primary.code, "timeout");
  assert.equal(report.secondary.code, "timeout");
});

test("window counts throttles and regressions independently from successful latency", async () => {
  const { report } = await fixture();
  const { report: partial } = await fixture(() => new Response("", { status: 429 }));
  const one = structuredClone(report);
  one.secondary.elapsedMs = 128;
  partial.observedAt += 30_000;
  const two = structuredClone(report);
  two.observedAt += 60_000;
  two.secondary.slot!--;
  two.secondary.elapsedMs = 64;
  const result = summarize([one, partial, two]);
  assert.equal(result.ok, false);
  assert.equal(result.passed, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.primary.stalled, 1);
  assert.equal(result.secondary.regressed, 1);
  assert.equal(result.secondary.throttled, 1);
  assert.equal(result.secondary.successfulP50Ms, 64);
  assert.equal(result.secondary.successfulP95Ms, 128);
});

test("window rejects mixed origins, duplicate instants, missing results and fabricated passes", async () => {
  const { report } = await fixture();
  assert.throws(() => summarize([]));
  assert.throws(() => summarize([report, report]));
  assert.throws(() => summarize([report, { ...report, observedAt: now + 1, network: "mainnet-beta" }]));
  assert.throws(() => summarize([{ ...report, secondary: null }]));
  assert.throws(() => summarize([{ ...report, secondary: { ...report.secondary, ok: false, code: "wrong-cluster" } }]));
});

test("CLI requires a private explicit profile and can summarize offline records", async t => {
  const folder = mkdtempSync(join(tmpdir(), "osq-rpc-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "observations.jsonl");
  const { report } = await fixture();
  writeFileSync(file, JSON.stringify(report) + "\n", { mode: 0o644 });
  const run = (...args: string[]) => spawnSync(process.execPath, args, { timeout: 5000, encoding: "utf8" });
  assert.equal(run("ops/rpc/check.ts").status, 2);
  assert.equal(run("ops/rpc/check.ts", "--probe", file).status, 2);
  const summary = run("ops/rpc/summary.ts", file);
  assert.equal(summary.status, 0);
  assert.equal(JSON.parse(summary.stdout).passed, 1);
});
