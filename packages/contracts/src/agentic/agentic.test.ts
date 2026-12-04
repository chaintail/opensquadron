import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { CORE_SCHEMAS } from "../core/index.ts";
import type { ProposalView, SquadronSnapshot } from "../core/index.ts";
import {
  AGENTIC_DATA_HOOKS,
  AGENTIC_SCHEMAS,
  CARD_IDS,
  CARD_TEMPLATES,
  DRAFT_TOOLS,
  POLICY_RULE_IDS,
  TOOL_CONTRACT,
  TOOL_NAMES,
  TOOL_SCHEMAS,
  WhyPanelInputSchema,
  acceptChoice,
  agentMemo,
  canonicalJson,
  compileToolContract,
  draftPath,
  modelVisibleTools,
  parseDraftFragment,
  parseRule,
  policyHashInput,
  policySigningMessage,
  runIdFromMemo,
  schemaProblems,
  worstVerdict,
} from "./index.ts";
import type { AgenticSchemaName, AgentRunRecord, CardData, DraftCard, Policy, ProposalCard, RiskCard, TreasuryCard } from "./index.ts";
import { PACKAGE_ROOT, generatedFiles, staleFiles } from "./generate.ts";
import { agenticOpenApi } from "./openapi.ts";

const FIXTURES = join(PACKAGE_ROOT, "fixtures", "agentic");
const CORE_FIXTURES = join(PACKAGE_ROOT, "fixtures", "core");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/** Parses a fixture by its manifest name and proves zod dropped nothing (no undeclared keys). */
function parseFixture(name: string, value: unknown): unknown {
  const schema: z.ZodType = AGENTIC_SCHEMAS[name as AgenticSchemaName];
  assert.ok(schema, `unknown schema ${name}`);
  const parsed = schema.parse(value);
  assert.deepEqual(parsed, value, `${name}: fixture carries keys the schema does not declare`);
  return parsed;
}
const manifest = readJson(join(FIXTURES, "index.json")) as Record<string, string>;
const fixture = <T>(file: string): T => parseFixture(manifest[file] ?? "", readJson(join(FIXTURES, file))) as T;

const policy = fixture<Policy>("policy.json");
const run = fixture<AgentRunRecord>("agent-run.json");
const snapshot = readJson(join(CORE_FIXTURES, "snapshot.json")) as SquadronSnapshot;
const proposals = readJson(join(CORE_FIXTURES, "proposals.json")) as ProposalView[];

// ---- fixtures ----

test("fixtures: one policy, one agent run and four card payloads, each valid against its schema", () => {
  assert.deepEqual(Object.values(manifest).sort(), ["AgentRunRecord", "DraftCard", "Policy", "ProposalCard", "RiskCard", "TreasuryCard"]);
  for (const file of Object.keys(manifest)) fixture(file);
  const cards = Object.keys(manifest)
    .filter((f) => f.startsWith("card-"))
    .map((f) => AGENTIC_SCHEMAS.CardData.parse(readJson(join(FIXTURES, f))) as CardData);
  assert.deepEqual(cards.map((c) => c.kind).sort(), [...CARD_IDS].sort());
});

test("policy fixture: hash covers the body, signer is a voting member, message names the squadron", () => {
  assert.equal(sha256(policyHashInput(policy)), policy.hash);
  const signer = snapshot.members.find((m) => m.key === policy.signedBy);
  assert.ok(signer?.vote && signer.kind === "human");
  assert.equal(
    policySigningMessage(snapshot.multisig, policy),
    `OpenSquadron policy\nmultisig: ${snapshot.multisig}\nversion: ${policy.version}\nhash: ${policy.hash}`,
  );
  // Changing any covered field changes the hash; the signature fields are not covered.
  assert.notEqual(sha256(policyHashInput({ ...policy, maxPoolImpactBps: policy.maxPoolImpactBps + 1 })), policy.hash);
  assert.equal(sha256(policyHashInput({ ...policy, sig: "x", signedBy: "y" })), policy.hash);
});

test("agent run fixture: hashes, choice and proposal tie to the policy and the core proposal fixture", () => {
  assert.equal(run.policyHash, policy.hash);
  assert.equal(sha256(canonicalJson(run.inputs)), run.inputsHash);
  assert.equal(run.multisig, snapshot.multisig);
  assert.ok(run.options.some((o) => o.id === run.chosen?.id));
  assert.equal(run.status, "proposed");
  for (const e of run.evaluations) assert.ok(parseRule(e.rule), e.rule);
  assert.deepEqual(
    run.evaluations.filter((e) => e.state === "breach").map((e) => e.rule),
    ["hedgeBand:SOL"],
  );
  const p = proposals.find((x) => x.index === run.proposal?.index);
  assert.ok(p, "the run's proposal is in the core fixture");
  assert.equal(p.memo, agentMemo(run.runId));
  assert.equal(runIdFromMemo(p.memo), run.runId);
  const agentKey = snapshot.members.find((m) => m.kind === "agent")?.key;
  assert.equal(p.creator, agentKey);
  const chosen = run.options.find((o) => o.id === run.chosen?.id);
  assert.deepEqual(chosen?.plan.actions, p.actions);
  assert.equal(chosen?.plan.memo, agentMemo(run.runId));
  assert.ok(WhyPanelInputSchema.safeParse({ proposal: p, run }).success);
  assert.ok(!WhyPanelInputSchema.safeParse({ proposal: p, run: { runId: run.runId } }).success);
});

test("card fixtures agree with each other and with the core fixtures", () => {
  const t = fixture<TreasuryCard>("card-treasury.json");
  const pc = fixture<ProposalCard>("card-proposal.json");
  const r = fixture<RiskCard>("card-risk.json");
  const d = fixture<DraftCard>("card-draft.json");
  assert.ok(t.breaches.length > 0 && t.breaches.every((e) => e.state === "breach"));
  assert.deepEqual(t.breaches, run.evaluations.filter((e) => e.state === "breach"));
  assert.deepEqual(r.evaluations, run.evaluations);
  assert.deepEqual(pc.actions, proposals.find((p) => p.index === pc.index)?.actions);
  assert.equal(pc.runId, run.runId);
  assert.equal(pc.verdict, worstVerdict(pc.findings));
  assert.equal(d.verdict, worstVerdict(d.findings));
  assert.equal(r.hedge?.after.hedgePct, run.options[0]?.effect["hedgeBand:SOL"]);
  assert.ok(d.link.endsWith(draftPath(d.multisig, d.request)));
  assert.deepEqual(parseDraftFragment(new URL(d.link).hash), d.request);
  for (const c of [t, pc, r, d]) assert.equal(c.multisig, snapshot.multisig);
});

// ---- tool contract ----

const tools = compileToolContract();

test("the tool contract compiles to the 13 tools in contract order", () => {
  assert.equal(tools.length, 13);
  assert.deepEqual(
    tools.map((t) => t.name),
    [...TOOL_NAMES],
  );
  assert.deepEqual(
    TOOL_CONTRACT.tools.map((t) => ({ input: t.input, output: t.output, ...(t.resultMeta ? { resultMeta: t.resultMeta } : {}) })),
    TOOL_NAMES.map((n) => TOOL_SCHEMAS[n]),
  );
});

test("compiled tool schemas use decimal strings only and accept no extra properties", () => {
  for (const t of tools) {
    assert.deepEqual(schemaProblems(t.inputSchema), [], `${t.name} input`);
    assert.deepEqual(schemaProblems(t.outputSchema), [], `${t.name} output`);
    if (t.resultMetaSchema) assert.deepEqual(schemaProblems(t.resultMetaSchema), [], `${t.name} meta`);
    const text = JSON.stringify([t.inputSchema, t.outputSchema, t.resultMetaSchema]);
    assert.ok(!text.includes('"number"'), `${t.name}: JSON number`);
    assert.equal(t.inputSchema.type, "object");
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.equal(t.outputSchema.type, "object");
    // Every exact amount is the decimal-string pattern.
    const defs = (t.inputSchema.$defs ?? {}) as Record<string, { pattern?: string }>;
    if (defs.Exact) assert.equal(defs.Exact.pattern, "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$");
  }
  const draft = tools.find((t) => t.name === "draft_transfer");
  const parse = (v: unknown) => AGENTIC_SCHEMAS.DraftTransferInput.safeParse(v).success;
  const ok = { multisig: snapshot.multisig, mint: "SOL", to: snapshot.vaults[0]?.address, amount: "1.5" };
  assert.ok(draft && parse(ok));
  assert.ok(!parse({ ...ok, amount: 1.5 }), "a JSON number amount is refused");
  assert.ok(!parse({ ...ok, amount: "1e3" }), "an exponent is refused");
  assert.ok(!parse({ ...ok, extra: true }), "an undeclared property is refused");
});

test("scopes, visibility and cards follow section 3.8", () => {
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const n of TOOL_NAMES.slice(0, 9)) {
    assert.equal(by[n]?.annotations.readOnlyHint, true, n);
    assert.deepEqual(by[n]?._meta.securitySchemes, [{ type: "oauth2", scopes: ["read"] }], n);
  }
  for (const n of DRAFT_TOOLS) {
    assert.equal(by[n]?._meta["openai/outputTemplate"], CARD_TEMPLATES.draft, n);
    assert.ok(by[n]?.resultMetaSchema, n);
  }
  const submit = by.submit_proposal;
  assert.equal(submit?._meta["openai/visibility"], "private");
  assert.equal(submit?._meta["openai/widgetAccessible"], true);
  assert.deepEqual(submit?._meta.securitySchemes, [{ type: "oauth2", scopes: ["write"] }]);
  assert.deepEqual(
    modelVisibleTools(tools).map((t) => t.name),
    TOOL_NAMES.filter((n) => n !== "submit_proposal"),
  );
  assert.equal(by.get_treasury?._meta["openai/outputTemplate"], CARD_TEMPLATES.treasury);
  assert.equal(by.analyze_proposal?._meta["openai/outputTemplate"], CARD_TEMPLATES.proposal);
  assert.equal(by.check_compliance?._meta["openai/outputTemplate"], CARD_TEMPLATES.risk);
  assert.equal(by.simulate_hedge?._meta["openai/outputTemplate"], CARD_TEMPLATES.risk);
});

test("the confirm code appears in no model-visible output", () => {
  for (const t of tools) {
    const visible = JSON.stringify(t.outputSchema);
    assert.ok(!/confirmCode|ConfirmCode/.test(visible), `${t.name} output names a confirm code`);
  }
  const meta = tools.find((t) => t.name === "draft_swap")?.resultMetaSchema;
  assert.ok(JSON.stringify(meta).includes("opensquadron/confirmCode"));
});

test("the compiler refuses a contract that breaks the rules", () => {
  const base = structuredClone(TOOL_CONTRACT) as unknown as { tools: Record<string, unknown>[]; cards: Record<string, unknown>[] };
  const refused = (mutate: (c: typeof base) => void, why: RegExp) => {
    const c = structuredClone(base);
    mutate(c);
    assert.throws(() => compileToolContract(c), why);
  };
  refused((c) => c.tools.pop(), /tools must be/);
  refused((c) => c.tools.reverse(), /tools must be/);
  refused((c) => Object.assign(c.tools[1] as object, { output: "PositionsResult" }), /schemas must be|renders/);
  refused((c) => Object.assign(c.tools[1] as object, { card: "draft" }), /renders/);
  refused((c) => Object.assign(c.tools[12] as object, { card: "draft" }), /private tool/);
  refused((c) => Object.assign(c.cards[0] as object, { template: "ui://opensquadron/other.html" }), /template/);
  refused((c) => Object.assign(c.tools[0] as object, { extra: 1 }), /Unrecognized key/);
  assert.deepEqual(schemaProblems({ type: "object", properties: { a: { type: "number" } }, additionalProperties: false }), [
    "#/properties/a: JSON number (use an exact decimal string or a bounded integer)",
  ]);
  assert.deepEqual(schemaProblems({ type: "object", properties: { a: { type: "string" } } }), ["#: object accepts undeclared properties"]);
  assert.deepEqual(schemaProblems({ type: "object", additionalProperties: {} }), ["#/additionalProperties: untyped schema"]);
});

// ---- generated files and documents ----

test("generated JSON Schema, compiled tools and OpenAPI are current and byte-stable", () => {
  assert.deepEqual(staleFiles(), []);
  assert.deepEqual([...generatedFiles()], [...generatedFiles()]);
  const committed = readJson(join(PACKAGE_ROOT, "schema", "agentic", "mcp-tools.json")) as { tools: unknown[] };
  assert.deepEqual(committed.tools, JSON.parse(JSON.stringify(tools)));
});

test("every JSON Schema reference resolves, to an agentic sibling or a core file", () => {
  const files = generatedFiles();
  const local = new Set([...files.keys()].map((p) => p.split("/").pop()));
  for (const [path, content] of files) {
    if (!path.endsWith(".json")) continue;
    for (const m of content.matchAll(/"\$ref": "([^"]+)"/g)) {
      const target = m[1] ?? "";
      if (target.startsWith("#/$defs/")) assert.ok(target.slice(8) in { ...CORE_SCHEMAS, ...AGENTIC_SCHEMAS }, `${path}: ${target}`);
      else if (target.startsWith("../core/")) assert.ok(existsSync(join(PACKAGE_ROOT, "schema", "core", target.slice(8))), `${path}: ${target}`);
      else assert.ok(local.has(target), `${path}: ${target}`);
    }
  }
});

test("agentic names never repeat a core name", () => {
  for (const n of Object.keys(AGENTIC_SCHEMAS)) assert.ok(!(n in CORE_SCHEMAS), n);
  for (const [hook, { result }] of Object.entries(AGENTIC_DATA_HOOKS)) {
    assert.ok(result.replace(/(\[\]|\?)$/, "") in AGENTIC_SCHEMAS, hook);
  }
});

test("OpenAPI lists the policy, agent and MCP routes of section 4.3 and every reference resolves", () => {
  const doc = agenticOpenApi() as { paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, unknown> } };
  const routes = Object.entries(doc.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`));
  assert.deepEqual(routes.sort(), [
    "GET /.well-known/oauth-authorization-server",
    "GET /.well-known/oauth-protected-resource",
    "GET /oauth/authorize",
    "GET /v1/squadrons/{multisig}/agent",
    "GET /v1/squadrons/{multisig}/agent/runs",
    "GET /v1/squadrons/{multisig}/agent/runs/{runId}",
    "GET /v1/squadrons/{multisig}/policy",
    "PATCH /v1/squadrons/{multisig}/agent",
    "POST /mcp",
    "POST /oauth/register",
    "POST /oauth/token",
    "POST /v1/squadrons/{multisig}/agent",
    "PUT /v1/squadrons/{multisig}/policy",
  ]);
  for (const m of JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)) {
    assert.ok((m[1] ?? "") in doc.components.schemas, m[1]);
  }
});

// ---- helpers ----

test("canonical JSON sorts keys, drops undefined and refuses fractions", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"], c: undefined }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson({ z: { y: "1.50", x: 2 } }), '{"z":{"x":2,"y":"1.50"}}');
  assert.throws(() => canonicalJson({ a: 1.5 }));
  assert.throws(() => canonicalJson([undefined]));
});

test("rules parse by id and subject, and unknown rules are refused", () => {
  assert.deepEqual(parseRule("hedgeBand:SOL"), { id: "hedgeBand", subject: "SOL" });
  assert.deepEqual(parseRule("runway"), { id: "runway" });
  assert.equal(parseRule("unknownRule"), null);
  assert.equal(parseRule("runway:"), null);
  assert.equal(POLICY_RULE_IDS.length, 13);
});

test("a model reply naming an option that was not offered is ignored", () => {
  const options = run.options;
  assert.deepEqual(acceptChoice(options, { id: options[1]?.id, reason: "smaller change" }), { id: options[1]?.id, reason: "smaller change" });
  assert.equal(acceptChoice(options, { id: "sell-everything", reason: "x" }), null);
  assert.equal(acceptChoice(options, { id: options[0]?.id }), null);
  assert.equal(acceptChoice(options, "close-sol-short-50"), null);
  assert.equal(runIdFromMemo("Contractor invoice"), null);
  assert.equal(runIdFromMemo(undefined), null);
});
