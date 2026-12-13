/** Build-time inputs for the two readers in liveProvider. No raw proof
 * documents enter the application graph or its source maps. */
import { discoveryPlan } from "@opensquadron/squads";
import { VENUE_GATES } from "@opensquadron/venues";

export const DISCOVERY_GATE = "proof/gates/d1.json";
export const STARTUP_GATE_PATHS = [...Object.values(VENUE_GATES).map(gate => gate.path), DISCOVERY_GATE];

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const stringOrNull = (value: unknown) => typeof value === "string" ? value : null;

function venue(value: unknown): unknown {
  // gateReasons rejects every non-object, including null. A malformed identity
  // must stay present so that the reader cannot accept a lower priority one.
  if (!record(value)) return null;
  const identity = ["gate", "task", "format"].find(key => Object.hasOwn(value, key));
  const status = stringOrNull(value.status);
  const result: Fields = { status };
  if (identity) result[identity] = stringOrNull(value[identity]);
  if (value.kind === "simulation") result.kind = value.kind;
  if (Object.hasOwn(value, "reason")) {
    const reason = stringOrNull(value.reason);
    // Even a pass is invalid with a malformed reason. Only failed or skipped
    // results display a valid reason.
    if (!reason?.trim() || status?.toLowerCase() !== "pass") result.reason = reason;
  }
  return result;
}

function section(fields: Fields) {
  return { order: fields.order, limits: fields.limits };
}

function discovery(value: unknown): unknown {
  // Validate *before* filtering. Invalid limits and even a malformed unused
  // host must still block discovery. Omitted settings remain runtime defaults.
  const plan = discoveryPlan(value);
  if (!record(value)) return null;
  const result: Fields = { gate: value.gate, status: value.status };
  if (plan.source === "default") return result;
  Object.assign(result, section(value));
  if (record(value.endpoints)) {
    result.endpoints = Object.fromEntries(Object.entries(value.endpoints).flatMap(([host, entry]) => {
      // The reader looks up URL.hostname. A full URL or a query string is
      // unreachable here and may carry private endpoint configuration.
      try {
        if (new URL("https://" + host).hostname === host && record(entry)) return [[host, section(entry)]];
      } catch { /* Not a hostname. */ }
      return [];
    }));
  }
  return result;
}

/** Missing files stay missing. Unreadable files and malformed discovery
 * configuration stop the build. Invalid venue JSON keeps the registry's
 * original invalid-JSON refusal without embedding any of the broken file. */
export function startupGateInputs(read: (path: string) => string | null): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const path of STARTUP_GATE_PATHS) {
    const text = read(path);
    if (text === null) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      if (path === DISCOVERY_GATE) throw new Error("Invalid discovery gate JSON");
      inputs[path] = "";
      continue;
    }
    inputs[path] = JSON.stringify(path === DISCOVERY_GATE ? discovery(value) : venue(value));
  }
  return inputs;
}
