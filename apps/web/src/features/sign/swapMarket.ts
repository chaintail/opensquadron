import type { Policy } from "@opensquadron/contracts/agentic";
import { checkMarket } from "@opensquadron/intel";
import type { MarketInputs } from "@opensquadron/intel";
import type { SwapAction } from "@opensquadron/swap";
import { FRESH_MS } from "../intel/model.ts";
import type { PriceGate } from "../intel/priceGate.ts";
import { samePriceRisk } from "../intel/priceGate.ts";
import { bpsText } from "../swap/model.ts";
import { LOCAL_ONLY, policyIdentity } from "../swap/policy.ts";

export interface SigningGate extends PriceGate {
  blocked?: boolean;
  policy?: string | null;
}

export function sameSigningRisk(reviewed: SigningGate, current: SigningGate) {
  return !reviewed.blocked && !current.blocked && reviewed.policy === current.policy && samePriceRisk(reviewed, current);
}

interface Inputs {
  action: SwapAction;
  device: PriceGate;
  personal: number;
  localOnly: boolean;
  prices: MarketInputs["prices"];
  pools: MarketInputs["pools"];
  policy: Policy | null | undefined;
  now: number;
}

/** Keep the existing device warning and add the same paid/received, depth and spread checks as creation. */
export function signingGate({ action, device, personal, localOnly, prices, pools, policy, now }: Inputs): SigningGate {
  const pin = policyIdentity(policy ?? null);
  const refuse = (message: string): SigningGate => ({ state: "stop", message, key: message, policy: pin, blocked: true });
  if (policy === undefined || (localOnly && policy)) return refuse("The squadron policy could not be verified. Check the connection and try again.");
  const tolerance = policy?.maxExecutionDiscountBps ?? personal;
  try {
    const [minimum, depth, spread] = checkMarket({
      actions: [action], prices, pools, maxAgeMs: FRESH_MS, now, toleranceBps: tolerance,
      maxPoolImpactBps: policy?.maxPoolImpactBps, maxProviderSpreadBps: policy?.maxProviderSpreadBps,
    });
    if (policy && (!minimum?.inputs.referenceMinBuyAmount || minimum.verdict === "stop")) {
      return refuse("The minimum received cannot be verified within the squadron’s " + bpsText(tolerance) + " tolerance.");
    }
    const depthWarning = depth?.verdict === "review" ? depth.inputs.reserveUsd
      ? "The trade is " + depth.inputs.tradeSharePct + "% of this pool." : "No fresh pool depth for this pair." : "";
    const spreadWarning = spread?.verdict === "review" ? spread.code === "PROVIDER_SPREAD_HIGH"
      ? "Price providers disagree." : "No second price source to compare." : "";
    const scope = localOnly ? LOCAL_ONLY : policy ? "Squadron tolerance " + bpsText(tolerance) + "." : "";
    const message = [scope, device.message, depthWarning, spreadWarning].filter(Boolean).join(" ");
    const state = device.state === "stop" ? "stop" : device.state === "review" || depthWarning || spreadWarning ? "review" : device.state;
    const risk = [pin, personal, tolerance, device.state, device.state === "pass" ? null : device.key,
      depthWarning, depthWarning && depth?.inputs, spreadWarning, spreadWarning && spread?.inputs];
    return { state, key: JSON.stringify(risk), message, policy: pin };
  } catch {
    return refuse("The market checks could not be verified. Try again.");
  }
}
