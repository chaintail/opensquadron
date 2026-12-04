/**
 * The Codex command line provider against a fake executable. No real call: the fake records what it was
 * given and answers as the test says.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { chooseOption } from "./index.ts";
import { BREACH_DECISION } from "./decision.ts";
import { codexArgs, createCodexCliProvider, createLlmProvider } from "./server.ts";

const dir = mkdtempSync(join(tmpdir(), "osq-fake-codex-"));
after(() => rmSync(dir, { recursive: true, force: true }));

interface Seen {
  args: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
}

/** Writes a fake `codex` that records its call to `<name>.json` and then runs `behaviour` (JavaScript). */
function fake(name: string, behaviour: string): { command: string; seen: () => Seen } {
  const command = join(dir, name);
  const record = join(dir, `${name}.json`);
  writeFileSync(
    command,
    `#!/usr/bin/env node
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), stdin, env: process.env, cwd: process.cwd() }));
${behaviour}
`,
  );
  chmodSync(command, 0o755);
  return { command, seen: () => JSON.parse(readFileSync(record, "utf8")) as Seen };
}

const reply = (id: string, reason: string): string => `process.stdout.write(${JSON.stringify(JSON.stringify({ id, reason }))});`;

test("codex: the call is read-only, ignores user config, and carries only the prompt on standard input", async () => {
  process.env.OPENAI_API_KEY = "k-must-not-leak";
  process.env.SOLANA_RPC_URL = "https://rpc.example/secret-token";
  try {
    const f = fake("ok", reply("close-sol-short-35", "The smaller close keeps the hedge in band."));
    const p = createCodexCliProvider({ command: f.command, model: "gpt-x" });
    const c = await chooseOption(p, BREACH_DECISION);
    assert.deepEqual(c, { id: "close-sol-short-35", by: "model", reason: "The smaller close keeps the hedge in band.", model: "gpt-x" });
    const s = f.seen();
    const a = s.args;
    assert.equal(a[0], "exec");
    assert.equal(a[a.indexOf("--sandbox") + 1], "read-only");
    assert.equal(a[a.indexOf("--config") + 1], 'approval_policy="never"');
    for (const flag of ["--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check"]) assert.ok(a.includes(flag), flag);
    assert.equal(a[a.indexOf("--model") + 1], "gpt-x");
    assert.equal(a.at(-1), "-");
    for (const bad of ["danger-full-access", "workspace-write", "--dangerously-bypass-approvals-and-sandbox", "--add-dir", "--trust"]) assert.ok(!a.includes(bad), bad);
    // The prompt: the options as id and summary, the facts, and the rule against amounts.
    assert.match(s.stdin, /close-sol-short-50: Close 50%/);
    assert.match(s.stdin, /hedgeBand:SOL/);
    assert.match(s.stdin, /Do not compute, change or propose any amount/);
    // Nothing of the agent's environment travels.
    assert.deepEqual(Object.keys(s.env).filter((k) => !["PATH", "HOME", "CODEX_HOME", "LANG", "TMPDIR"].includes(k)), []);
    assert.ok(!JSON.stringify(s).includes("k-must-not-leak"));
    assert.ok(!JSON.stringify(s).includes("secret-token"));
    // It ran in its own empty directory, which is gone afterwards.
    assert.ok(s.cwd.includes("osq-codex-"));
    assert.equal(existsSync(s.cwd), false);
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.SOLANA_RPC_URL;
  }
});

test("codex: no model flag when none is configured", () => {
  assert.ok(!codexArgs("/w").includes("--model"));
});

test("codex: a reply with a fence and text around it is read; the reason must still be given", async () => {
  const f = fake("fenced", 'process.stdout.write("Here you go:\\n```json\\n{\\"id\\":\\"alert-only\\",\\"reason\\":\\"Look first.\\"}\\n```\\n");');
  const c = await chooseOption(createCodexCliProvider({ command: f.command }), BREACH_DECISION);
  assert.deepEqual(c && { id: c.id, by: c.by, reason: c.reason }, { id: "alert-only", by: "model", reason: "Look first." });
  assert.equal(c?.model, undefined);
});

test("codex: an unknown option id, prose, empty output and no reason fall back to rule order", async () => {
  const cases: Record<string, string> = {
    unknown: reply("drain-everything", "trust me"),
    prose: 'process.stdout.write("I would close half of it.");',
    empty: "",
    noreason: 'process.stdout.write(JSON.stringify({ id: "alert-only" }));',
  };
  for (const [name, behaviour] of Object.entries(cases)) {
    const c = await chooseOption(createCodexCliProvider({ command: fake(name, behaviour).command }), BREACH_DECISION);
    assert.equal(c?.by, "rule", name);
    assert.equal(c?.id, "close-sol-short-50", name);
  }
});

test("codex: a non-zero exit, a missing program and oversized output fall back to rule order", async () => {
  const bad = createCodexCliProvider({ command: fake("fails", "process.exit(3);").command });
  await assert.rejects(bad.choose(BREACH_DECISION), /code 3/);
  assert.equal((await chooseOption(bad, BREACH_DECISION))?.by, "rule");
  const missing = createCodexCliProvider({ command: join(dir, "does-not-exist") });
  await assert.rejects(missing.choose(BREACH_DECISION), /could not start/);
  assert.equal((await chooseOption(missing, BREACH_DECISION))?.by, "rule");
  const big = createCodexCliProvider({ command: fake("big", 'process.stdout.write("x".repeat(5000));').command, maxOutputBytes: 1000 });
  await assert.rejects(big.choose(BREACH_DECISION), /too long/);
});

test("codex: a run that does not finish is killed at the timeout", async () => {
  const f = fake("slow", "setTimeout(() => {}, 60000);");
  const p = createCodexCliProvider({ command: f.command, timeoutMs: 300 });
  const t0 = Date.now();
  await assert.rejects(p.choose(BREACH_DECISION), /timed out/);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal((await chooseOption(p, BREACH_DECISION))?.by, "rule");
});

test("codex: selected only by name through createLlmProvider; a failing write falls back to the template", async () => {
  const f = fake("w", "process.exit(1);");
  const p = createLlmProvider({ provider: "codex-cli", command: f.command });
  assert.equal(p.providerId, "codex-cli");
  const text = await p.write("audit", { verdict: "clear" });
  assert.match(text, /^Audit/);
  const w = fake("w2", 'process.stdout.write("All clear.");');
  assert.equal(await createCodexCliProvider({ command: w.command }).write("briefing", { nav: "1.00" }), "All clear.");
  assert.match(w.seen().stdin, /Write the briefing from these facts/);
});
