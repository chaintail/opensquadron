/**
 * The states each card file asks to render ("States to render" of `docs/design/screens/cut23/C1` to `C4`), as
 * tool results. They feed the fixture renderer and the tests; no entry point exports them, so none reaches a
 * release build. Every entry is checked against the contract schemas by `cards.test.ts`.
 */
import type { CardData, CardId, DraftCard, ProposalCard, RiskCard, TreasuryCard } from "@opensquadron/contracts/agentic";
import type { DecodedAction, Finding, Reading } from "@opensquadron/contracts";
import { draftPath } from "@opensquadron/contracts/agentic";
import type { DraftUi } from "./client/views.ts";

/** 3 Dec 2026 14:02:12 UTC: the clock of every render; renders run in UTC so the card reads "14:02". */
export const STATE_NOW = Date.UTC(2026, 11, 3, 14, 2, 12);
const OBSERVED = STATE_NOW - 12_000;

const MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const CREATOR = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const AGENT = "5Fq2mKzXw3HpTcYb8nVdA7rLe4uJgQs9RtZxCvEyWd8K";
const RECIPIENT = "7xKpDZPVjJ6w7q5s3Y9u8bYb2QoJ4Fx1kT6nVhC93Rm2";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const VAULT = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";
const PERP_ACCOUNT = "Bv4ySC3Wh1PWGVGcSSzHnVcuaUK9BLA7AbH21mv1fa2F";
const LINK = `https://opensquadron.pages.dev/s/${MULTISIG}`;
const SOL = { mint: "SOL" as const, symbol: "SOL", decimals: 9 };
const USDC = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };

/** The attribution the listing prescribes (section 3 of `docs/listings/coingecko-attribution.md`). */
const ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" };

const reading = (value: string, source: Reading<string>["source"], ageMs: number): Reading<string> => ({
  value,
  source,
  observedAt: STATE_NOW - ageMs,
  sourceAt: STATE_NOW - ageMs - 2000,
  stale: false,
  endpoint: source === "coingecko" ? "/onchain/simple/networks/solana/token_price" : "/v1/price",
});

function finding(check: string, verdict: Finding["verdict"], title: string, inputs: Record<string, string>, sources: Reading<string>[] = []): Finding {
  return { check, verdict, title, inputs, sources };
}

// ---- C1 ----

const treasury: TreasuryCard = {
  kind: "treasury",
  multisig: MULTISIG,
  name: "Desk treasury",
  navUsd: "319.53",
  liquidReservesUsd: "59.84",
  monthlySpendUsd: "11.50",
  runwayMonths: "5.2",
  allocation: [
    { asset: "SOL", valueUsd: "259.69", sharePct: "81.3" },
    { asset: "USDC", valueUsd: "59.84", sharePct: "18.7" },
  ],
  breaches: [
    { rule: "singleAsset:SOL", state: "breach", current: "81.3", limit: "60", onChain: false },
    { rule: "runway", state: "breach", current: "5.2", limit: "6", onChain: false },
  ],
  pendingCount: 2,
  attribution: ATTRIBUTION,
  link: LINK,
  observedAt: OBSERVED,
};

const nineAssets: TreasuryCard["allocation"] = [
  { asset: "SOL", valueUsd: "1810.40", sharePct: "42.1" },
  { asset: "USDC", valueUsd: "900.00", sharePct: "20.9" },
  { asset: "JUP", valueUsd: "610.25", sharePct: "14.2" },
  { asset: "JTO", valueUsd: "355.10", sharePct: "8.3" },
  { asset: "BONK", valueUsd: "210.75", sharePct: "4.9" },
  { asset: "WIF", valueUsd: "150.00", sharePct: "3.5" },
  { asset: "PYTH", valueUsd: "132.50", sharePct: "3.1" },
  { asset: "RAY", valueUsd: "80.20", sharePct: "1.9" },
  { asset: "ORCA", valueUsd: "50.80", sharePct: "1.1" },
];

// ---- C2 ----

const swapAction: DecodedAction = { kind: "swap", sell: SOL, buy: USDC, sellAmount: "1.0000", minBuyAmount: "127.53", route: "Orca" };
const swapSources = [reading("130.05", "coingecko", 12_000), reading("130.00", "cmc", 8_000)];
const stopFinding = finding("market.swapMinimum", "stop", "Minimum received is under the reference by more than the tolerance", { underReferencePct: "1.9", tolerancePct: "0.50" }, swapSources);
const passFinding = finding("market.swapMinimum", "pass", "Minimum received is within the tolerance of the reference", { underReferencePct: "0.1", tolerancePct: "0.50" }, swapSources);
const extraPass = (n: number): Finding[] =>
  Array.from({ length: n }, (_, i) => finding(`extra.${i}`, "pass", `Check ${i + 1}`, {}));

const proposal: ProposalCard = {
  kind: "proposal",
  multisig: MULTISIG,
  index: "7",
  status: "active",
  proposalKind: "vault",
  creator: CREATOR,
  byAgent: false,
  actions: [swapAction],
  flags: [],
  verdict: "stop",
  findings: [stopFinding, finding("market.poolDepth", "pass", "Pool depth is far above the trade", { tradeSharePct: "0.003" }), ...extraPass(9)],
  approvals: { approved: 1, rejected: 0, threshold: 2 },
  link: `${LINK}/p/7`,
  observedAt: OBSERVED,
};

const transferActions: DecodedAction[] = [
  { kind: "transfer", asset: USDC, from: VAULT, to: RECIPIENT, amount: "5.00" },
];

const transferFindings = [
  finding("recipient.novelty", "review", "First payment to an address in the supplied history window", { recipients: JSON.stringify([RECIPIENT]) }),
  finding("treasury.share", "pass", "Treasury share is within the threshold", { sharePct: "4" }),
];

const manyActions: DecodedAction[] = [
  swapAction,
  { kind: "token.account.create", detail: "USDC account for the vault" },
  { kind: "memo", detail: "Rebalance 3 Dec" },
];

// ---- C3 ----

const risk: RiskCard = {
  kind: "risk",
  multisig: MULTISIG,
  evaluations: [
    { rule: "singleAsset:SOL", state: "breach", current: "81.3", limit: "60", onChain: false },
    { rule: "runway", state: "breach", current: "5.2", limit: "6", onChain: false },
    { rule: "hedgeBand:SOL", state: "pass", current: "35", limit: "50", onChain: false },
    { rule: "leverage", state: "pass", current: "1.2", limit: "2", onChain: false },
    { rule: "agentDailyProposals", state: "pass", current: "1", limit: "3", onChain: false },
    { rule: "threshold", state: "pass", current: "2", limit: "2", onChain: true },
    { rule: "timeLock", state: "pass", current: "60", limit: "60", onChain: true },
    { rule: "agentPermission", state: "pass", current: "1", limit: "1", onChain: true },
  ],
  exposure: [
    { asset: "SOL", spotUsd: "259.69", perpUsd: "0", netUsd: "259.69", grossUsd: "259.69", navSharePct: "81.3" },
    { asset: "USDC", spotUsd: "59.84", perpUsd: "0", netUsd: "59.84", grossUsd: "59.84", navSharePct: "18.7" },
  ],
  hedge: {
    symbol: "SOL",
    venue: "jupiter",
    side: "short",
    op: "open",
    notionalUsd: "130.00",
    feeUsd: "0.07",
    band: { min: 50, max: 65 },
    before: { spotUsd: "259.69", perpUsd: "0", netUsd: "259.69", hedgePct: "0", inBand: false },
    after: { spotUsd: "259.69", perpUsd: "-130.00", netUsd: "129.69", hedgePct: "50", inBand: true },
  },
  attribution: ATTRIBUTION,
  link: LINK,
  observedAt: OBSERVED,
};

// ---- C4 ----

const draft: DraftCard = {
  kind: "draft",
  draftId: "dr_9c9605f8b93993ee",
  multisig: MULTISIG,
  vaultIndex: 0,
  request: { tool: "draft_transfer", args: { multisig: MULTISIG, mint: USDC_MINT, to: RECIPIENT, amount: "5" } },
  actions: transferActions,
  verdict: "review",
  findings: transferFindings,
  simulation: { scope: "innerAsVault", verdict: "confirmed", unitsConsumed: 41250, diffs: [] },
  submitWith: "agent",
  link: "",
  expiresAt: STATE_NOW + 272_000,
  observedAt: OBSERVED,
};
draft.link = `https://opensquadron.pages.dev${draftPath(MULTISIG, draft.request)}&expiresAt=${draft.expiresAt}`;

const stopDraft: DraftCard = {
  ...draft,
  request: { tool: "draft_swap", args: { multisig: MULTISIG, sellMint: "SOL", buyMint: USDC_MINT, sellAmount: "1.0000" } },
  actions: [swapAction],
  verdict: "stop",
  findings: [stopFinding],
};
stopDraft.link = `https://opensquadron.pages.dev${draftPath(MULTISIG, stopDraft.request)}&expiresAt=${stopDraft.expiresAt}`;

const perpDraft: DraftCard = {
  ...draft,
  request: { tool: "draft_perp_order", args: { multisig: MULTISIG, symbol: "SOL", side: "short", op: "open", notionalUsd: "130.00" } },
  actions: [{ kind: "perp.open", venue: "jupiter", market: "SOL-PERP", side: "short", sizeUsd: "130.00", limitPrice: "129.60", settle: "keeper", account: PERP_ACCOUNT }],
  verdict: "pass",
  findings: [finding("market.perpLimit", "pass", "Limit price is within the tolerance of the reference", { adversePct: "0.2" }, [reading("129.86", "coingecko", 12_000)])],
};
perpDraft.link = `https://opensquadron.pages.dev${draftPath(MULTISIG, perpDraft.request)}&expiresAt=${perpDraft.expiresAt}`;

const holding: DraftUi = { ack: false, phase: "holding", hold: 0.5 };
const submitted: DraftUi = { ack: false, phase: "done", hold: 0, result: { index: "11", link: `${LINK}/p/11` } };
const failed: DraftUi = { ack: false, phase: "failed", hold: 0, reason: "Code already used." };

export interface CardState {
  card: CardId;
  data: CardData;
  /** The draft card's own state (what the person did), handed over as the host's widget state. */
  ui?: DraftUi;
}

export const STATES: Record<string, CardState> = {
  "c1-default": { card: "treasury", data: treasury },
  "c1-all-hold": { card: "treasury", data: { ...treasury, breaches: [] } },
  "c1-no-spend": { card: "treasury", data: { ...treasury, monthlySpendUsd: undefined, runwayMonths: undefined, breaches: treasury.breaches.slice(0, 1) } },
  "c1-no-pending": { card: "treasury", data: { ...treasury, pendingCount: 0 } },
  "c1-many-assets": { card: "treasury", data: { ...treasury, navUsd: "4299.00", liquidReservesUsd: "900.00", allocation: nineAssets, runwayMonths: "8.0" } },
  "c1-no-attribution": { card: "treasury", data: { ...treasury, attribution: undefined } },
  "c2-stop": { card: "proposal", data: proposal },
  "c2-pass": { card: "proposal", data: { ...proposal, index: "8", verdict: "pass", findings: [passFinding, ...extraPass(11)], approvals: { approved: 0, rejected: 0, threshold: 2 } } },
  "c2-review": { card: "proposal", data: { ...proposal, index: "9", actions: transferActions, verdict: "review", findings: transferFindings, flags: [] } },
  "c2-agent": { card: "proposal", data: { ...proposal, index: "10", byAgent: true, creator: AGENT, runId: "run-20261203-1355", verdict: "pass", findings: [passFinding], approvals: { approved: 0, rejected: 0, threshold: 2 } } },
  "c2-locked": { card: "proposal", data: { ...proposal, verdict: "pass", findings: [passFinding], status: "approved", approvals: { approved: 2, rejected: 0, threshold: 2 }, executableAt: STATE_NOW + 3 * 60_000 } },
  "c2-executed": { card: "proposal", data: { ...proposal, verdict: "pass", findings: [passFinding], status: "executed", approvals: { approved: 2, rejected: 0, threshold: 2 } } },
  "c2-rejected": { card: "proposal", data: { ...proposal, status: "rejected", approvals: { approved: 0, rejected: 2, threshold: 2 } } },
  "c2-many-lines": { card: "proposal", data: { ...proposal, actions: [...manyActions, swapAction, { kind: "memo", detail: "Second note" }], verdict: "pass", findings: [passFinding] } },
  "c3-default": { card: "risk", data: risk },
  "c3-all-hold": { card: "risk", data: { ...risk, evaluations: risk.evaluations.map((e) => ({ ...e, state: "pass" as const })), hedge: undefined } },
  "c3-outside-band": { card: "risk", data: { ...risk, hedge: { ...risk.hedge!, notionalUsd: "40.00", after: { ...risk.hedge!.after, perpUsd: "-40.00", netUsd: "219.69", hedgePct: "15", inBand: false } } } },
  "c3-rebalance": { card: "risk", data: { ...risk, evaluations: risk.evaluations.filter((e) => e.rule !== "runway"), hedge: undefined } },
  "c3-no-attribution": { card: "risk", data: { ...risk, attribution: undefined } },
  "c4-review": { card: "draft", data: draft },
  "c4-holding": { card: "draft", data: draft, ui: holding },
  "c4-submitted": { card: "draft", data: draft, ui: submitted },
  "c4-failed": { card: "draft", data: draft, ui: failed },
  "c4-stop": { card: "draft", data: stopDraft },
  "c4-stop-ack": { card: "draft", data: stopDraft, ui: { ack: true, phase: "idle", hold: 0 } },
  "c4-pass": { card: "draft", data: perpDraft },
  "c4-contradicted": { card: "draft", data: { ...draft, simulation: { scope: "innerAsVault", verdict: "contradicted", diffs: [] } } },
  "c4-wallet": { card: "draft", data: { ...draft, submitWith: "wallet" } },
  "c4-expired": { card: "draft", data: { ...draft, expiresAt: STATE_NOW - 1000 } },
};

export interface RenderSpec {
  /** The file name without extension, "C1-c360-day-default". */
  name: string;
  state: keyof typeof STATES;
  width: 360 | 560 | 760;
  theme: "day" | "night";
}

const R = (name: string, state: string, width: 360 | 560 | 760, theme: "day" | "night" = "day"): RenderSpec => ({ name, state, width, theme });

/** The "Renders" line of each card file, name for name. */
export const RENDERS: RenderSpec[] = [
  R("C1-c360-day-default", "c1-default", 360),
  R("C1-c560-day-default", "c1-default", 560),
  R("C1-c760-day-default", "c1-default", 760),
  R("C1-c560-night-default", "c1-default", 560, "night"),
  R("C1-c360-day-all-hold", "c1-all-hold", 360),
  R("C1-c360-day-no-spend", "c1-no-spend", 360),
  R("C1-c560-day-many-assets", "c1-many-assets", 560),
  R("C1-c360-day-no-attribution", "c1-no-attribution", 360),
  R("C2-c360-day-stop", "c2-stop", 360),
  R("C2-c560-day-stop", "c2-stop", 560),
  R("C2-c760-day-stop", "c2-stop", 760),
  R("C2-c560-night-stop", "c2-stop", 560, "night"),
  R("C2-c360-day-pass", "c2-pass", 360),
  R("C2-c360-day-review", "c2-review", 360),
  R("C2-c360-day-agent", "c2-agent", 360),
  R("C2-c360-day-locked", "c2-locked", 360),
  R("C2-c360-day-executed", "c2-executed", 360),
  R("C2-c360-day-many-lines", "c2-many-lines", 360),
  R("C3-c360-day-default", "c3-default", 360),
  R("C3-c560-day-default", "c3-default", 560),
  R("C3-c760-day-default", "c3-default", 760),
  R("C3-c560-night-default", "c3-default", 560, "night"),
  R("C3-c360-day-all-hold", "c3-all-hold", 360),
  R("C3-c360-day-outside-band", "c3-outside-band", 360),
  R("C3-c360-day-rebalance", "c3-rebalance", 360),
  R("C4-c360-day-review", "c4-review", 360),
  R("C4-c560-day-review", "c4-review", 560),
  R("C4-c760-day-review", "c4-review", 760),
  R("C4-c560-night-review", "c4-review", 560, "night"),
  R("C4-c360-day-holding", "c4-holding", 360),
  R("C4-c360-day-submitted", "c4-submitted", 360),
  R("C4-c360-day-failed", "c4-failed", 360),
  R("C4-c360-day-stop", "c4-stop", 360),
  R("C4-c360-day-stop-ack", "c4-stop-ack", 360),
  R("C4-c360-day-contradicted", "c4-contradicted", 360),
  R("C4-c360-day-wallet", "c4-wallet", 360),
  R("C4-c360-day-expired", "c4-expired", 360),
];
