/**
 * @opensquadron/decode / config
 *
 * The seven Squads config actions with before and after, and the AGENT_CONFIG_PROPOSAL flag.
 */
export { describeConfigActions, durationWords, isConfigRecord, permissionWords } from "./actions.ts";
export type { ConfigContext, ConfigDecoded } from "./actions.ts";
export { configProposalFlags, isInitiateOnly } from "./flags.ts";
export { configActionFromChain, decodeConfigProposal, decodeConfigTransaction } from "./chain.ts";
export type { ConfigProposalInput, DecodedConfigTransaction } from "./chain.ts";
