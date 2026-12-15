import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { CreateConfigProposalArgsSchema, ExecuteArgsSchema, VoteArgsSchema } from '@opensquadron/contracts';
import type { CreateConfigProposalArgs, ExecuteArgs, PreparedTx, Rpc, VoteArgs, WriteBuilderOptions } from '@opensquadron/contracts';
import { decodeMultisig, decodeSquadsAccount, requireAddress, spendingLimitView } from '../read/accounts.ts';
import { WriteBuilders } from '../write/builders.ts';
import { SimulationFailure, chainTime, prepare } from '../write/wire.ts';
import { Buffer } from '../write/bytes.ts';
import { TimeLockNotReleased, assertTransactionHash, reviewedTransactionHash } from '../write/safety.ts';
import { orphaned, sdkAction, spendingAccounts } from './actions.ts';
import { limits, read } from './state.ts';

const MAX_INDEX = (1n << 64n) - 1n;

export class ConfigBuilders extends WriteBuilders {
  readonly spendingLimitReaders?: readonly [Rpc, Rpc];
  constructor(rpc: Rpc, spendingLimitReaders?: readonly [Rpc, Rpc], options?: WriteBuilderOptions) {
    super(rpc, undefined, options);
    this.spendingLimitReaders = spendingLimitReaders;
  }

  private async configState(multisig: string) {
    const info = requireAddress((await read(this.rpc, [multisig]))[0], multisig);
    const state = decodeMultisig(info);
    if (!state.configAuthority.equals(PublicKey.default)) throw new Error('Config proposals require an autonomous multisig');
    return { info, state };
  }

  async createConfigProposal(input: CreateConfigProposalArgs): Promise<PreparedTx> {
    const a = CreateConfigProposalArgsSchema.parse(input);
    const multisigPda = new PublicKey(a.multisig), creator = new PublicKey(a.creator);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { info, state } = await this.configState(a.multisig);
      const current = BigInt(state.transactionIndex.toString());
      if (current === MAX_INDEX) throw new Error('Transaction index exhausted');
      const index = current + 1n;
      const actions = a.actions.map(sdkAction);
      if (actions.some(action => action.__kind === 'RemoveMember')) {
        const existing = await limits(this.rpc, this.spendingLimitReaders, a.multisig, info.slot);
        actions.push(...orphaned(multisigPda, actions, existing).map(address =>
          ({ __kind: 'RemoveSpendingLimit' as const, spendingLimit: new PublicKey(address) })));
      }
      const instructions = [squads.instructions.configTransactionCreate({ multisigPda, transactionIndex: index, creator, actions }),
        squads.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator })];
      const names = ['config_transaction_create', 'proposal_create'];
      if (a.alsoApprove) {
        instructions.push(squads.instructions.proposalApprove({ multisigPda, transactionIndex: index, member: creator }));
        names.push('proposal_approve');
      }
      try {
        const tx = await prepare(this.rpc, { purpose: 'proposal.create', multisig: a.multisig,
          transactionIndex: index.toString(), feePayer: a.creator, squadsInstructions: names, preludePrograms: [] }, instructions, [], this.feeOptions());
        if ((await this.configState(a.multisig)).state.transactionIndex.toString() !== current.toString()) continue;
        return tx;
      } catch (error) {
        if (!(error instanceof SimulationFailure)) throw error;
        if ((await this.configState(a.multisig)).state.transactionIndex.toString() === current.toString()) throw error;
      }
    }
    throw new Error('Index collision retry limit reached; rebuild before signing');
  }

  private async transactionKind(multisig: string, index: string) {
    const multisigPda = new PublicKey(multisig);
    const [transaction] = squads.getTransactionPda({ multisigPda, index: BigInt(index) });
    const info = requireAddress((await read(this.rpc, [transaction.toBase58()]))[0], transaction.toBase58());
    const bytes = Buffer.from(info.dataB64, 'base64');
    if (bytes.subarray(0, 8).equals(Buffer.from(squads.generated.vaultTransactionDiscriminator))) {
      decodeSquadsAccount(info, 'VaultTransaction');
      return 'vault';
    }
    decodeSquadsAccount(info, 'ConfigTransaction');
    return 'config';
  }

  private async configExecution(a: ExecuteArgs, expectedHash?: string, approving = false) {
    if (a.prelude) throw new Error('Config execution does not accept an outer prelude');
    const multisigPda = new PublicKey(a.multisig), index = BigInt(a.index), member = new PublicKey(a.member);
    const [transactionPda] = squads.getTransactionPda({ multisigPda, index });
    const [proposalPda] = squads.getProposalPda({ multisigPda, transactionIndex: index });
    const [m, p, t] = await read(this.rpc, [a.multisig, proposalPda.toBase58(), transactionPda.toBase58()]);
    const info = requireAddress(m, a.multisig);
    const state = decodeMultisig(info);
    if (!state.configAuthority.equals(PublicKey.default)) throw new Error('Config proposals require an autonomous multisig');
    const proposal = decodeSquadsAccount(requireAddress(p, proposalPda.toBase58()), 'Proposal');
    const transaction = decodeSquadsAccount(requireAddress(t, transactionPda.toBase58()), 'ConfigTransaction');
    await assertTransactionHash(requireAddress(t, transactionPda.toBase58()), expectedHash);
    if (!transaction.multisig.equals(multisigPda) || !proposal.multisig.equals(multisigPda)
      || transaction.index.toString() !== a.index || proposal.transactionIndex.toString() !== a.index) {
      throw new Error('Proposal identity mismatch');
    }
    if (index <= BigInt(state.staleTransactionIndex.toString())) throw new Error('Stale config proposal cannot execute');
    if (approving && state.timeLock !== 0) throw new Error('Approve-and-execute requires time lock 0');
    const status = proposal.status;
    const approved = new Set(proposal.approved.map(k => k.toBase58()));
    if (approving && state.timeLock === 0 && status.__kind === 'Active') approved.add(a.member);
    if ((status.__kind !== 'Approved' && !(approving && state.timeLock === 0 && status.__kind === 'Active'))
      || approved.size < state.threshold) {
      throw new Error('Execute requires an Approved proposal and its approval threshold');
    }
    if (status.__kind === 'Approved' && state.timeLock > 0) {
      const release = BigInt(status.timestamp.toString()) + BigInt(state.timeLock);
      if (await chainTime(this.rpc) < release) throw new TimeLockNotReleased(release);
    }
    if (transaction.actions.some(action => action.__kind === 'RemoveMember')) {
      const surviving = orphaned(multisigPda, transaction.actions,
        await limits(this.rpc, this.spendingLimitReaders, a.multisig, info.slot));
      if (surviving.length) throw new Error(`Orphaned spending limit: rebuild the proposal to remove ${surviving.join(', ')}`);
    }
    const spendingLimits = spendingAccounts(multisigPda, transaction.actions);
    if (spendingLimits.length) {
      const accounts = await read(this.rpc, spendingLimits.map(k => k.toBase58()), info.slot);
      accounts.forEach(account => { if (account) spendingLimitView(account, a.multisig); });
    }
    return { state, ix: squads.instructions.configTransactionExecute({ multisigPda, transactionIndex: index,
      member, rentPayer: member, spendingLimits }) };
  }

  override async execute(input: ExecuteArgs): Promise<PreparedTx> {
    const a = ExecuteArgsSchema.parse(input);
    if (await this.transactionKind(a.multisig, a.index) === 'vault') return super.execute(a);
    const { ix } = await this.configExecution(a);
    return prepare(this.rpc, { purpose: 'proposal.execute', multisig: a.multisig, transactionIndex: a.index,
      feePayer: a.member, squadsInstructions: ['config_transaction_execute'], preludePrograms: [] }, [ix], [], this.feeOptions());
  }

  // The write builder's vote binds VaultTransaction accounts only, so plain votes on a
  // config proposal verify the ConfigTransaction here, with the same optional hash binding.
  private async configVote(a: VoteArgs, expectedHash?: string): Promise<PreparedTx> {
    const multisigPda = new PublicKey(a.multisig), transactionIndex = BigInt(a.index);
    const [proposalPda] = squads.getProposalPda({ multisigPda, transactionIndex });
    const [transactionPda] = squads.getTransactionPda({ multisigPda, index: transactionIndex });
    const [m, p, t] = await read(this.rpc, [a.multisig, proposalPda.toBase58(), transactionPda.toBase58()]);
    decodeMultisig(requireAddress(m, a.multisig));
    const proposal = decodeSquadsAccount(requireAddress(p, proposalPda.toBase58()), 'Proposal');
    const info = requireAddress(t, transactionPda.toBase58());
    const transaction = decodeSquadsAccount(info, 'ConfigTransaction');
    if (!transaction.multisig.equals(multisigPda) || !proposal.multisig.equals(multisigPda)
      || transaction.index.toString() !== a.index || proposal.transactionIndex.toString() !== a.index) {
      throw new Error('Proposal identity mismatch');
    }
    await assertTransactionHash(info, expectedHash);
    const vote = { approve: squads.instructions.proposalApprove, reject: squads.instructions.proposalReject,
      cancel: squads.instructions.proposalCancelV2 }[a.vote];
    return prepare(this.rpc, { purpose: 'proposal.vote', multisig: a.multisig, transactionIndex: a.index, feePayer: a.member,
      squadsInstructions: [a.vote === 'cancel' ? 'proposal_cancel_v2' : `proposal_${a.vote}`], preludePrograms: [] },
    [vote({ multisigPda, transactionIndex, member: new PublicKey(a.member) })], [], this.feeOptions());
  }

  override async vote(input: VoteArgs): Promise<PreparedTx> {
    const a = VoteArgsSchema.parse(input);
    const expectedHash = reviewedTransactionHash(input);
    if (await this.transactionKind(a.multisig, a.index) === 'vault') return super.vote({ ...a, ...{ expectedTransactionHash: expectedHash } });
    if (!a.andExecute) return this.configVote(a, expectedHash);
    if (a.vote !== 'approve') throw new Error('Approve-and-execute requires an approve vote and time lock 0');
    const { state, ix } = await this.configExecution(a, expectedHash, true);
    if (state.timeLock !== 0) throw new Error('Approve-and-execute requires time lock 0');
    const approve = squads.instructions.proposalApprove({ multisigPda: new PublicKey(a.multisig),
      transactionIndex: BigInt(a.index), member: new PublicKey(a.member) });
    return prepare(this.rpc, { purpose: 'proposal.vote', multisig: a.multisig, transactionIndex: a.index,
      feePayer: a.member, squadsInstructions: ['proposal_approve', 'config_transaction_execute'], preludePrograms: [] }, [approve, ix], [], this.feeOptions());
  }
}
