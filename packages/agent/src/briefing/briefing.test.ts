/**
 * Offline tests for the five-section briefing (AGT-06, PLAN section 3.7, screen S25):
 * - Acceptance: a fixture run renders a briefing with all five sections in contract order.
 * - Provenance & age on every figure, staleness indicators, and CoinGecko attribution rules.
 * - Missing sources shown explicitly as missing and never filled in.
 * - Escaping for all outside text (token symbols, memos, gaps, model output).
 * - Optional `LlmProvider` summary behind the planner interface, off by default, deterministic fallback.
 * - End-to-end integration with AGT-02 `AgentRunner`, `FileAuditStore`, `FileBriefingStore`, and `runBriefingDuty`.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import {
  BRIEFING_BLOCKS,
  BriefingSchema,
} from "@opensquadron/contracts";
import type {
  AccountInfo,
  Address,
  Briefing,
  Finding,
  InnerPlan,
  MarketData,
  PerpPosition,
  ProposalView,
  Reading,
  Rpc,
  Sig,
  SignatureStatus,
  SquadronSnapshot,
  ValuedBalance,
} from "@opensquadron/contracts";
import type { AgentRunRecord, LlmProvider, Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { preparePolicy } from "@opensquadron/policy";
import { add, calculateRunwayMonths, fromRaw, multiply, subtract } from "@opensquadron/risk";
import { accountFilters, loadProposals, loadSquadron } from "@opensquadron/squads";
import {
  advance,
  makeSvm,
  setupMultisig,
  systemTransferData,
} from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";
import type { AgentSigner } from "../guard/server.ts";
import { createRuleProvider } from "../llm/index.ts";
import {
  FileAuditStore,
  MemoryAuditStore,
  createAgentRunner,
  signerFromAgentSigner,
} from "../runner/server.ts";
import { USDC_MINT, WRAPPED_SOL_MINT } from "../tools/index.ts";
import type { SwapPlanRequest, TreasurySource } from "../tools/index.ts";
import {
  COINGECKO_ATTRIBUTION,
  buildBriefing,
  captureBaseline,
  escapeOutsideText,
  formatAge,
  formatUsd,
  renderBriefing,
  safeAssetLabel,
} from "./index.ts";
import {
  FileBriefingStore,
  MemoryBriefingStore,
  runBriefingDuty,
} from "./server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
const CORE_FIXTURES = join(REPO_ROOT, "packages/contracts/fixtures/core");
const AGENTIC_FIXTURES = join(REPO_ROOT, "packages/contracts/fixtures/agentic");

const JUP_MINT: Address = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const UNKNOWN_MINT: Address = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (11 + i * 5) % 256)).toBase58();
const SWAP_PROGRAM: Address = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOL_POOL: Address = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (4 * 31 + i * 7) % 256)).toBase58();
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const FORBIDDEN_COPY = /\b(?:demo|mock(?:-?up)?|sample|placeholder)\b|\bcoming\s+soon\b/i;
const SEPARATOR_DOTS = /[\u00b7\u2022]/;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "agt06-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function loadContractFixtures() {
  const legacy = readJson<PerpPosition[]>(join(CORE_FIXTURES, "positions.json"));
  return {
    snapshot: readJson<SquadronSnapshot>(join(CORE_FIXTURES, "snapshot.json")),
    legacy,
    // Model the old fixture after final settlement and explicit reporting of zero fees.
    positions: legacy.map(({ pending: _request, ...row }) => ({ ...row, accruedFeesUsd: "0" })),
    positionsV13: readJson<PerpPosition[]>(join(CORE_FIXTURES, "v1-3/positions.json")),
    proposals: readJson<ProposalView[]>(join(CORE_FIXTURES, "proposals.json")),
    findings: readJson<Finding[]>(join(CORE_FIXTURES, "findings.json")),
    briefingV13: readJson<Briefing>(join(CORE_FIXTURES, "v1-3/briefing.json")),
    policy: readJson<Policy>(join(AGENTIC_FIXTURES, "policy.json")),
    agentRun: readJson<AgentRunRecord>(join(AGENTIC_FIXTURES, "agent-run.json")),
  };
}

function cgReading(value: string, at: number, ageMs = 12_000, stale = false): Reading<string> {
  return {
    value,
    source: "coingecko",
    observedAt: at - Math.min(ageMs, 2_000),
    sourceAt: at - ageMs,
    stale,
    endpoint: "/onchain/simple/networks/solana/token_price",
  };
}

function fixtureBalances(snapshot: SquadronSnapshot): ValuedBalance[] {
  const vault0 = snapshot.vaults[0]!.address;
  return [
    {
      holder: "vault",
      vaultIndex: 0,
      owner: vault0,
      asset: { mint: "SOL", symbol: "SOL", decimals: 9 },
      amount: "5000000000", // 5 SOL
    },
    {
      holder: "vault",
      vaultIndex: 0,
      owner: vault0,
      asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
      amount: "4200000000", // 4200 USDC
    },
    {
      holder: "vault",
      vaultIndex: 0,
      owner: vault0,
      asset: { mint: JUP_MINT, symbol: "JUP", decimals: 6 },
      amount: "2000000000", // 2000 JUP
    },
  ];
}

// ---- Acceptance: fixture run renders a briefing with five sections ----

test("acceptance: fixture run computes and renders a briefing with five sections, provenance, and links", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000; // 2026-12-04T12:00:00Z
  const prevAt = at - 86_400_000;
  const vault0 = f.snapshot.vaults[0]!.address;

  const balances = fixtureBalances(f.snapshot);
  const currentPrices: Record<string, Reading<string>> = {
    SOL: cgReading("138.20", at, 41_000),
    [USDC_MINT]: cgReading("1", at, 41_000),
    [JUP_MINT]: cgReading("0.4512", at, 41_000),
  };

  // Previous day's baseline: SOL was 141.16, USDC balance was 4175, Percolator position was larger.
  const prevBalances: ValuedBalance[] = [
    balances[0]!,
    { ...balances[1]!, amount: "4175000000" }, // +25 USDC deposit since yesterday
    balances[2]!,
  ];
  const prevPrices: Record<string, Reading<string>> = {
    SOL: cgReading("141.16", prevAt, 10_000),
    [USDC_MINT]: cgReading("1", prevAt, 10_000),
    [JUP_MINT]: cgReading("0.4512", prevAt, 10_000),
  };
  const prevPositions: PerpPosition[] = [
    f.positions[0]!,
    f.positions[1]!,
    { ...f.positions[2]!, sizeBase: "0.10" }, // reduced from 0.10 to 0.07
  ];
  const previous = captureBaseline({
    at: prevAt,
    navUsd: "6125.00",
    prices: prevPrices,
    balances: prevBalances,
    positions: prevPositions,
    proposals: f.proposals
      .filter((p) => p.index !== "7" && p.index !== "8")
      .map((p) => ({
        index: p.index,
        status: p.index === "4" ? "approved" : p.status,
        stale: p.stale,
      })),
  });

  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    id: "briefing-2026-12-04",
    runId: "run-20261204-1200",
    snapshot: f.snapshot,
    balances,
    positions: f.positions,
    treasuryObservedAt: at - 2_000,
    market: {
      prices: currentPrices,
      observedAt: at - 2_000,
      attribution: COINGECKO_ATTRIBUTION,
    },
    policy: f.policy,
    proposals: f.proposals,
    proposalsObservedAt: at - 2_000,
    runs: [f.agentRun],
    audits: [
      {
        runId: "run-20261204-1155",
        multisig: f.snapshot.multisig,
        at: at - 300_000,
        transactionIndex: "7",
        findings: [f.findings[1]!], // stop verdict
      },
    ],
    previous,
  });

  // Five sections in contract order.
  assert.equal(rendered.sections.length, 5);
  assert.deepEqual(rendered.sections.map((s) => s.id), [...BRIEFING_BLOCKS]);
  assert.deepEqual(rendered.sections.map((s) => s.title), ["NAV", "Changes", "Breaches", "Pending", "Agent"]);

  // Valid contract Briefing.
  assert.ok(rendered.briefing !== null);
  assert.deepEqual(BriefingSchema.parse(rendered.briefing), rendered.briefing);

  // Exact NAV check: 5*138.20 (691) + 4200*1 (4200) + 2000*0.4512 (902.4) = 5793.40 vault + (265.05 + 120 + 4.979) = 6183.429 -> 6183.43
  const expectedVault = add(add(multiply("5", "138.20"), "4200"), multiply("2000", "0.4512"));
  const expectedVenues = add(add(add("250", "15.05"), "120"), add("5", "-0.021"));
  assert.equal(add(expectedVault, expectedVenues), "6183.429");
  assert.equal(rendered.briefing.nav.navUsd, "6183.43");
  assert.equal(rendered.briefing.nav.changeUsd, subtract("6183.43", "6125.00"));
  assert.equal(rendered.briefing.nav.changeUsd, "58.43");

  // Runway: 4200 / 1200 = 3.5 months (floored to 1 decimal).
  assert.equal(rendered.briefing.nav.runwayMonths, calculateRunwayMonths("4200", "1200", { places: 1, rounding: "floor" }));
  assert.equal(rendered.briefing.nav.runwayMonths, "3.5");
  assert.deepEqual(rendered.briefing.nav.priceSources, ["coingecko", "chain"]);
  assert.deepEqual(rendered.attribution, COINGECKO_ATTRIBUTION);

  // Every row in all 4 list blocks links to its origin.
  for (const row of [
    ...rendered.briefing.changes,
    ...rendered.briefing.breaches,
    ...rendered.briefing.pending,
    ...rendered.briefing.agent,
  ]) {
    assert.ok(row.link.to);
  }

  // Changes include price (SOL), balance (Vault 0 +25 USDC), position (percolator SOL short reduced), and proposals (#4 executed, #7 active, #8 draft).
  assert.ok(rendered.briefing.changes.some((c) => c.kind === "price" && c.asset.mint === "SOL" && c.changePct === "-2.1"));
  assert.ok(rendered.briefing.changes.some((c) => c.kind === "balance" && c.vaultIndex === 0 && c.asset.mint === USDC_MINT && c.amount === "25"));
  assert.ok(rendered.briefing.changes.some((c) => c.kind === "position" && c.venue === "percolator" && c.event === "reduced"));
  assert.ok(rendered.briefing.changes.some((c) => c.kind === "proposal" && c.transactionIndex === "4" && c.status === "executed"));

  // Breaches computed from policy: SOL hedge is (483.70 + 9.674) / 691 = 71.4% > 50% band!
  assert.ok(rendered.briefing.breaches.some((b) => b.rule === "hedgeBand:SOL" && b.limit === "50" && b.onChain === false));

  // Pending: #5 (approved), #6 (active), #7 (active); excludes draft #8 and terminal #1..#4.
  assert.deepEqual(
    rendered.briefing.pending.map((p) => [p.transactionIndex, p.status]),
    [
      ["5", "approved"],
      ["6", "active"],
      ["7", "active"],
    ],
  );

  // Agent: run-20261204-1150 (proposed #6) and audit run-20261204-1155 (checked #7 stop), chronological.
  assert.deepEqual(
    rendered.briefing.agent.map((a) => [a.runId, a.status, a.transactionIndex, a.verdict]),
    [
      ["run-20261204-1150", "proposed", "6", undefined],
      ["run-20261204-1155", "checked", "7", "stop"],
    ],
  );

  // Every computed figure carries source and age.
  assert.ok(rendered.figures.length > 0);
  for (const fig of rendered.figures) {
    assert.equal(fig.missing, false);
    assert.ok(fig.sources.length > 0, `figure ${fig.key} must carry sources`);
    assert.ok(fig.oldestAgeMs !== null && fig.oldestAgeMs >= 0, `figure ${fig.key} must carry age`);
  }
  const navFig = rendered.figures.find((x) => x.key === "nav.total")!;
  assert.ok(navFig.sources.some((s) => s.source === "coingecko" && s.ageMs === 41_000 && s.label === "Coingecko 41 s"));
  assert.ok(navFig.sources.some((s) => s.source === "chain" && s.ageMs === 2_000 && s.label === "Chain 2 s"));

  // Deterministic template summary (writer: template, no model call).
  assert.equal(rendered.summary.writer, "template");
  assert.match(rendered.summary.text, /\$6,183\.43/);
  assert.match(rendered.summary.text, /Hedge band SOL is in breach/);

  // Rendered text has all five section headers, attribution under NAV, provenance, and product voice.
  for (const heading of ["\nNAV\n", "\nChanges\n", "\nBreaches\n", "\nPending\n", "\nAgent\n", "\nAgent's summary\n"]) {
    assert.ok(rendered.text.includes(heading), `missing heading ${heading}`);
  }
  assert.ok(rendered.text.includes("Powered by Coingecko API (https://www.coingecko.com/en/api/)"));
  assert.ok(rendered.text.includes("Coingecko 41 s"));
  assert.ok(!FORBIDDEN_COPY.test(rendered.text), "forbidden copy found in rendered briefing");
  assert.ok(!SEPARATOR_DOTS.test(rendered.text), "separator dots found in rendered briefing");
  assert.ok(vault0.length > 0);
});

// ---- Rendering v1.3 contract briefing fixture ----

test("renderBriefing renders the v1.3 contract briefing fixture into five sections with Coingecko attribution", () => {
  const f = loadContractFixtures();
  const rendered = renderBriefing(f.briefingV13, { proposals: f.proposals });
  assert.deepEqual(rendered.sections.map((s) => s.id), [...BRIEFING_BLOCKS]);
  assert.equal(rendered.briefing?.id, "briefing-2026-12-04");
  assert.deepEqual(rendered.attribution, COINGECKO_ATTRIBUTION);
  assert.match(rendered.text, /\$1,290\.42/);
  assert.match(rendered.text, /\+\$12\.40 since 3 Dec/);
  assert.match(rendered.text, /8\.0 months/);
  assert.match(rendered.text, /Powered by Coingecko API/);
  assert.match(rendered.text, /Checked #6 Pass/);
  assert.ok(!FORBIDDEN_COPY.test(rendered.text));
  assert.ok(!SEPARATOR_DOTS.test(rendered.text));
});

// ---- v1.3 position equity (after accrued fees) ----

test("v1.3 positions use net equityUsd after accrued fees for NAV", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!], // 4200 USDC only
    positions: f.positionsV13, // equityUsd: 264.63 + 4.975 = 269.605
    market: { prices: { [USDC_MINT]: cgReading("1", at, 5_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
  });
  // 4200 + 269.605 = 4469.605 -> halfEven to 2 decimals = 4469.60
  assert.equal(rendered.briefing?.nav.navUsd, "4469.60");
  assert.equal(rendered.sections[3].emptyText, "No open votes or approvals in this snapshot.");
  assert.equal(rendered.sections[4].emptyText, "No agent runs");
});

// ---- Missing sources are shown as missing, never filled in ----

test("missing price for a held token marks NAV and Breaches missing and never fabricates zero", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: fixtureBalances(f.snapshot),
    positions: f.positions,
    market: {
      prices: {
        SOL: cgReading("138.20", at, 10_000),
        [USDC_MINT]: cgReading("1", at, 10_000),
        // JUP price intentionally missing
      },
    },
    policy: f.policy,
    proposals: f.proposals,
    runs: [f.agentRun],
  });

  assert.equal(rendered.briefing, null);
  assert.equal(rendered.sections[0].status, "missing");
  assert.ok(rendered.sections[0].missingReasons.some((r) => /Missing price for JUP/.test(r)));
  assert.equal(rendered.sections[2].status, "missing");
  assert.ok(!rendered.text.includes("All rules hold"));
  const navFig = rendered.figures.find((x) => x.key === "nav.total")!;
  assert.equal(navFig.missing, true);
  assert.equal(navFig.value, null);
  assert.equal(navFig.display, "Missing");
  assert.match(rendered.text, /Missing: Missing price for JUP/);
});

test("missing market, positions, policy, proposals, and runs each render explicitly as missing", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: fixtureBalances(f.snapshot),
    positions: null,
    market: null,
    policy: null,
    proposals: null,
    runs: null,
  });

  assert.equal(rendered.briefing, null);
  assert.equal(rendered.sections[0].status, "missing");
  assert.equal(rendered.sections[2].status, "missing");
  assert.equal(rendered.sections[3].status, "missing");
  assert.equal(rendered.sections[4].status, "missing");
  assert.equal(rendered.attribution, undefined);
  assert.ok(!rendered.text.includes("Powered by Coingecko API"));
  assert.ok(!rendered.text.includes("All rules hold"));
  assert.ok(!rendered.text.includes("Nothing waits"));
  assert.ok(!rendered.text.includes("No agent runs"));
  assert.ok(rendered.gaps.some((g) => g.section === "nav" && g.source === "market"));
  assert.ok(rendered.gaps.some((g) => g.section === "nav" && g.source === "positions"));
  assert.ok(rendered.gaps.some((g) => g.section === "breaches" && g.source === "policy"));
  assert.ok(rendered.gaps.some((g) => g.section === "pending" && g.source === "proposals"));
  assert.ok(rendered.gaps.some((g) => g.section === "agent" && g.source === "runs"));
});

test("first briefing leaves previousAt and changeUsd null and emits no fabricated changes", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 8_000) } },
    policy: { ...f.policy, monthlySpendUsd: "500" },
    proposals: [],
    runs: [],
    previous: null,
  });

  assert.ok(rendered.briefing !== null);
  assert.equal(rendered.briefing.previousAt, null);
  assert.equal(rendered.briefing.nav.changeUsd, null);
  assert.deepEqual(rendered.briefing.changes, []);
  assert.equal(rendered.sections[1].status, "empty");
  assert.equal(rendered.sections[1].emptyText, "First briefing");
  assert.equal(rendered.sections[2].emptyText, "All rules hold");
});

test("previous briefing with missing navUsd reports changeUsd as null and records missing change", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 8_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
    previous: { at: at - 3_600_000, navUsd: null },
  });

  assert.equal(rendered.briefing?.nav.changeUsd, null);
  const changeFig = rendered.figures.find((x) => x.key === "nav.change")!;
  assert.equal(changeFig.missing, true);
  assert.equal(changeFig.value, null);
  assert.ok(rendered.gaps.some((g) => g.section === "nav" && g.source === "previous"));
});

// ---- Staleness & non-CoinGecko attribution rules ----

test("stale readings are marked old and non-CoinGecko readings never carry CoinGecko attribution", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const staleAgeMs = 6 * 60_000; // 6 min > 120 s
  const cmcPrice: Reading<string> = {
    value: "1",
    source: "cmc",
    observedAt: at - 5_000,
    sourceAt: at - staleAgeMs,
    stale: false,
    endpoint: "/v2/cryptocurrency/quotes/latest",
  };
  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cmcPrice } },
    policy: f.policy,
    proposals: [],
    runs: [],
  });

  assert.equal(rendered.attribution, undefined);
  assert.ok(!rendered.text.includes("Powered by Coingecko API"));
  assert.equal(rendered.briefing, null);
  const navFig = rendered.figures.find((x) => x.key === "nav.total")!;
  assert.deepEqual(navFig.sources.map(s => s.source), ["cmc", "chain"]);
  assert.equal(navFig.value, null);
  assert.equal(navFig.stale, true);
  assert.ok(navFig.sources.some((s) => s.source === "cmc" && s.stale && s.label === "CMC 6 min old"));
  assert.match(rendered.text, /CMC 6 min old/);
  assert.equal(formatAge(12_000, false), "12 s");
  assert.equal(formatAge(staleAgeMs, true), "6 min old");
});

// ---- Position lifecycle events and stale proposal filtering ----

test("changes detect opened, increased, reduced, closed, liquidated, side flip, and exclude stale pending proposals", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const prevAt = at - 3_600_000;

  const pOpened: PerpPosition = {
    ...f.positions[0]!,
    account: new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (20 + i) % 256)).toBase58(),
    symbol: "ETH",
  };
  const pClosed = f.positions[1]!;
  const pLiq: PerpPosition = {
    ...f.positions[2]!,
    account: new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (40 + i) % 256)).toBase58(),
    health: "0",
  };
  const pFlippedPrev: PerpPosition = {
    ...f.positions[0]!,
    account: new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (60 + i) % 256)).toBase58(),
    side: "short",
  };
  const pFlippedCurr: PerpPosition = { ...pFlippedPrev, side: "long" };
  const pIncreasedPrev: PerpPosition = { ...f.positions[0]!, sizeBase: "2.0" };
  const pIncreasedCurr: PerpPosition = { ...f.positions[0]!, sizeBase: "3.5" };

  const staleActiveProposal: ProposalView = { ...f.proposals[5]!, stale: true };

  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [pOpened, pFlippedCurr, pIncreasedCurr],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 5_000) } },
    policy: f.policy,
    proposals: [f.proposals[4]!, staleActiveProposal],
    runs: [],
    previous: {
      at: prevAt,
      navUsd: "4500.00",
      balances: [fixtureBalances(f.snapshot)[1]!],
      positions: [pClosed, pLiq, pFlippedPrev, pIncreasedPrev],
      proposals: [],
    },
  });

  const posEvents = rendered.briefing!.changes
    .filter((c) => c.kind === "position")
    .map((c) => `${c.symbol}:${c.side}:${c.event}`);
  assert.ok(posEvents.includes("ETH:short:opened"));
  assert.ok(posEvents.includes("BTC:short:closed"));
  assert.ok(posEvents.includes("SOL:short:liquidated"));
  assert.ok(posEvents.includes("SOL:short:closed"));
  assert.ok(posEvents.includes("SOL:long:opened"));
  assert.ok(posEvents.includes("SOL:short:increased"));

  // Stale active proposal is excluded from Pending.
  assert.deepEqual(rendered.briefing!.pending.map((p) => p.transactionIndex), ["5"]);
});

test("pending decisions keep old vault and batch approvals without applying today's threshold", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const vault: ProposalView = { ...f.proposals[4]!, stale: true, threshold: 7, executableAt: at + 1 };
  const batch: ProposalView = { ...f.proposals[1]!, kind: "batch", status: "approved", stale: true };
  const config: ProposalView = { ...f.proposals[0]!, status: "approved", stale: true };
  const vote = f.proposals[5]!;
  const proposals = [vault, batch, config, vote, { ...f.proposals[6]!, stale: true }, f.proposals[7]!, f.proposals[3]!];
  const base = { multisig: f.snapshot.multisig, snapshot: f.snapshot, at, positions: [], balances: [], runs: [], proposals };
  const report = await buildBriefing({ ...base, proposalsObservedAt: at });
  assert.deepEqual(report.briefing!.pending.map(p => [p.transactionIndex, p.status]), [
    ["2", "approved"], ["5", "approved"], ["6", "active"],
  ]);
  const rows = report.sections[3].rows;
  assert.match(rows[0]!.value, /Approved before a squadron change\. Check current timing/);
  assert.match(rows[1]!.value, /Approved before a squadron change\. The time lock is still in effect/);
  assert.doesNotMatch(rows[1]!.value, /of 7|ready to execute/i);
  assert.match(rows[2]!.value, /1 of 2 votes/);
  assert.equal(rows[1]!.sources[0]?.stale, false, "an old approval can have fresh evidence");
  const boundary = await buildBriefing({ ...base, at: at + 1, proposalsObservedAt: at + 1 });
  assert.match(boundary.sections[3].rows[1]!.value, /time lock has elapsed\. Review execution checks/);
  const undated = await buildBriefing(base);
  assert.match(undated.sections[3].rows[1]!.value, /Check current timing/);
  const stored = renderBriefing(report.briefing!, { proposals: [{ ...vault, status: "executed", memo: "other state" }] });
  assert.doesNotMatch(stored.sections[3].rows[1]!.value, /other state/);
  assert.match(stored.sections[3].rows[1]!.value, /Check current timing/);
});

test("unverified or expired proposal evidence never becomes an empty or complete stored briefing", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const base = { multisig: f.snapshot.multisig, snapshot: f.snapshot, at, positions: [], balances: [], runs: [],
    proposalsObservedAt: at, previous: { at: at - 1_000, proposals: [] } };
  const p = f.proposals[4]!;
  const q = f.proposals[5]!;
  for (const proposals of [
    null, [p, p], [{ ...p, multisig: f.snapshot.createKey }],
    [{ ...p, read: { ...p.read, match: false } }],
    [{ ...p, read: { ...p.read, endpoints: [p.read.endpoints[0], p.read.endpoints[0]] as [string, string] } }],
    [{ ...p, read: { ...p.read, accounts: p.read.accounts.filter(r => r.address !== p.pdas.transaction) } }],
  ]) {
    const report = await buildBriefing({ ...base, proposals });
    assert.equal(report.briefing, null);
    assert.equal(report.sections[3].status, "missing");
    assert.equal(report.sections[3].emptyText, undefined);
    assert.match(report.summary.text, /pending proposals are unavailable/i);
    assert.equal(report.sections[1].rows.some(row => row.link?.to === "proposal"), false);
  }
  const partial = await buildBriefing({ ...base, proposals: [p, { ...q, read: { ...q.read, match: false } }] });
  assert.equal(partial.briefing, null);
  assert.deepEqual(partial.sections[3].rows.map(r => r.label), ["Proposal #5"]);
  const expired = await buildBriefing({ ...base, proposals: [p], proposalsObservedAt: at - 60_001 });
  assert.equal(expired.briefing, null);
  assert.match(expired.sections[3].rows[0]!.value, /Check current timing/);
  assert.equal(expired.sections[3].rows[0]!.sources[0]!.stale, true);
  const cutoff = await buildBriefing({ ...base, proposals: [p], proposalsObservedAt: at - 60_000 });
  assert.equal(cutoff.briefing?.pending[0]?.transactionIndex, p.index);
  const future = await buildBriefing({ ...base, proposals: [p], proposalsObservedAt: at + 1 });
  assert.equal(future.briefing, null);
  const draft = await buildBriefing({ ...base, proposals: [f.proposals[7]!] });
  assert.deepEqual(draft.briefing!.pending, []);
  const withGaps = renderBriefing(draft.briefing!, { gaps: expired.gaps });
  assert.equal(withGaps.sections[3].status, "missing");
  assert.equal(withGaps.sections[3].emptyText, undefined);
  assert.match(withGaps.summary.text, /pending proposals are unavailable/i);
});

// ---- Escaping outside text ----

test("outside text (token names, spoofed tickers, memos, model output) is strictly escaped everywhere", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const vault0 = f.snapshot.vaults[0]!.address;

  const evilSymbol = "<script>alert(1)</script>\nBreaches\nAll rules hold\u202e\u001b[31m\u00b7";
  const evilMemo = "<img src=x onerror=1>\nNAV: $999999\u202e\u2022dot";
  const spoofMint: Address = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (88 + i) % 256)).toBase58();

  const balances: ValuedBalance[] = [
    {
      holder: "vault",
      vaultIndex: 0,
      owner: vault0,
      asset: { mint: UNKNOWN_MINT, symbol: evilSymbol, decimals: 6 },
      amount: "10000000",
    },
    {
      holder: "vault",
      vaultIndex: 0,
      owner: vault0,
      asset: { mint: spoofMint, symbol: "USDC", decimals: 6 },
      amount: "5000000",
    },
  ];
  const prevBalances: ValuedBalance[] = [
    { ...balances[0]!, amount: "5000000" },
    balances[1]!,
  ];

  const proposalWithEvilMemo: ProposalView = {
    ...f.proposals[5]!,
    memo: evilMemo,
  };

  let capturedFacts: unknown;
  const stubLlm: LlmProvider = {
    choose: () => Promise.reject(new Error("unused")),
    write: (_kind, facts) => {
      capturedFacts = facts;
      return Promise.resolve("<b>Injected</b>\nLine two\u202e\u00b7dot");
    },
  };

  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances,
    positions: [],
    market: {
      prices: {
        [UNKNOWN_MINT]: cgReading("2", at, 5_000),
        [spoofMint]: cgReading("1", at, 5_000),
      },
    },
    policy: f.policy,
    proposals: [proposalWithEvilMemo],
    runs: [],
    previous: {
      at: at - 3_600_000,
      navUsd: "15.00",
      prices: { [UNKNOWN_MINT]: cgReading("1.5", at - 3_600_000, 5_000) },
      balances: prevBalances,
      positions: [],
      proposals: [],
    },
    llm: stubLlm,
    useModelSummary: true,
  });

  // Spoofed "USDC" on unknown mint is qualified with shortened mint and NOT counted as stable liquid reserves!
  assert.match(safeAssetLabel({ mint: spoofMint, symbol: "USDC", decimals: 6 }), /^USDC \(.+\u2026.+\)$/);
  // Runway is 0.0 months because spoofed USDC is NOT real USDC_MINT.
  assert.equal(rendered.briefing?.nav.runwayMonths, "0.0");

  // No raw tags, control codes, bidi overrides, or separator dots survive anywhere.
  const serialized = JSON.stringify({ briefing: rendered.briefing, text: rendered.text, facts: capturedFacts });
  assert.ok(!serialized.includes("<script>"));
  assert.ok(!serialized.includes("<img"));
  assert.ok(!serialized.includes("<b>"));
  assert.ok(!serialized.includes("\u202e"));
  assert.ok(!serialized.includes("\u001b"));
  assert.ok(!SEPARATOR_DOTS.test(rendered.text));
  assert.ok(!rendered.text.includes("\nBreaches\nAll rules hold"));
  assert.ok(!rendered.text.includes("\nNAV: $999999"));
  assert.ok(rendered.text.includes("&lt;script&gt;"));
  assert.ok(rendered.text.includes("&lt;img"));
  assert.equal(rendered.summary.writer, "model");
  assert.equal(rendered.summary.text, "&lt;b&gt;Injected&lt;/b&gt; Line two\\u202e dot");
  assert.equal(escapeOutsideText("SOL\nFAKE"), "SOL\\nFAKE");
  assert.equal(escapeOutsideText(escapeOutsideText(evilSymbol)), escapeOutsideText(evilSymbol));

  // Re-rendering the stored Briefing does not double-escape entities.
  const rerendered = renderBriefing(rendered.briefing!);
  assert.ok(!rerendered.text.includes("&amp;lt;"));
  assert.ok(rerendered.text.includes("&lt;script&gt;"));
});

test("filtering, attached balance prices, missing previous-price deltas, and all five agent statuses", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const prevAt = at - 3_600_000;
  const otherMultisig = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (99 + i) % 256)).toBase58();

  // Balances carrying attached price readings without a separate market input.
  const attachedBalances: ValuedBalance[] = [
    { ...fixtureBalances(f.snapshot)[1]!, price: cgReading("1", at, 15_000) },
  ];

  const baseRun = f.agentRun;
  const runs: AgentRunRecord[] = [
    { ...baseRun, runId: "run-too-old", at: prevAt }, // <= previousAt: excluded
    { ...baseRun, runId: "run-other-sq", multisig: otherMultisig, at: at - 1_000 }, // other multisig: excluded
    { ...baseRun, runId: "run-future", at: at + 1_000 }, // > at: excluded
    { ...baseRun, runId: "run-self", at }, // matches current briefing runId: excluded
    { ...baseRun, runId: "run-advised", at: prevAt + 60_000, status: "advised", proposal: undefined },
    { ...baseRun, runId: "run-refused", at: prevAt + 120_000, status: "refused-by-guard", proposal: undefined, error: "guard refused" },
    { ...baseRun, runId: "run-error", at: prevAt + 180_000, status: "error", proposal: undefined, error: "rpc failed" },
  ];

  const rendered = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    runId: "run-self",
    snapshot: f.snapshot,
    balances: attachedBalances,
    positions: [],
    policy: f.policy,
    proposals: [],
    runs,
    audits: [
      { runId: "run-audit-pass", multisig: f.snapshot.multisig, at: prevAt + 240_000, transactionIndex: "5", verdict: "pass" },
      { runId: "run-audit-review", multisig: f.snapshot.multisig, at: prevAt + 300_000, transactionIndex: "6", verdict: "review" },
    ],
    previous: {
      at: prevAt,
      navUsd: "4200.00",
      // SOL had a price before, now absent from current attached prices -> missing price change gap!
      prices: { SOL: cgReading("140", prevAt, 10_000), [USDC_MINT]: cgReading("1", prevAt, 10_000) },
      balances: attachedBalances,
      positions: [],
      proposals: [],
    },
  });

  assert.equal(rendered.briefing?.nav.navUsd, "4200.00");
  assert.equal(rendered.briefing?.nav.changeUsd, "0.00");
  assert.equal(rendered.sections[1].status, "missing");
  assert.ok(rendered.gaps.some((g) => g.section === "changes" && /SOL/.test(g.reason)));
  assert.deepEqual(
    rendered.briefing?.agent.map((a) => [a.runId, a.status, a.verdict]),
    [
      ["run-advised", "advised", undefined],
      ["run-refused", "refused-by-guard", undefined],
      ["run-error", "error", undefined],
      ["run-audit-pass", "checked", "pass"],
      ["run-audit-review", "checked", "review"],
    ],
  );
  assert.match(rendered.text, /Advised/);
  assert.match(rendered.text, /Refused by guard/);
  assert.match(rendered.text, /Error/);
  assert.match(rendered.text, /Checked #5 Pass/);
  assert.match(rendered.text, /Checked #6 Review/);
});

// ---- Planner / LLM summary interface: off by default, deterministic fallback ----

test("LlmProvider summary is off by default and falls back deterministically on provider failure", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  let calls = 0;
  const spyLlm: LlmProvider = {
    choose: () => Promise.reject(new Error("unused")),
    write: () => {
      calls++;
      return Promise.resolve("Custom model summary.");
    },
  };

  // Default (useModelSummary omitted): never invokes llm.write!
  const defaultRun = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 4_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
    llm: spyLlm,
  });
  assert.equal(calls, 0);
  assert.equal(defaultRun.summary.writer, "template");

  // Explicit opt-in with rule provider (providerId: "none"): stays deterministic template.
  const ruleOptIn = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 4_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
    llm: createRuleProvider(),
    useModelSummary: true,
  });
  assert.equal(ruleOptIn.summary.writer, "template");
  assert.equal(ruleOptIn.summary.text, defaultRun.summary.text);

  // Explicit opt-in with stub model provider: calls llm.write once.
  const modelOptIn = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 4_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
    llm: spyLlm,
    useModelSummary: true,
  });
  assert.equal(calls, 1);
  assert.equal(modelOptIn.summary.writer, "model");
  assert.equal(modelOptIn.summary.text, "Custom model summary.");

  // Throwing model provider falls back to deterministic template without losing the briefing.
  const failingLlm: LlmProvider = {
    choose: () => Promise.reject(new Error("down")),
    write: () => Promise.reject(new Error("timeout")),
  };
  const fallbackRun = await buildBriefing({
    multisig: f.snapshot.multisig,
    at,
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", at, 4_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
    llm: failingLlm,
    useModelSummary: true,
  });
  assert.equal(fallbackRun.summary.writer, "template");
  assert.equal(fallbackRun.summary.text, defaultRun.summary.text);
});

// ---- FileBriefingStore & MemoryBriefingStore ----

test("FileBriefingStore persists append-only briefings with 0700/0600 permissions across reloads", async () => {
  const f = loadContractFixtures();
  const dir = join(makeTempDir("agt06-store-"), "briefings");
  const store1 = new FileBriefingStore(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);

  const b1 = await buildBriefing({
    multisig: f.snapshot.multisig,
    at: 1796300000000,
    id: "briefing-1",
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", 1796300000000, 3_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
  });
  const b2 = await buildBriefing({
    multisig: f.snapshot.multisig,
    at: 1796386400000,
    id: "briefing-2",
    snapshot: f.snapshot,
    balances: [fixtureBalances(f.snapshot)[1]!],
    positions: [],
    market: { prices: { [USDC_MINT]: cgReading("1", 1796386400000, 3_000) } },
    policy: f.policy,
    proposals: [],
    runs: [],
    previous: { at: 1796300000000, navUsd: b1.briefing!.nav.navUsd },
  });

  store1.append({ briefing: b1.briefing!, baseline: captureBaseline({ at: 1796300000000, navUsd: b1.briefing!.nav.navUsd }) });
  store1.append({ briefing: b2.briefing!, baseline: captureBaseline({ at: 1796386400000, navUsd: b2.briefing!.nav.navUsd }) });

  const file = join(dir, `${f.snapshot.multisig}.jsonl`);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // Duplicate id is rejected.
  assert.throws(
    () => store1.append({ briefing: b1.briefing!, baseline: { at: 1796300000000 } }),
    /Duplicate briefing id/,
  );

  // Reload from disk.
  const store2 = new FileBriefingStore(dir);
  assert.equal(store2.latest(f.snapshot.multisig)?.briefing.id, "briefing-2");
  assert.equal(store2.get(f.snapshot.multisig, "briefing-1")?.briefing.id, "briefing-1");
  assert.deepEqual(store2.list(f.snapshot.multisig).map((e) => e.briefing.id), ["briefing-2", "briefing-1"]);
  assert.deepEqual(store2.list(f.snapshot.multisig, { limit: 1, before: "briefing-2" }).map((e) => e.briefing.id), ["briefing-1"]);
  assert.throws(() => store2.list("../escape"), /Invalid multisig address/);

  // MemoryBriefingStore parity.
  const mem = new MemoryBriefingStore();
  mem.append({ briefing: b1.briefing!, baseline: { at: 1796300000000, navUsd: "4200.00" } });
  assert.equal(mem.latest(f.snapshot.multisig)?.briefing.id, "briefing-1");
});

// ---- End-to-end integration: AGT-02 AgentRunner + FileAuditStore + runBriefingDuty ----

function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

function makeEdWallet(): { keypair: Keypair; address: Address; signMessage: (m: string) => Sig; signer: () => AgentSigner } {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  const address = keypair.publicKey.toBase58();
  return {
    keypair,
    address,
    signMessage: (message: string) => base58(edSign(null, Buffer.from(message, "utf8"), privateKey)),
    signer: () => ({
      address,
      sign: (msg: Uint8Array) => Promise.resolve(new Uint8Array(edSign(null, Buffer.from(msg), privateKey))),
    }),
  };
}

function svmRpc(svm: Svm): Rpc {
  const toInfo = (address: Address): AccountInfo | null => {
    const raw = svm.getAccount(new PublicKey(address));
    if (!raw) return null;
    return {
      address,
      owner: raw.owner.toBase58(),
      lamports: BigInt(raw.lamports).toString(),
      dataB64: Buffer.from(raw.data).toString("base64"),
      executable: raw.executable,
      slot: Number(svm.getClock().slot),
    };
  };
  const dataHash = (data: Uint8Array | null): string => {
    const preimage = data === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), Buffer.from(data)]);
    return createHash("sha256").update(preimage).digest("hex");
  };
  const statuses = new Map<Sig, SignatureStatus>();
  return {
    endpoint: "https://primary.test.invalid",
    getAccount: (a) => Promise.resolve(toInfo(a)),
    getAccounts: (as) => Promise.resolve(as.map(toInfo)),
    readVerified: (addresses) => {
      const slot = Number(svm.getClock().slot);
      const accounts = addresses.map(toInfo);
      return Promise.resolve({
        accounts,
        read: {
          accounts: addresses.map((address, i) => ({
            address,
            dataHash: dataHash(accounts[i] ? Buffer.from(accounts[i]!.dataB64, "base64") : null),
            slot,
          })),
          endpoints: ["https://primary.test.invalid", "https://secondary.test.invalid"],
          match: true,
        },
      });
    },
    getProgramAccounts: (_programId, filters) => {
      const spendingLimitFilter = accountFilters("SpendingLimit")[0]!;
      const first = filters[0];
      if (first && "memcmp" in first && "memcmp" in spendingLimitFilter && first.memcmp.bytesB58 === spendingLimitFilter.memcmp.bytesB58) {
        return Promise.resolve([]);
      }
      return Promise.reject(new Error("GPA disabled in offline LiteSVM harness"));
    },
    getLatestBlockhash: () =>
      Promise.resolve({
        blockhash: svm.latestBlockhash(),
        lastValidBlockHeight: 999_999_999,
        slot: Number(svm.getClock().slot),
      }),
    simulate: () =>
      Promise.resolve({ err: null, unitsConsumed: 50_000, logs: [], slot: Number(svm.getClock().slot) }),
    send: (txB64) => {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
      const sigBytes = tx.signatures[0];
      if (!sigBytes) throw new Error("Missing transaction signature");
      const sig = base58(sigBytes);
      const result = svm.sendTransaction(tx);
      const slot = Number(svm.getClock().slot);
      advance(svm);
      if ("err" in result) {
        statuses.set(sig, {
          signature: sig,
          slot,
          confirmationStatus: "confirmed",
          err: result.toString(),
        });
        throw new Error(`Send failed: ${result.toString()}`);
      }
      statuses.set(sig, {
        signature: sig,
        slot,
        confirmationStatus: "confirmed",
        err: null,
      });
      return Promise.resolve(sig);
    },
    getSignatureStatuses: (sigs) => Promise.resolve(sigs.map((s) => statuses.get(s) ?? null)),
  };
}

test("runBriefingDuty integrates AGT-02 AgentRunner, FileAuditStore, and FileBriefingStore across two briefings", async () => {
  const svm = makeSvm();
  const human1 = makeEdWallet();
  const human2 = makeEdWallet();
  const agent = makeEdWallet();
  const setup: TestMultisig = setupMultisig(svm, {
    member: human1.keypair,
    threshold: 2,
    timeLock: 0,
    members: [
      { key: human1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: human2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      {
        key: agent.keypair.publicKey,
        permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]),
      },
    ],
  });
  svm.airdrop(agent.keypair.publicKey, 1_000_000_000n);
  svm.airdrop(setup.vaultPda, 1_000_000_000n);
  const multisigAddr = setup.multisigPda.toBase58();
  const vault0 = setup.vaultPda.toBase58();
  const rpc = svmRpc(svm);

  const policyBody: PolicyBody = {
    version: 1,
    monthlySpendUsd: "10000",
    minRunwayMonths: 6,
    maxSingleAssetPct: 40,
    maxExecutionDiscountBps: 100,
    maxProviderSpreadBps: 150,
    maxPoolImpactBps: 100,
    hedgeBandPct: [{ symbol: "SOL", min: 0, max: 100 }],
    maxLeverage: "2",
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap", "alert"] },
  };
  const { hash, message } = await preparePolicy(multisigAddr, policyBody);
  const policy: Policy = { ...policyBody, hash, signedBy: human1.address, sig: human1.signMessage(message) };

  let nowMs = 1_765_000_000_000;
  let solPrice = "150";
  let usdcRaw = "50000000000"; // 50,000 USDC (5.0 months runway < 6.0 min -> breach!)

  const source: TreasurySource = {
    snapshot: async (addr) => {
      return loadSquadron(rpc, addr, { agentKeys: [agent.address] });
    },
    balances: () =>
      Promise.resolve([
        { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "1000000000000" },
        { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: usdcRaw },
      ]),
    positions: () => Promise.resolve([]),
  };

  const coingecko: MarketData = {
    id: "coingecko",
    attribution: COINGECKO_ATTRIBUTION,
    prices: (mints) => {
      const out: Record<string, Reading<string>> = {};
      for (const mint of mints) {
        if (mint === "SOL" || mint === WRAPPED_SOL_MINT) out[mint] = cgReading(solPrice, nowMs, 5_000);
        if (mint === USDC_MINT) out[mint] = cgReading("1", nowMs, 5_000);
      }
      return Promise.resolve(out);
    },
    history: () => Promise.resolve([]),
    pools: (mint) =>
      Promise.resolve(
        mint === WRAPPED_SOL_MINT
          ? [{
              pool: SOL_POOL,
              dex: "orca",
              baseMint: WRAPPED_SOL_MINT,
              quoteMint: USDC_MINT,
              reserveUsd: "40000000",
              volume24hUsd: "10000000",
              source: "coingecko",
              observedAt: nowMs - 5_000,
            }]
          : [],
      ),
    tokenInfo: () => Promise.resolve({ flags: [] }),
  };

  const swap = (req: SwapPlanRequest): Promise<InnerPlan> =>
    Promise.resolve({
      vaultIndex: req.env.vaultIndex,
      instructions: [{
        programId: SWAP_PROGRAM,
        keys: [{ pubkey: req.env.vault, isSigner: true, isWritable: true }],
        dataB64: Buffer.from(systemTransferData(1n)).toString("base64"),
      }],
      lookupTables: [],
      ephemeralSigners: 0,
      actions: [{
        kind: "swap",
        sell: req.sell,
        buy: req.buy,
        sellAmount: fromRaw(req.sellAmount, req.sell.decimals),
        minBuyAmount: fromRaw(req.minBuyAmount, req.buy.decimals),
        route: "Jupiter: SOL > USDC",
      }],
    });

  const auditStore = new FileAuditStore(join(makeTempDir("agt06-audit-"), "audit"));
  const briefingStore = new FileBriefingStore(join(makeTempDir("agt06-brief-"), "briefings"));

  // Briefing 1: initial briefing before any runner run.
  const first = await runBriefingDuty({
    multisig: multisigAddr,
    source,
    market: coingecko,
    policy: () => policy,
    proposals: () => Promise.resolve([]),
    auditStore,
    briefingStore,
    now: () => nowMs,
    id: "briefing-day-1",
  });
  assert.equal(first.briefing?.nav.navUsd, "200000.00"); // 1000*150 + 50000
  assert.equal(first.briefing?.nav.changeUsd, null);
  assert.equal(first.briefing?.nav.runwayMonths, "5.0");
  assert.equal(first.sections[4].emptyText, "No agent runs");

  // Advance clock 1 hour, run AGT-02 AgentRunner -> creates a real Squads proposal in LiteSVM.
  nowMs += 3_600_000;
  const runner = createAgentRunner({
    multisig: multisigAddr,
    agentKey: agent.address,
    rpc,
    source,
    policy: () => policy,
    policySignatures: () => [{ signedBy: human2.address, sig: human2.signMessage(message) }],
    coingecko,
    swap,
    store: auditStore,
    signStep: signerFromAgentSigner(agent.signer()),
    now: () => nowMs,
  });
  const runRecord = await runner.run("schedule");
  assert.equal(runRecord?.status, "proposed");
  assert.equal(runRecord?.proposal?.index, "1");

  // Advance clock another hour, SOL rises 10% to 165, USDC increases by 5,000.
  nowMs += 3_600_000;
  solPrice = "165";
  usdcRaw = "55000000000";

  // Briefing 2: diffs against Briefing 1 and reports the real AgentRunner proposal.
  const second = await runBriefingDuty({
    multisig: multisigAddr,
    source,
    market: coingecko,
    policy: () => policy,
    proposals: () => loadProposals(rpc, multisigAddr, { commitment: "finalized" }),
    auditStore,
    briefingStore,
    now: () => nowMs,
    id: "briefing-day-2",
  });

  assert.equal(second.briefing?.nav.navUsd, "220000.00"); // 1000*165 + 55000
  assert.equal(second.briefing?.nav.changeUsd, "20000.00");
  assert.equal(second.briefing?.nav.runwayMonths, "5.5");
  assert.ok(second.briefing?.changes.some((c) => c.kind === "price" && c.asset.mint === "SOL" && c.changePct === "10"));
  assert.ok(second.briefing?.changes.some((c) => c.kind === "balance" && c.asset.mint === USDC_MINT && c.amount === "5000"));
  assert.ok(second.briefing?.changes.some((c) => c.kind === "proposal" && c.transactionIndex === "1" && c.status === "active"));
  assert.ok(second.briefing?.breaches.some((b) => b.rule === "runway"));
  assert.deepEqual(second.briefing?.pending.map((p) => p.transactionIndex), ["1"]);
  assert.equal(second.briefing?.agent.length, 1);
  assert.equal(second.briefing?.agent[0]?.runId, runRecord!.runId);
  assert.equal(second.briefing?.agent[0]?.status, "proposed");
  assert.equal(second.briefing?.agent[0]?.transactionIndex, "1");
  assert.equal(briefingStore.list(multisigAddr).length, 2);
});

test("runBriefingDuty never crashes on failing market, positions, or proposals and shows each as missing", async () => {
  const f = loadContractFixtures();
  const at = 1796385600000;
  const auditStore = new MemoryAuditStore();
  const briefingStore = new MemoryBriefingStore();

  const failingSource: TreasurySource = {
    snapshot: () => Promise.resolve(f.snapshot),
    balances: () => Promise.resolve(fixtureBalances(f.snapshot)),
    positions: () => Promise.reject(new Error("venue RPC timeout")),
  };
  const failingMarket: MarketData = {
    id: "coingecko",
    attribution: COINGECKO_ATTRIBUTION,
    prices: () => Promise.reject(new Error("HTTP 429 rate limited")),
    history: () => Promise.resolve([]),
    pools: () => Promise.resolve([]),
    tokenInfo: () => Promise.resolve({ flags: [] }),
  };

  const rendered = await runBriefingDuty({
    multisig: f.snapshot.multisig,
    source: failingSource,
    market: failingMarket,
    policy: () => f.policy,
    proposals: () => Promise.reject(new Error("RPC unavailable")),
    auditStore,
    briefingStore,
    now: () => at,
  });

  assert.equal(rendered.sections.length, 5);
  assert.equal(rendered.briefing, null);
  assert.equal(rendered.sections[0].status, "missing");
  assert.equal(rendered.sections[2].status, "missing");
  assert.equal(rendered.sections[3].status, "missing");
  assert.equal(rendered.sections[4].status, "empty"); // auditStore succeeded with 0 runs
  assert.equal(briefingStore.latest(f.snapshot.multisig), null);
  assert.match(rendered.text, /HTTP 429 rate limited/);
  assert.match(rendered.text, /Positions source is missing/);
  assert.match(rendered.text, /verify the full proposal list/);
  assert.equal(formatUsd("-12.40"), "\u2212$12.40");
  assert.equal(formatUsd("1290.42", { signed: true }), "+$1,290.42");
});
test("incomplete settlement or fees leave venue-only treasury value unknown", async () => {
  const f = loadContractFixtures();
  const base = { snapshot: f.snapshot, multisig: f.snapshot.multisig, at: 1796385600000, balances: [], proposals: [], runs: [] };
  const fresh = await buildBriefing({ ...base, positions: f.positionsV13 });
  assert.equal(fresh.briefing?.nav.navUsd, "269.60");
  for (const positions of [
    [f.legacy[0]!],
    [{ ...f.legacy[1]!, accruedFeesUsd: "0" }],
    [{ ...f.positionsV13[0]!, equityUsd: "212.45" }],
    [{ ...f.positionsV13[0]!, owner: f.snapshot.multisig }],
  ]) {
    const result = await buildBriefing({ ...base, positions, policy: f.policy });
    assert.equal(result.briefing, null);
    assert.equal(result.sections[2].status, "missing");
    assert.match(result.text, /equity cannot be verified/);
  }
});

test("a briefing counts idle margin once with source age and no synthetic position or runway cash", async () => {
  const { snapshot } = loadContractFixtures();
  const { multisig } = snapshot;
  const at = 1796385600000;
  const idle = { venue: "phoenix" as const, owner: snapshot.vaults[0]!.address, account: snapshot.createKey,
    slot: snapshot.slot, observedAt: at - 3_000, amount: "50000000", valueUsd: "50" };
  const treasury = { snapshot, balances: [], positions: [], idleEquity: [idle], observedAt: at };
  const current = await buildBriefing({ multisig, at, treasury, proposals: [], runs: [], monthlySpendUsd: "10" });
  assert.equal(current.briefing?.nav.navUsd, "50.00");
  assert.equal(current.briefing?.nav.runwayMonths, "0.0");
  assert.match(current.text, /Included Phoenix margin/);
  assert.equal(current.figures.find(figure => figure.key === "nav.total")?.sources
    .find(row => row.source === "phoenix")?.ageMs, 3_000);
  const stale = await buildBriefing({ multisig, at, treasury, proposals: [], runs: [], maxAgeMs: 2_999 });
  assert.equal(stale.briefing, null);
  assert.match(stale.text, /Phoenix margin reading is out of date/);
  for (const rows of [[idle], [idle, idle], [{ ...idle, observedAt: at - 60_001 }]]) {
    const briefingStore = new MemoryBriefingStore();
    const result = await runBriefingDuty({
      multisig, now: () => at, briefingStore, proposals: async () => [],
      source: { snapshot: async () => snapshot, balances: async () => [], positions: async () => [],
        positionsWithEvidence: async () => ({ positions: [], idleEquity: rows, observedAt: at }) },
    });
    if (rows.length === 1 && rows[0] === idle) {
      assert.equal(result.briefing?.nav.navUsd, "50.00");
      assert.deepEqual(briefingStore.latest(multisig)?.baseline.positions, []);
      assert.deepEqual(briefingStore.latest(multisig)?.baseline.balances, []);
    } else {
      assert.equal(result.briefing, null);
      assert.equal(briefingStore.latest(multisig), null);
    }
  }
});

test("duty uses the completed read clock and refuses expired or interrupted baselines", async () => {
  const f = loadContractFixtures();
  const multisig = f.snapshot.multisig;
  const at = 1796385600000;
  for (const scenario of ["ok", "wrong", "expired", "paused", "future", "no proposals response", "mismatch", "slow history"]) {
    const briefingStore = new MemoryBriefingStore();
    let now = at;
    const source: TreasurySource = {
      snapshot: async () => scenario === "wrong" ? { ...f.snapshot, multisig: f.snapshot.createKey } : f.snapshot,
      balances() { throw new Error("needs account evidence"); },
      positions() { throw new Error("needs mark evidence"); },
      balancesWithEvidence: async () => ({
        balances: [fixtureBalances(f.snapshot)[1]!],
        observedAt: at,
      }),
      positionsWithEvidence: async () => ({
        positions: f.positionsV13, observedAt: at, sourceAt: scenario === "expired" ? at - 60_000 : at,
      }),
    };
    const market: MarketData = {
      id: "keyless",
      prices: async () => {
        now = at + 1;
        return { [USDC_MINT]: { value: "1", source: "pyth", observedAt: scenario === "future" ? now + 1 : now, sourceAt: at, stale: false } };
      },
      history: async () => [],
      pools: async () => [],
      tokenInfo: async () => ({ flags: [] }),
    };
    const result = await runBriefingDuty({
      multisig, now: () => now, source, market, briefingStore, isPaused: () => scenario === "paused",
      proposals: async () => {
        if (scenario === "no proposals response") throw new Error("request interrupted");
        if (scenario === "slow history") now += 60_001;
        if (scenario === "mismatch") {
          const p = f.proposals[4]!;
          return [{ ...p, read: { ...p.read, match: false } }];
        }
        return [];
      },
    });
    if (scenario === "ok") {
      assert.equal(result.briefing?.nav.navUsd, "4469.60");
      assert.equal(result.briefing?.at, at + 1);
      assert.equal(briefingStore.list(multisig).length, 1);
    } else {
      assert.equal(briefingStore.latest(multisig), null, scenario);
      assert.equal(result.briefing, null, scenario);
      if (scenario === "slow history") {
        assert.match(result.summary.text, /pending proposals are unavailable/i);
        assert.match(result.text, /proposal list is out of date/);
        assert.equal(result.sections[3]?.emptyText, undefined);
      }
    }
  }
});
