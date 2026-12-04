/**
 * Data shapes of the four ChatGPT cards C1 to C4 (PLAN section 2 "Layer 3", section 3.8). A card is a
 * self-contained HTML template that renders its tool's `structuredContent` with text-only DOM writes,
 * makes no outside request and stays under `CARD_MAX_BYTES`.
 */
import { z } from "zod";
import {
  AddressSchema,
  DecodedActionSchema,
  ExactSchema,
  ExposureLineSchema,
  FindingSchema,
  FindingVerdictSchema,
  PerpSymbolSchema,
  ProposalStatusSchema,
  RiskFlagSchema,
  SideSchema,
  SimulationCheckSchema,
  U64Schema,
  UnixMsSchema,
  VenueIdSchema,
} from "../core/index.ts";
import type {
  Address,
  DecodedAction,
  Exact,
  ExposureLine,
  Finding,
  FindingVerdict,
  PerpSymbol,
  ProposalStatus,
  ProposalView,
  RiskFlag,
  SimulationCheck,
  U64,
  UnixMs,
  VenueId,
} from "../core/index.ts";
import { PolicyEvaluationSchema } from "./policy.ts";
import type { PolicyEvaluation } from "./policy.ts";
import { DraftIdSchema, DraftRequestSchema, PerpOrderOpSchema, VaultIndexSchema } from "./tools.ts";
import type { DraftRequest, PerpOrderOp } from "./tools.ts";
import { canonicalJson } from "./canonical.ts";

// ---- types ----

export type CardId = "treasury" | "proposal" | "risk" | "draft";
/** Market-data attribution shown on a card, for example CoinGecko's. */
export interface Attribution {
  text: string;
  url: string;
}
export interface AllocationLine {
  asset: string;
  valueUsd: Exact;
  sharePct: Exact;
}
/** C1: NAV, reserves, runway, allocation bars, breach pills, pending count. */
export interface TreasuryCard {
  kind: "treasury";
  multisig: Address;
  name?: string;
  navUsd: Exact;
  liquidReservesUsd: Exact;
  monthlySpendUsd?: Exact;
  runwayMonths?: Exact;
  allocation: AllocationLine[];
  /** Evaluations in state `breach` only. */
  breaches: PolicyEvaluation[];
  pendingCount: number;
  attribution?: Attribution;
  link: string;
  observedAt: UnixMs;
}
/** C2: decoded actions, intelligence verdict, approvals, status. */
export interface ProposalCard {
  kind: "proposal";
  multisig: Address;
  index: U64;
  status: ProposalStatus;
  proposalKind: ProposalView["kind"];
  creator: Address;
  byAgent: boolean;
  /** The agent run behind the proposal, from its `agent:<runId>` memo. */
  runId?: string;
  actions: DecodedAction[];
  flags: RiskFlag[];
  /** The worst verdict of `findings`. */
  verdict: FindingVerdict;
  findings: Finding[];
  approvals: { approved: number; rejected: number; threshold: number };
  executableAt?: UnixMs;
  link: string;
  observedAt: UnixMs;
}
export interface HedgePoint {
  spotUsd: Exact;
  /** Signed: negative is short. */
  perpUsd: Exact;
  netUsd: Exact;
  /** Share of spot exposure hedged, in percent. */
  hedgePct: Exact;
  /** Inside the policy's hedge band; absent when the policy has no band for the symbol. */
  inBand?: boolean;
}
export interface HedgeSimulation {
  symbol: PerpSymbol;
  venue: VenueId;
  side: "long" | "short";
  op: PerpOrderOp;
  notionalUsd: Exact;
  feeUsd: Exact;
  band?: { min: number; max: number };
  before: HedgePoint;
  after: HedgePoint;
}
/** C3: policy checks, exposure, hedge simulation before and after. */
export interface RiskCard {
  kind: "risk";
  multisig: Address;
  evaluations: PolicyEvaluation[];
  exposure: ExposureLine[];
  hedge?: HedgeSimulation;
  attribution?: Attribution;
  link: string;
  observedAt: UnixMs;
}
/** C4: a prepared transfer, swap or perp order with decoded actions and verdict. */
export interface DraftCard {
  kind: "draft";
  draftId: string;
  multisig: Address;
  vaultIndex: number;
  request: DraftRequest;
  actions: DecodedAction[];
  verdict: FindingVerdict;
  findings: Finding[];
  simulation?: SimulationCheck;
  /** `agent`: press-and-hold submits through the agent key. `wallet`: no active agent member; `link` opens the web app with the draft. */
  submitWith: "agent" | "wallet";
  link: string;
  expiresAt: UnixMs;
  observedAt: UnixMs;
}
export type CardData = TreasuryCard | ProposalCard | RiskCard | DraftCard;

// ---- runtime constants ----

export const CARD_IDS = ["treasury", "proposal", "risk", "draft"] as const satisfies readonly CardId[];
/** Each card template stays under this size in bytes. */
export const CARD_MAX_BYTES = 300_000;
export const CARD_TEMPLATES = {
  treasury: "ui://opensquadron/treasury.html",
  proposal: "ui://opensquadron/proposal.html",
  risk: "ui://opensquadron/risk.html",
  draft: "ui://opensquadron/draft.html",
} as const satisfies Record<CardId, string>;
export const CARD_TEMPLATE_MIME = "text/html+skybridge";

const VERDICT_RANK: Record<FindingVerdict, number> = { pass: 0, review: 1, stop: 2 };
/** The worst verdict of a set of findings; `pass` when there are none. */
export function worstVerdict(findings: readonly Pick<Finding, "verdict">[]): FindingVerdict {
  let worst: FindingVerdict = "pass";
  for (const f of findings) if (VERDICT_RANK[f.verdict] > VERDICT_RANK[worst]) worst = f.verdict;
  return worst;
}

/**
 * Path of the web link that opens a draft (`/s/<multisig>/draft#d=<base64url of canonicalJson(request)>`).
 * The draft rides in the fragment, so it never reaches a server log; the web app rebuilds and decodes it on
 * the device before anyone signs.
 */
export function draftPath(multisig: Address, request: DraftRequest): string {
  return `/s/${multisig}/draft#d=${base64url(canonicalJson(request))}`;
}
/** Reads the `d` fragment parameter back; null when it is missing or not a valid `DraftRequest`. */
export function parseDraftFragment(fragment: string): DraftRequest | null {
  const m = /(?:^#?|&)d=([A-Za-z0-9_-]+)/.exec(fragment);
  if (!m?.[1]) return null;
  try {
    const r = DraftRequestSchema.safeParse(JSON.parse(fromBase64url(m[1])));
    return r.success ? (r.data as DraftRequest) : null;
  } catch {
    return null;
  }
}
function base64url(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromBase64url(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

// ---- schemas ----

const Count = z.int().nonnegative();
const Pct = z.int().min(0).max(100);

export const CardIdSchema = z.enum(CARD_IDS);
export const AttributionSchema = z.object({ text: z.string().min(1), url: z.url() });
export const AllocationLineSchema = z.object({ asset: z.string().min(1), valueUsd: ExactSchema, sharePct: ExactSchema });
export const TreasuryCardSchema = z.object({
  kind: z.literal("treasury"),
  multisig: AddressSchema,
  name: z.string().optional(),
  navUsd: ExactSchema,
  liquidReservesUsd: ExactSchema,
  monthlySpendUsd: ExactSchema.optional(),
  runwayMonths: ExactSchema.optional(),
  allocation: z.array(AllocationLineSchema),
  breaches: z.array(PolicyEvaluationSchema),
  pendingCount: Count,
  attribution: AttributionSchema.optional(),
  link: z.url(),
  observedAt: UnixMsSchema,
});
export const ProposalCardSchema = z.object({
  kind: z.literal("proposal"),
  multisig: AddressSchema,
  index: U64Schema,
  status: ProposalStatusSchema,
  proposalKind: z.enum(["vault", "config", "batch"]),
  creator: AddressSchema,
  byAgent: z.boolean(),
  runId: z.string().min(1).optional(),
  actions: z.array(DecodedActionSchema),
  flags: z.array(RiskFlagSchema),
  verdict: FindingVerdictSchema,
  findings: z.array(FindingSchema),
  approvals: z.object({ approved: Count, rejected: Count, threshold: z.int().min(1).max(65535) }),
  executableAt: UnixMsSchema.optional(),
  link: z.url(),
  observedAt: UnixMsSchema,
});
export const HedgePointSchema = z.object({
  spotUsd: ExactSchema,
  perpUsd: ExactSchema,
  netUsd: ExactSchema,
  hedgePct: ExactSchema,
  inBand: z.boolean().optional(),
});
export const HedgeSimulationSchema = z.object({
  symbol: PerpSymbolSchema,
  venue: VenueIdSchema,
  side: SideSchema,
  op: PerpOrderOpSchema,
  notionalUsd: ExactSchema,
  feeUsd: ExactSchema,
  band: z.object({ min: Pct, max: Pct }).optional(),
  before: HedgePointSchema,
  after: HedgePointSchema,
});
export const RiskCardSchema = z.object({
  kind: z.literal("risk"),
  multisig: AddressSchema,
  evaluations: z.array(PolicyEvaluationSchema),
  exposure: z.array(ExposureLineSchema),
  hedge: HedgeSimulationSchema.optional(),
  attribution: AttributionSchema.optional(),
  link: z.url(),
  observedAt: UnixMsSchema,
});
export const DraftCardSchema = z.object({
  kind: z.literal("draft"),
  draftId: DraftIdSchema,
  multisig: AddressSchema,
  vaultIndex: VaultIndexSchema,
  request: DraftRequestSchema,
  actions: z.array(DecodedActionSchema),
  verdict: FindingVerdictSchema,
  findings: z.array(FindingSchema),
  simulation: SimulationCheckSchema.optional(),
  submitWith: z.enum(["agent", "wallet"]),
  link: z.url(),
  expiresAt: UnixMsSchema,
  observedAt: UnixMsSchema,
});
export const CardDataSchema = z.discriminatedUnion("kind", [TreasuryCardSchema, ProposalCardSchema, RiskCardSchema, DraftCardSchema]);
