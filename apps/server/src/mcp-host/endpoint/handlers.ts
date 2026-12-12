import type { ToolContext, ToolHandlers } from '@opensquadron/mcp';
import type { DraftCard, DraftRequest, SubmitProposalResult, ToolIO, ToolName } from '@opensquadron/contracts/agentic';
import type { createMcpAuth } from '../auth/index.ts';

type DraftName = DraftRequest['tool'];
type ReadName = Exclude<ToolName, DraftName | 'submit_proposal'>;
export type McpServices = Pick<ToolHandlers, ReadName> & {
  [N in DraftName]: (input: ToolIO[N]['input'], context: ToolContext) => Promise<DraftCard>;
} & { submitProposal(request: DraftRequest, context: ToolContext): Promise<SubmitProposalResult> };

export type ConfirmationAccess = Pick<ReturnType<typeof createMcpAuth>, 'draftResult' | 'submitConfirmed'>;

/** Every draft gets an auth-owned capability; only the stored request reaches the agent submitter. */
export function createConfirmedToolHandlers(auth: ConfirmationAccess, services: McpServices): ToolHandlers {
  return {
    async list_squadrons(input, context) {
      const result = await services.list_squadrons(input, context);
      if (!context.binding) return result;
      const allowed = context.binding.multisig;
      const squadrons = result.structuredContent.squadrons.filter(row => row.multisig === allowed);
      return { structuredContent: { squadrons } };
    },
    get_treasury: services.get_treasury,
    get_positions: services.get_positions,
    get_exposure: services.get_exposure,
    list_proposals: services.list_proposals,
    analyze_proposal: services.analyze_proposal,
    get_policies: services.get_policies,
    check_compliance: services.check_compliance,
    simulate_hedge: services.simulate_hedge,
    async draft_transfer(input, context) {
      return auth.draftResult(context.principal, await services.draft_transfer(input, context), context.binding);
    },
    async draft_swap(input, context) {
      return auth.draftResult(context.principal, await services.draft_swap(input, context), context.binding);
    },
    async draft_perp_order(input, context) {
      return auth.draftResult(context.principal, await services.draft_perp_order(input, context), context.binding);
    },
    async submit_proposal(input, context) {
      return { structuredContent: await auth.submitConfirmed(context.principal, input,
        request => services.submitProposal(request, context), context.binding) };
    },
  };
}
