/**
 * @opensquadron/agent / guard: server-only exports.
 *
 * `signProposalOnly` is the only way an agent key signs: the proposal-only guard first, then the signer.
 */
export { signProposalOnly, verifyAgentSignature, AgentSignatureError } from "./sign.ts";
export type { AgentSigner, GuardedSignature } from "./sign.ts";
