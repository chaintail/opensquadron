import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage } from '@solana/web3.js';
import type { AddressLookupTableAccount, TransactionInstruction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { DEFAULT_MAX_PRIORITY_FEE_LAMPORTS, PRELUDE_PROGRAMS } from '@opensquadron/txcheck';
import { normalizePriorityFeeOptions } from '@opensquadron/solana';
import { CreateProposalArgsSchema, ExecuteArgsSchema, InnerPlanSchema, VoteArgsSchema } from '@opensquadron/contracts';
import type { BuildEnv, CreateProposalArgs, ExecuteArgs, InnerPlan, PreparedTx, Rpc, VoteArgs } from '@opensquadron/contracts';
import { PACKET_BYTES, SimulationFailure, chainTime, compile, instruction, lookupTables, prepare, squadsBytes, verified, wireSize } from './wire.ts';
import type { WriteBuilderOptions } from './wire.ts';
import { Buffer } from './bytes.ts';
import { PlanChanged, TimeLockNotReleased, assertTransactionHash, planAtIndex, requireInnerSigners, reviewedTransactionHash } from './safety.ts';

const MAX_INDEX = (1n << 64n) - 1n;
const MAX_BUFFER = 10_128;
const MAX_ATTEMPTS = 3;

export class WriteBuilders {
  readonly rpc: Rpc;
  readonly rebuildPlan?: (env: BuildEnv) => Promise<InnerPlan>;
  readonly options?: WriteBuilderOptions;
  constructor(rpc: Rpc, rebuildPlan?: (env: BuildEnv) => Promise<InnerPlan>, options?: WriteBuilderOptions) {
    if (options?.priorityFee !== undefined) normalizePriorityFeeOptions(options.priorityFee);
    if (options?.maxPriorityFeeLamports !== undefined
      && (typeof options.maxPriorityFeeLamports !== 'bigint'
        || options.maxPriorityFeeLamports < 0n
        || options.maxPriorityFeeLamports > DEFAULT_MAX_PRIORITY_FEE_LAMPORTS)) {
      throw new Error('Invalid priority fee cap');
    }
    this.rpc = rpc;
    this.rebuildPlan = rebuildPlan;
    this.options = options;
  }

  private feeOptions(): Pick<WriteBuilderOptions, 'priorityFee' | 'maxPriorityFeeLamports'> {
    return {
      ...(this.options?.priorityFee !== undefined ? { priorityFee: this.options.priorityFee } : {}),
      ...(this.options?.maxPriorityFeeLamports !== undefined ? { maxPriorityFeeLamports: this.options.maxPriorityFeeLamports } : {}),
    };
  }

  private async state(multisig: string) {
    const [account] = await verified(this.rpc, [multisig]);
    return squads.accounts.Multisig.deserialize(squadsBytes(account, squads.generated.multisigDiscriminator))[0];
  }

  async createProposal(input: CreateProposalArgs): Promise<PreparedTx[]> {
    const a = CreateProposalArgsSchema.parse(input);
    const multisigPda = new PublicKey(a.multisig);
    const creator = new PublicKey(a.creator);
    const rentPayer = new PublicKey(a.rentPayer ?? a.creator);
    if (!rentPayer.equals(creator)) throw new Error('Rent payer must equal the creator');
    const reviewedPlan = a.plan;
    const initial = BigInt((await this.state(a.multisig)).transactionIndex.toString());
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const state = await this.state(a.multisig);
      const current = BigInt(state.transactionIndex.toString());
      if (current === MAX_INDEX) throw new Error('Transaction index exhausted');
      const index = current + 1n;
      // Opaque venue plans may contain addresses derived from an ephemeral signer.
      if (current !== initial && a.plan.ephemeralSigners !== 0 && !this.rebuildPlan) {
        throw new Error('Index collision: rebuild the inner plan with fresh BuildEnv ephemeral addresses');
      }
      const [transaction] = squads.getTransactionPda({ multisigPda, index });
      const [vault] = squads.getVaultPda({ multisigPda, index: a.plan.vaultIndex });
      if (current !== initial && this.rebuildPlan) {
        const next = InnerPlanSchema.parse(await this.rebuildPlan({ multisig: a.multisig, vault: vault.toBase58(),
          vaultIndex: a.plan.vaultIndex, transactionIndex: index.toString(), transactionPda: transaction.toBase58(),
          ephemeralSigners: Array.from({ length: a.plan.ephemeralSigners }, (_, ephemeralSignerIndex) =>
            squads.getEphemeralSignerPda({ transactionPda: transaction, ephemeralSignerIndex })[0].toBase58()), timeLockSec: state.timeLock }));
        const expected = planAtIndex(reviewedPlan, multisigPda, initial + 1n, index);
        if (JSON.stringify(next) !== JSON.stringify(expected)) {
          a.alsoApprove = false;
          throw new PlanChanged(next, index.toString());
        }
        a.plan = next;
      }
      requireInnerSigners(a.plan, vault, transaction);
      if (a.plan.instructions.length === 0) throw new Error('A proposal must contain instructions');
      if (a.plan.instructions.some(ix => ix.programId === ComputeBudgetProgram.programId.toBase58())) {
        throw new Error('Compute budget instructions belong in the outer transaction');
      }
      const tables = await lookupTables(this.rpc, a.plan.lookupTables);
      const message = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(),
        instructions: a.plan.instructions.map(instruction) });
      const tail = [squads.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator, rentPayer })];
      const names = ['vault_transaction_create', 'proposal_create'];
      if (a.alsoApprove) {
        tail.push(squads.instructions.proposalApprove({ multisigPda, transactionIndex: index, member: creator }));
        names.push('proposal_approve');
      }
      const metadata = { purpose: 'proposal.create' as const, multisig: a.multisig, transactionIndex: index.toString(),
        feePayer: a.creator, squadsInstructions: names, preludePrograms: [] };
      const buildInline = (alts: AddressLookupTableAccount[]) => [squads.instructions.vaultTransactionCreate({
        multisigPda, transactionIndex: index, creator, rentPayer, vaultIndex: a.plan.vaultIndex,
        ephemeralSigners: a.plan.ephemeralSigners, transactionMessage: message,
        addressLookupTableAccounts: alts, memo: a.plan.memo,
      }), ...tail];
      let alts: AddressLookupTableAccount[] = [];
      let instructions = buildInline(alts);
      const fits = () => wireSize(compile(a.creator, PublicKey.default.toBase58(), instructions, [])) <= PACKET_BYTES;
      if (!fits() && tables.length) { alts = tables; instructions = buildInline(alts); }
      try {
        const result = fits()
          ? [await prepare(this.rpc, metadata, instructions, [], this.feeOptions())]
          : await this.buffered(a, index, transaction, message, tables, tail, names);
        if (BigInt((await this.state(a.multisig)).transactionIndex.toString()) !== current) continue;
        return result;
      } catch (error) {
        // Retry only when a verified read proves another creator advanced the index.
        if (!(error instanceof SimulationFailure)) throw error;
        if (BigInt((await this.state(a.multisig)).transactionIndex.toString()) === current) throw error;
      }
    }
    throw new Error('Index collision retry limit reached; rebuild before signing');
  }

  private async buffered(a: CreateProposalArgs, index: bigint, transaction: PublicKey,
    message: TransactionMessage, tables: AddressLookupTableAccount[], tail: TransactionInstruction[], names: string[]): Promise<PreparedTx[]> {
    const multisigPda = new PublicKey(a.multisig);
    const creator = new PublicKey(a.creator);
    const rentPayer = new PublicKey(a.rentPayer ?? a.creator);
    const bytes = squads.utils.transactionMessageToMultisigTransactionMessageBytes({ message,
      addressLookupTableAccounts: tables, vaultPda: message.payerKey });
    if (bytes.length > MAX_BUFFER) throw new Error('Inner message exceeds the 10128-byte Squads buffer limit');
    let bufferIndex = 0;
    let buffer: PublicKey | undefined;
    for (; bufferIndex < 256; bufferIndex++) {
      // SDK 2.1.4 has no buffer PDA helper; seeds are pinned by the F-03 vectors.
      const [candidate] = PublicKey.findProgramAddressSync([Buffer.from('multisig'), multisigPda.toBuffer(),
        Buffer.from('transaction_buffer'), creator.toBuffer(), Buffer.from([bufferIndex])], squads.PROGRAM_ID);
      if (!(await verified(this.rpc, [candidate.toBase58()]))[0]) { buffer = candidate; break; }
    }
    if (!buffer) throw new Error('All transaction buffer slots are occupied');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)));
    const result: PreparedTx[] = [];
    for (let offset = 0; offset < bytes.length;) {
      const first = offset === 0;
      const build = (length: number) => first
        ? squads.generated.createTransactionBufferCreateInstruction({ multisig: multisigPda, creator, rentPayer, transactionBuffer: buffer },
          { args: { bufferIndex, vaultIndex: a.plan.vaultIndex, finalBufferHash: [...digest], finalBufferSize: bytes.length,
            buffer: bytes.subarray(offset, offset + length) } })
        : squads.generated.createTransactionBufferExtendInstruction({ multisig: multisigPda, creator, transactionBuffer: buffer },
          { args: { buffer: bytes.subarray(offset, offset + length) } });
      let length = Math.min(900, bytes.length - offset);
      while (length > 0 && wireSize(compile(a.creator, PublicKey.default.toBase58(), [build(length)], [])) > PACKET_BYTES) length--;
      if (length === 0) throw new Error('No buffer chunk fits in a transaction');
      result.push(await prepare(this.rpc, { purpose: 'buffer.step', multisig: a.multisig, transactionIndex: index.toString(),
        feePayer: a.creator, squadsInstructions: [first ? 'transaction_buffer_create' : 'transaction_buffer_extend'], preludePrograms: [] },
      // Distinct budgets prevent equal chunks sharing a signature with the same blockhash.
      [build(length)], [], { ...this.feeOptions(), simulate: first, deferredUnits: 1_400_000 - result.length }));
      offset += length;
    }
    const create = squads.generated.createVaultTransactionCreateFromBufferInstruction({
      vaultTransactionCreateItemMultisig: multisigPda, vaultTransactionCreateItemTransaction: transaction,
      vaultTransactionCreateItemCreator: creator, vaultTransactionCreateItemRentPayer: rentPayer,
      vaultTransactionCreateItemSystemProgram: SystemProgram.programId, transactionBuffer: buffer, creator,
    }, { args: { vaultIndex: a.plan.vaultIndex, ephemeralSigners: a.plan.ephemeralSigners,
      transactionMessage: new Uint8Array(6), memo: a.plan.memo ?? null } });
    result.push(await prepare(this.rpc, { purpose: 'proposal.create', multisig: a.multisig, transactionIndex: index.toString(),
      feePayer: a.creator, squadsInstructions: ['vault_transaction_create_from_buffer', ...names.slice(1)], preludePrograms: [] },
    [create, ...tail], [], { ...this.feeOptions(), simulate: false }));
    return result.map((tx, i) => ({ ...tx, sequence: { step: i + 1, of: result.length } }));
  }

  private async executeInstruction(multisig: string, index: string, member: string, approving = false, expectedHash?: string) {
    const multisigPda = new PublicKey(multisig);
    const transactionIndex = BigInt(index);
    const [transactionPda] = squads.getTransactionPda({ multisigPda, index: transactionIndex });
    const [proposalPda] = squads.getProposalPda({ multisigPda, transactionIndex });
    const [m, p, t] = await verified(this.rpc, [multisig, proposalPda.toBase58(), transactionPda.toBase58()]);
    const state = squads.accounts.Multisig.deserialize(squadsBytes(m, squads.generated.multisigDiscriminator))[0];
    const proposal = squads.accounts.Proposal.deserialize(squadsBytes(p, squads.generated.proposalDiscriminator))[0];
    const transaction = squads.accounts.VaultTransaction.deserialize(squadsBytes(t, squads.generated.vaultTransactionDiscriminator))[0];
    await assertTransactionHash(t!, expectedHash);
    if (!transaction.multisig.equals(multisigPda) || !proposal.multisig.equals(multisigPda)
      || transaction.index.toString() !== index || proposal.transactionIndex.toString() !== index) throw new Error('Proposal identity mismatch');
    const status = proposal.status;
    const approved = new Set(proposal.approved.map(key => key.toBase58()));
    if (approving && state.timeLock === 0 && status.__kind === 'Active') approved.add(member);
    if ((status.__kind !== 'Approved' && !(approving && state.timeLock === 0 && status.__kind === 'Active'))
      || approved.size < state.threshold) throw new Error('Execute requires an Approved proposal and its approval threshold');
    if (status.__kind === 'Approved' && state.timeLock > 0) {
      const release = BigInt(status.timestamp.toString()) + BigInt(state.timeLock);
      if (await chainTime(this.rpc) < release) throw new TimeLockNotReleased(release);
    }
    const [vaultPda] = squads.getVaultPda({ multisigPda, index: transaction.vaultIndex });
    const tables = await lookupTables(this.rpc, transaction.message.addressTableLookups.map(t => t.accountKey.toBase58()));
    const connection = { getAddressLookupTable: async (key: PublicKey) => ({ value: tables.find(t => t.key.equals(key)) ?? null }) };
    const resolved = await squads.utils.accountsForTransactionExecute({
      connection: connection as Parameters<typeof squads.utils.accountsForTransactionExecute>[0]['connection'],
      message: transaction.message, ephemeralSignerBumps: [...transaction.ephemeralSignerBumps], vaultPda, transactionPda,
    });
    // The fee payer is promoted to signer by outer-message compilation even
    // when an inner instruction requested it as a nonsigner.
    if (resolved.accountMetas.some(key => key.isSigner || key.pubkey.toBase58() === member)) {
      throw new Error('Remaining accounts cannot contain an outer signer');
    }
    return { state, tables, ix: squads.generated.createVaultTransactionExecuteInstruction({ multisig: multisigPda,
      proposal: proposalPda, transaction: transactionPda, member: new PublicKey(member), anchorRemainingAccounts: resolved.accountMetas }) };
  }

  async vote(input: VoteArgs): Promise<PreparedTx> {
    const a = VoteArgsSchema.parse(input);
    // Snapshot the optional binding before awaiting reads. The frozen schema
    // drops unknown fields; the contract change request makes it public end to end.
    const expectedHash = reviewedTransactionHash(input);
    const multisigPda = new PublicKey(a.multisig);
    const transactionIndex = BigInt(a.index);
    const [proposal] = squads.getProposalPda({ multisigPda, transactionIndex });
    const [transaction] = squads.getTransactionPda({ multisigPda, index: transactionIndex });
    const [m, p, t] = await verified(this.rpc, [a.multisig, proposal.toBase58(), transaction.toBase58()]);
    const state = squads.accounts.Multisig.deserialize(squadsBytes(m, squads.generated.multisigDiscriminator))[0];
    const storedProposal = squads.accounts.Proposal.deserialize(squadsBytes(p, squads.generated.proposalDiscriminator))[0];
    const storedTransaction = squads.accounts.VaultTransaction.deserialize(squadsBytes(t, squads.generated.vaultTransactionDiscriminator))[0];
    if (!storedTransaction.multisig.equals(multisigPda) || storedTransaction.index.toString() !== a.index) {
      throw new Error('Transaction identity mismatch');
    }
    await assertTransactionHash(t!, expectedHash);
    if (!storedProposal.multisig.equals(multisigPda) || storedProposal.transactionIndex.toString() !== a.index) {
      throw new Error('Proposal identity mismatch');
    }
    if (a.andExecute && (a.vote !== 'approve' || state.timeLock !== 0)) {
      throw new Error('Approve-and-execute requires an approve vote and time lock 0');
    }
    const vote = { approve: squads.instructions.proposalApprove, reject: squads.instructions.proposalReject,
      cancel: squads.instructions.proposalCancelV2 }[a.vote];
    const instructions = [vote({ multisigPda, transactionIndex, member: new PublicKey(a.member) })];
    const names = [a.vote === 'cancel' ? 'proposal_cancel_v2' : `proposal_${a.vote}`];
    let tables: AddressLookupTableAccount[] = [];
    if (a.andExecute) {
      const execution = await this.executeInstruction(a.multisig, a.index, a.member, true, expectedHash);
      if (execution.state.timeLock !== 0) throw new Error('Approve-and-execute requires time lock 0');
      instructions.push(execution.ix); tables = execution.tables; names.push('vault_transaction_execute');
    }
    return prepare(this.rpc, { purpose: 'proposal.vote', multisig: a.multisig, transactionIndex: a.index,
      feePayer: a.member, squadsInstructions: names, preludePrograms: [] }, instructions, tables, this.feeOptions());
  }

  async execute(input: ExecuteArgs): Promise<PreparedTx> {
    const a = ExecuteArgsSchema.parse(input);
    const execution = await this.executeInstruction(a.multisig, a.index, a.member);
    const prelude = a.prelude?.instructions.map(instruction) ?? [];
    if (prelude.some(ix => ix.keys.some(key => key.isSigner || key.pubkey.toBase58() === a.member))) {
      throw new Error('Outer prelude cannot touch the member or any signer');
    }
    if (prelude.some(ix => ix.programId.equals(SystemProgram.programId)
      || ix.programId.equals(squads.PROGRAM_ID) || ix.programId.equals(ComputeBudgetProgram.programId))) {
      throw new Error('Outer prelude cannot contain System, Squads or compute budget instructions');
    }
    if (prelude.some(ix => !PRELUDE_PROGRAMS.includes(ix.programId.toBase58()))) {
      throw new Error('Outer prelude program is not authorized by txcheck');
    }
    const extraTables = await lookupTables(this.rpc, a.prelude?.lookupTables ?? []);
    const tables = [...new Map([...execution.tables, ...extraTables].map(t => [t.key.toBase58(), t])).values()];
    return prepare(this.rpc, { purpose: 'proposal.execute', multisig: a.multisig, transactionIndex: a.index,
      feePayer: a.member, squadsInstructions: ['vault_transaction_execute'],
      preludePrograms: [...new Set(prelude.map(ix => ix.programId.toBase58()))] }, [...prelude, execution.ix], tables,
    { ...this.feeOptions(), heap: a.prelude?.heapBytes, minimumUnits: a.prelude?.computeUnitLimit });
  }
}
