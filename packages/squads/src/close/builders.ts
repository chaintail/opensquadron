import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { CloseArgsSchema } from '@opensquadron/contracts';
import type { CloseArgs, PreparedTx, Rpc } from '@opensquadron/contracts';
import { read } from '../config/state.ts';
import { decodeMultisig, decodeSquadsAccount, requireAddress } from '../read/accounts.ts';
import { Buffer } from '../write/bytes.ts';
import { prepare } from '../write/wire.ts';

export class CloseBuilders {
  readonly rpc: Rpc;
  constructor(rpc: Rpc) { this.rpc = rpc; }

  async close(input: CloseArgs): Promise<PreparedTx> {
    const a = CloseArgsSchema.parse(input);
    const multisigPda = new PublicKey(a.multisig), index = BigInt(a.index);
    const [transactionPda, transactionBump] = squads.getTransactionPda({ multisigPda, index });
    const [proposalPda, proposalBump] = squads.getProposalPda({ multisigPda, transactionIndex: index });
    const [m, p, t] = await read(this.rpc, [a.multisig, proposalPda.toBase58(), transactionPda.toBase58()]);
    const state = decodeMultisig(requireAddress(m, a.multisig));
    if (!state.rentCollector) throw new Error('Rent reclamation is disabled: set a rent collector through governance');
    if (index === 0n || index > BigInt(state.transactionIndex.toString())) throw new Error('Transaction index is outside this multisig');

    const info = requireAddress(t, transactionPda.toBase58());
    const discriminator = Buffer.from(info.dataB64, 'base64').subarray(0, 8);
    const isVault = discriminator.equals(Buffer.from(squads.generated.vaultTransactionDiscriminator));
    const transaction = isVault ? decodeSquadsAccount(info, 'VaultTransaction') : decodeSquadsAccount(info, 'ConfigTransaction');
    if (!transaction.multisig.equals(multisigPda) || transaction.index.toString() !== a.index || transaction.bump !== transactionBump) {
      throw new Error('Transaction identity mismatch');
    }

    // Squads permits stale transactions that never had a proposal (or whose proposal has no data).
    const proposal = p && p.dataB64 !== '' ? decodeSquadsAccount(p, 'Proposal') : null;
    if (p?.executable) throw new Error('Invalid executable proposal account');
    if (proposal && (!proposal.multisig.equals(multisigPda) || proposal.transactionIndex.toString() !== a.index
      || proposal.bump !== proposalBump)) throw new Error('Proposal identity mismatch');

    const stale = index <= BigInt(state.staleTransactionIndex.toString());
    const status = proposal?.status.__kind;
    const closable = status === 'Executed' || status === 'Rejected' || status === 'Cancelled'
      || (stale && (status === undefined || status === 'Draft' || status === 'Active' || (!isVault && status === 'Approved')));
    // An approved vault transaction survives membership changes and may still execute, even if stale.
    if (!closable) throw new Error(`Cannot close ${isVault ? 'vault' : 'config'} transaction: ${status ?? 'no proposal'}${stale ? ' (stale)' : ''}`);

    const build = isVault ? squads.instructions.vaultTransactionAccountsClose : squads.instructions.configTransactionAccountsClose;
    const name = isVault ? 'vault_transaction_accounts_close' : 'config_transaction_accounts_close';
    const instruction = build({ multisigPda, transactionIndex: index, rentCollector: state.rentCollector });
    return prepare(this.rpc, { purpose: 'accounts.close', multisig: a.multisig, transactionIndex: a.index,
      feePayer: a.payer, squadsInstructions: [name], preludePrograms: [] }, [instruction], []);
  }
}
