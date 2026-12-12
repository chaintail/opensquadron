/**
 * Release builds: quotes from the market's venue (Jupiter Perps or Phoenix) over the endpoint pair from settings, and the same pair
 * for the signing path's two-endpoint reads. No key is needed; both endpoints are public RPC or the
 * server's `/v1/rpc` proxy as the person configured them.
 */
import "../../../data/live/runtime.ts";
import { SolanaRpc } from "@opensquadron/solana";
import { createJupiterReader } from "@opensquadron/venue-jupiter";
import { quote as phoenixQuote } from "@opensquadron/venue-phoenix";
import { verifiedRpc } from "../../../data/live/verified.ts";
import { createBroadcastPair } from "../../../data/live/broadcast.ts";
import type { HedgeEngine } from "./types.ts";

export class EndpointPairMissing extends Error {
  constructor() {
    super("Two independent endpoints are needed to sign");
    this.name = "EndpointPairMissing";
  }
}

export function createLiveEngine(pair: readonly [string, string] | null): HedgeEngine {
  const reader = createJupiterReader();
  const rpc = () => {
    if (!pair) throw new EndpointPairMissing();
    return new SolanaRpc([...pair]);
  };
  const broadcastPair = () => {
    if (!pair) throw new EndpointPairMissing();
    return createBroadcastPair(pair);
  };
  return {
    quote: (request, market) => {
      // Both hosted and direct modes get the executable quote entirely from the device's pair.
      const ctx = { rpc: verifiedRpc(rpc(), new AbortController().signal), now: Date.now() };
      return market.venue === "phoenix" ? phoenixQuote(ctx, request) : reader.quote(ctx, request);
    },
    rpc,
    async registration(vault) {
      return (await import("./onboard.ts")).registrationState(rpc(), vault);
    },
    broadcastPair,
    now: () => Date.now(),
    confirmPollMs: 1000,
  };
}
