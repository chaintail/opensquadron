import type { Finding } from "@opensquadron/contracts";
import { isPerp, isSwap, marketFindings } from "./marketChecks.ts";
import { bpsText } from "./model.ts";

export type GateInputs = Pick<Parameters<typeof marketFindings>[0], "actions" | "prices" | "markets" | "now" | "toleranceBps">;
export interface PriceGate {
  state: "none" | "pending" | "pass" | "review" | "stop";
  /** Only for comparing what the signer acknowledged in memory. Never persisted or logged. */
  key: string;
  message: string;
}

function level(finding: Finding) {
  return finding.verdict === "stop" ? 2 : finding.verdict === "review" ? 1 : 0;
}

/** Advisory check of the displayed minimum or limit against fresh direct prices. No remote opinion or transaction input. */
export function priceGate(inputs: GateInputs, pending = false, readFailed = false): PriceGate {
  const { actions, toleranceBps } = inputs;
  const trades = actions.filter(a => isSwap(a) || isPerp(a));
  if (!trades.length) return { state: "none", key: "", message: "" };
  if (pending) return { state: "pending", key: "", message: "Checking prices…" };
  const checks = marketFindings(inputs).filter(f => ["market.swapMinimum", "market.perpLimit", "market.unavailable"].includes(f.check));
  const worst = checks.sort((a, b) => level(b) - level(a))[0];
  const state = worst?.verdict === "stop" ? "stop" : readFailed || !worst || worst.verdict !== "pass" ? "review" : "pass";
  const subject = worst?.check === "market.perpLimit" ? "The limit price" : "The minimum received";
  const message = state === "stop" ? subject + " is outside your " + bpsText(toleranceBps) + " price tolerance. Check the trade before signing."
    : state === "review" ? "Current prices could not be verified. Check the trade independently before signing." : "";
  const identity = checks.map(f => [f.check, f.verdict, f.inputs, f.sources.filter((_, i) => i === 0 || i === Number(f.inputs.sellCount)).map(r => [r.source, r.value])]);
  return { state, key: JSON.stringify([state, toleranceBps, trades, identity]), message };
}

export function needsPriceAck(gate: PriceGate) {
  return gate.state === "stop" || gate.state === "review";
}

/** Allow a fresh Pass to replace a Pass. Any material change to acknowledged risk requires a new review. */
export function samePriceRisk(shown: PriceGate, current: PriceGate): boolean {
  return shown.state !== "pending" && shown.state === current.state && (!needsPriceAck(current) || shown.key === current.key);
}
