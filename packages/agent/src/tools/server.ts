/**
 * @opensquadron/agent / tools: server-only exports.
 *
 * Drafting reads lookup tables and the transaction buffer from the agent host's two-endpoint RPC and signs
 * only through `signProposalOnly`.
 */
export { draftProposal, readLookupTables, readTransactionBuffer, signDraftStep } from "./draft.ts";
export type { AgentDraft, DraftArgs, DraftStep } from "./draft.ts";
