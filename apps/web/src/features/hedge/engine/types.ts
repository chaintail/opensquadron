import type { HedgeRequest, PerpMarket, PerpQuote, Rpc } from "@opensquadron/contracts";
import type { BroadcastPairClients } from "../../../data/live/broadcast.ts";
import type { FundingRead } from "./funding.ts";

/**
 * Where the planner gets a quote and the device-local RPC for the signing path. Development builds
 * use the fixture chain (./fixture.ts); release builds use the live venue and the endpoint pair from
 * settings (./live.ts).
 */
export interface HedgeEngine {
  quote(request: HedgeRequest, market: PerpMarket): Promise<PerpQuote>;
  /** A fresh client over the two endpoints the signing path compares. */
  rpc(): Rpc;
  registration(vault: string): Promise<FundingRead>;
  /** Optional single-attempt endpoint pair for the shared web broadcaster. */
  broadcastPair?(): BroadcastPairClients;
  now(): number;
  /** How long to wait between signature status reads. */
  confirmPollMs: number;
}
