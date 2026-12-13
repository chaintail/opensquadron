/**
 * Reads the G-S1 gate result (`proof/gates/s1.json`) and enforces its DEX allow-list.
 *
 * Pure and browser-safe: callers supply the parsed gate JSON so this module does no
 * filesystem I/O and runs identically in web, server, and agent environments.
 */
import type { Address } from "@opensquadron/contracts";
import { isValidAddress } from "./bytes.ts";
import {
  DEFAULT_QUOTE_PATH,
  DEFAULT_SWAP_INSTRUCTIONS_PATH,
  GATE_JUPITER_HOST,
  RECOMMENDED_EXECUTE_HEAP_BYTES,
  SwapRefusalError,
} from "./types.ts";
import type {
  AllowedDexEntry,
  JupiterQuoteResponse,
  SwapGatePolicy,
  SwapRefusal,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function gateFailure(reason: string): never {
  throw new SwapRefusalError({
    code: "GATE_UNAVAILABLE",
    message: `G-S1 swap gate unavailable: ${reason}`,
    reason,
  });
}

function normalizeStatus(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function parseDexList(raw: unknown, fieldName: string): AllowedDexEntry[] {
  if (!Array.isArray(raw)) {
    gateFailure(`${fieldName} must be an array`);
  }
  const out: AllowedDexEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) gateFailure(`${fieldName} entry must be an object`);
    const programId = item.programId;
    const label = item.label;
    if (!isValidAddress(programId)) {
      gateFailure(`${fieldName} entry carries an invalid programId`);
    }
    if (typeof label !== "string" || !label.trim()) {
      gateFailure(`${fieldName} entry carries an empty DEX label`);
    }
    const routes = Array.isArray(item.routes)
      ? item.routes.filter((r): r is string => typeof r === "string" && r.length > 0)
      : [];
    const maxInvokeLevel =
      typeof item.maxInvokeLevel === "number" && Number.isInteger(item.maxInvokeLevel)
        ? item.maxInvokeLevel
        : null;
    out.push({
      programId,
      label: label.trim(),
      routes,
      maxInvokeLevel,
    });
  }
  return out;
}

/**
 * Parses and validates the G-S1 gate file (`proof/gates/s1.json`).
 * Fails closed (`SwapRefusalError` with code `GATE_UNAVAILABLE`) when the gate is missing,
 * failed, simulated-only, malformed, keyed, or contains no passing DEX programs.
 */
export function parseSwapGate(gate: unknown): SwapGatePolicy {
  if (gate === null || gate === undefined) {
    gateFailure("proof/gates/s1.json is missing");
  }
  if (!isRecord(gate)) {
    gateFailure("proof/gates/s1.json must be a JSON object");
  }
  if (gate.gate !== "G-S1") {
    gateFailure(`expected gate G-S1, received ${String(gate.gate ?? "none")}`);
  }
  if (gate.kind === "simulation") {
    gateFailure("simulation evidence cannot enable live swaps");
  }
  const status = normalizeStatus(gate.status);
  if (status !== "pass") {
    gateFailure(`gate status is ${String(gate.status ?? "missing")}`);
  }

  let host = GATE_JUPITER_HOST;
  let quotePath = DEFAULT_QUOTE_PATH;
  let swapInstructionsPath = DEFAULT_SWAP_INSTRUCTIONS_PATH;
  if (gate.jupiter !== undefined) {
    if (!isRecord(gate.jupiter)) gateFailure("jupiter endpoint block must be an object");
    if (typeof gate.jupiter.host !== "string" || !gate.jupiter.host.trim()) {
      gateFailure("jupiter.host must be a nonempty hostname");
    }
    if (gate.jupiter.keyNeeded !== false) {
      gateFailure("jupiter.keyNeeded must be false for keyless swaps");
    }
    if (typeof gate.jupiter.quotePath !== "string" || !gate.jupiter.quotePath.startsWith("/")) {
      gateFailure("jupiter.quotePath must start with /");
    }
    if (
      typeof gate.jupiter.swapInstructionsPath !== "string" ||
      !gate.jupiter.swapInstructionsPath.startsWith("/")
    ) {
      gateFailure("jupiter.swapInstructionsPath must start with /");
    }
    host = gate.jupiter.host.trim();
    if (host !== GATE_JUPITER_HOST) {
      gateFailure(`unexpected endpoint in historical G-S1 evidence, expected ${GATE_JUPITER_HOST} is permitted, got ${host}`);
    }
    if (gate.jupiter.quotePath !== DEFAULT_QUOTE_PATH || gate.jupiter.swapInstructionsPath !== DEFAULT_SWAP_INSTRUCTIONS_PATH) {
      gateFailure("G-S1 endpoint evidence changed");
    }
    quotePath = gate.jupiter.quotePath;
    swapInstructionsPath = gate.jupiter.swapInstructionsPath;
  }

  const failedEntries =
    gate.dexProgramsFailed === undefined ? [] : parseDexList(gate.dexProgramsFailed, "dexProgramsFailed");
  const failedProgramIds = new Set<Address>(failedEntries.map((e) => e.programId));
  const failedLabels = new Set<string>(failedEntries.map((e) => e.label));

  const passedRaw = parseDexList(gate.dexProgramsPassed, "dexProgramsPassed");
  const allowedDexes = passedRaw.filter(
    (e) => !failedProgramIds.has(e.programId) && !failedLabels.has(e.label),
  );
  if (allowedDexes.length === 0) {
    gateFailure("dexProgramsPassed contains no allowed DEX programs");
  }

  const allowedLabels = new Set<string>(allowedDexes.map((e) => e.label));
  const allowedProgramIds = new Set<Address>(allowedDexes.map((e) => e.programId));

  let recommendedHeapBytes = RECOMMENDED_EXECUTE_HEAP_BYTES;
  if (isRecord(gate.routes)) {
    for (const key of ["direct", "routed"] as const) {
      const route = gate.routes[key];
      if (isRecord(route) && typeof route.heapFrameBytes === "number" && Number.isInteger(route.heapFrameBytes)) {
        if (route.heapFrameBytes >= 32_768 && route.heapFrameBytes <= 262_144 && route.heapFrameBytes % 1024 === 0) {
          recommendedHeapBytes = Math.max(recommendedHeapBytes, route.heapFrameBytes);
        }
      }
    }
  }

  return {
    gate: "G-S1",
    host,
    baseUrl: `https://${host}`,
    quotePath,
    swapInstructionsPath,
    keyNeeded: false,
    allowedDexes,
    allowedLabels,
    allowedProgramIds,
    failedProgramIds,
    failedLabels,
    recommendedHeapBytes,
  };
}

export interface RouteAllowListCheck {
  readonly ok: boolean;
  readonly routeLabels: readonly string[];
  readonly disallowedDexes: readonly string[];
  readonly allowedProgramIds: readonly Address[];
  readonly refusal?: Extract<SwapRefusal, { code: "DEX_NOT_ALLOWED" }>;
}

/** Extracts ordered unique DEX labels from a Jupiter quote's `routePlan`. */
export function extractRouteLabels(quote: Pick<JupiterQuoteResponse, "routePlan">): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const step of quote.routePlan ?? []) {
    const raw = step?.swapInfo?.label;
    const label = typeof raw === "string" && raw.trim() ? raw.trim() : "(unlabeled)";
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

/**
 * Checks whether every DEX hop in a Jupiter quote belongs to the G-S1 allow-list.
 * Returns a typed `DEX_NOT_ALLOWED` refusal when any hop is unlabeled or outside the allow-list.
 */
export function checkRouteAllowList(
  quote: Pick<JupiterQuoteResponse, "routePlan">,
  policy: SwapGatePolicy,
): RouteAllowListCheck {
  const routeLabels = extractRouteLabels(quote);
  const allowedDexes = [...policy.allowedLabels];
  if (routeLabels.length === 0) {
    const refusal: Extract<SwapRefusal, { code: "DEX_NOT_ALLOWED" }> = {
      code: "DEX_NOT_ALLOWED",
      message: "Route contains no DEX hops matching the G-S1 allow-list",
      disallowedDexes: ["(empty route)"],
      routeLabels: [],
      allowedDexes,
    };
    return { ok: false, routeLabels: [], disallowedDexes: ["(empty route)"], allowedProgramIds: [], refusal };
  }

  const disallowedDexes = routeLabels.filter(
    (label) => !policy.allowedLabels.has(label) || policy.failedLabels.has(label),
  );
  if (disallowedDexes.length > 0) {
    const refusal: Extract<SwapRefusal, { code: "DEX_NOT_ALLOWED" }> = {
      code: "DEX_NOT_ALLOWED",
      message: `Route uses DEX outside the G-S1 allow-list: ${disallowedDexes.join(", ")} (allowed: ${allowedDexes.join(", ")})`,
      disallowedDexes,
      routeLabels,
      allowedDexes,
    };
    return { ok: false, routeLabels, disallowedDexes, allowedProgramIds: [], refusal };
  }

  const programIds = [
    ...new Set(
      policy.allowedDexes
        .filter((d) => routeLabels.includes(d.label))
        .map((d) => d.programId),
    ),
  ];
  return { ok: true, routeLabels, disallowedDexes: [], allowedProgramIds: programIds };
}

/** Throws `SwapRefusalError` (`DEX_NOT_ALLOWED`) if any hop of `quote` is outside the G-S1 allow-list. */
export function assertRouteAllowed(
  quote: Pick<JupiterQuoteResponse, "routePlan">,
  policy: SwapGatePolicy,
): { routeLabels: readonly string[]; allowedProgramIds: readonly Address[] } {
  const check = checkRouteAllowList(quote, policy);
  if (!check.ok) {
    throw new SwapRefusalError(check.refusal!);
  }
  return { routeLabels: check.routeLabels, allowedProgramIds: check.allowedProgramIds };
}

/**
 * Verifies that a built Jupiter swap instruction's accounts include the expected allow-listed
 * DEX program IDs for the quoted route and contain no G-S1 failed DEX program ID.
 */
export function assertSwapInstructionProgramsAllowed(
  accountKeys: readonly Address[],
  routeLabels: readonly string[],
  policy: SwapGatePolicy,
): Address[] {
  const keySet = new Set<Address>(accountKeys);
  const failedFound = [...policy.failedProgramIds].filter((id) => keySet.has(id));
  if (failedFound.length > 0) {
    throw new SwapRefusalError({
      code: "DEX_NOT_ALLOWED",
      message: `Swap instruction references a G-S1 failed DEX program: ${failedFound.join(", ")}`,
      disallowedDexes: failedFound,
      routeLabels,
      allowedDexes: [...policy.allowedLabels],
      disallowedProgramIds: failedFound,
    });
  }

  const matchedPrograms: Address[] = [];
  for (const label of routeLabels) {
    const entries = policy.allowedDexes.filter((e) => e.label === label);
    const hit = entries.find((e) => keySet.has(e.programId));
    if (!hit) {
      throw new SwapRefusalError({
        code: "DEX_NOT_ALLOWED",
        message: `Swap instruction accounts do not include the allow-listed program for ${label}`,
        disallowedDexes: [label],
        routeLabels,
        allowedDexes: [...policy.allowedLabels],
      });
    }
    if (!matchedPrograms.includes(hit.programId)) {
      matchedPrograms.push(hit.programId);
    }
  }
  return matchedPrograms;
}

/** Known Jupiter on-chain IDL `Swap` enum label -> Jupiter API `routePlan[].swapInfo.label` aliases. */
const IDL_TO_API_DEX_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  OneIntro: ["1DEX", "OneIntro"],
  MSwap: ["M Swap", "MSwap"],
  SarosDlmm: ["Saros DLMM", "SarosDlmm"],
  SolFi: ["SolFi", "SolFi V2"],
  GoonFi: ["GoonFi", "GoonFi V2"],
  Flux: ["FluxBeam", "Flux"],
  Step: ["StepN", "Step"],
});

/**
 * Cross-checks the venue labels decoded from the binary Jupiter instruction data against the
 * G-S1 allow-list so a mismatched or tampered instruction cannot smuggle a disallowed DEX.
 */
export function assertDecodedVenuesAllowed(
  decodedVenues: readonly string[],
  routeLabels: readonly string[],
  policy: SwapGatePolicy,
): void {
  const disallowed: string[] = [];
  for (const venue of decodedVenues) {
    const candidates = IDL_TO_API_DEX_ALIASES[venue] ?? [venue];
    const allowed = candidates.some((c) => policy.allowedLabels.has(c) && !policy.failedLabels.has(c));
    if (!allowed && !disallowed.includes(venue)) {
      disallowed.push(venue);
    }
  }
  if (disallowed.length > 0) {
    throw new SwapRefusalError({
      code: "DEX_NOT_ALLOWED",
      message: `Decoded swap instruction uses DEX outside the G-S1 allow-list: ${disallowed.join(", ")}`,
      disallowedDexes: disallowed,
      routeLabels,
      allowedDexes: [...policy.allowedLabels],
    });
  }
}
