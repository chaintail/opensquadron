/**
 * @opensquadron/agent / briefing: server-only exports.
 *
 * Append-only file briefing persistence and the briefing duty runner live here and never reach a
 * browser bundle.
 */
export * from "./index.ts";
export {
  BaselineProposalStateSchema,
  BriefingBaselineSchema,
  FileBriefingStore,
  MemoryBriefingStore,
  StoredBriefingSchema,
} from "./store.ts";
export { runBriefingDuty } from "./duty.ts";
export type { BriefingDutyOptions } from "./duty.ts";
