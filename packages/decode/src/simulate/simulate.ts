import { PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { accounts, generated, getProposalPda, getTransactionPda } from '@sqds/multisig';
import type { AccountInfo, Address, DecodedAction, PreparedTx, Rpc, SimulationCheck, VerifiedRead } from '@opensquadron/contracts';
import type { AddressLookupTableAccount } from '@solana/web3.js';
import { decodeBase64 } from '../core/bytes.ts';
import { balanceDiffs, balanceKey, expectations, keeperDepositsFor } from './balances.ts';
import type { BalanceTarget, KeeperDeposit } from './balances.ts';
import { buildSimulationEnvelope } from './envelope.ts';
import { JUPITER_PROGRAM, SQUADS_PROGRAM, simulationReason } from './reasons.ts';
import { decompileStoredMessage } from '../core/message.ts';
import { Buffer } from './bytes.ts';

/** Endpoint disagreement is a Stop, never a SimulationCheck that a caller could acknowledge. */
export class EndpointMismatchError extends Error {
  constructor() { super('Signing-path endpoint reads differ'); this.name = 'EndpointMismatchError'; }
}

function requireMatch(read: VerifiedRead): void {
  if (!read.match || !read.endpoints[0] || !read.endpoints[1] || read.endpoints[0] === read.endpoints[1]) throw new EndpointMismatchError();
}

type Common = {
  /** Evidence for the stored message, proposal and lookup-table inputs, read on the caller's device. */
  read: VerifiedRead;
  actions: readonly DecodedAction[];
  balances?: readonly BalanceTarget[];
  keeperDeposits?: readonly KeeperDeposit[];
};

async function verified(rpc: Rpc, addresses: Address[]) {
  const value = await rpc.readVerified(addresses, { commitment: 'confirmed' });
  requireMatch(value.read);
  if (value.accounts.length !== addresses.length || value.read.accounts.length !== addresses.length ||
      addresses.some((a, i) => value.read.accounts[i]?.address !== a || (value.accounts[i] !== null && value.accounts[i]?.address !== a))) throw new Error('Incomplete verified simulation baseline');
  return value;
}

const NOTHING_READ: { accounts: (AccountInfo | null)[]; read: Pick<VerifiedRead, 'accounts'> } = { accounts: [], read: { accounts: [] } };

function sameState(a: AccountInfo | null, b: AccountInfo | null): boolean {
  return a === null || b === null ? a === b : a.address === b.address && a.owner === b.owner && a.lamports === b.lamports && a.dataB64 === b.dataB64 && a.executable === b.executable;
}

async function run(rpc: Rpc, input: Common, scope: SimulationCheck['scope'], txB64: string, feePayer: string): Promise<SimulationCheck> {
  const failed = (error: string): SimulationCheck => ({ scope, verdict: 'unconfirmed', reason: 'programError', error, diffs: [] });
  try {
    const expected = expectations(input.actions, input.balances, input.keeperDeposits);
    const closes = input.actions.filter(a => a.kind === 'perp.close' && a.venue === 'jupiter');
    const addresses = [...new Set([...expected.targets.map(t => t.account), ...closes.map(a => 'account' in a ? a.account : '')])];
    // With no balance to check there is nothing to compare; a verified read of nothing is refused by readVerified.
    const baseline = addresses.length ? await verified(rpc, addresses) : NOTHING_READ;
    const result = await rpc.simulate(txB64, { sigVerify: false, replaceRecentBlockhash: true, accounts: addresses, commitment: 'confirmed' });
    const units = result.unitsConsumed === undefined ? {} : { unitsConsumed: result.unitsConsumed };
    if (result.err !== null) {
      const unfilledJupiterClose = input.actions.length === 1 && closes.some(a => {
        if (!('account' in a)) return false;
        const state = baseline.accounts[addresses.indexOf(a.account)];
        if (!state || state.owner !== JUPITER_PROGRAM) return false;
        const bytes = decodeBase64(state.dataB64);
        return bytes.length === 216 && [170, 188, 143, 228, 122, 64, 247, 208].every((b, i) => bytes[i] === b) &&
          new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(161, true) === 0n;
      });
      return { scope, verdict: 'unconfirmed', reason: simulationReason(result, { unfilledJupiterClose }), error: result.err, ...units, diffs: [] };
    }
    if (!result.accounts || result.accounts.length !== addresses.length) return failed('Simulation omitted post-state');
    const minSlot = Math.max(0, ...input.read.accounts.map(a => a.slot), ...baseline.read.accounts.map(a => a.slot));
    if (result.slot < minSlot || result.accounts.some(a => a !== null && a.slot !== result.slot)) return failed('Simulation state predates verified reads');
    // The RPC contract cannot pin a bank for both calls. Discard comparisons if the live baseline moved.
    const stable = addresses.length ? await verified(rpc, addresses) : NOTHING_READ;
    if (baseline.accounts.some((a, i) => !sameState(a, stable.accounts[i]!))) return failed('Account state changed during simulation');
    const diffs = balanceDiffs(expected.targets, addresses, baseline.accounts, result.accounts);
    // Fee payer SOL includes an RPC fee whose value is absent from the frozen simulation contract.
    if (diffs.some(d => d.account === feePayer && d.asset.mint === 'SOL')) return { scope, verdict: 'unconfirmed', error: 'Fee payer balance includes transaction fees', ...units, diffs };
    const contradicted = diffs.some(d => {
      const delta = expected.deltas.get(balanceKey(d));
      return delta !== undefined && BigInt(d.after) - BigInt(d.before) !== delta;
    });
    return { scope, verdict: contradicted ? 'contradicted' : expected.covered ? 'confirmed' : 'unconfirmed',
      ...(expected.keeper && !contradicted ? { reason: 'notFilledYet' as const } : {}), ...units, diffs };
  } catch (error) {
    if (error instanceof EndpointMismatchError) throw error;
    return failed(error instanceof Error ? error.message : 'Simulation unavailable');
  }
}

/** Pre-approval projection: label only as "Simulated as vault". This never authorizes execute. */
export async function simulateInnerAsVault(rpc: Rpc, input: Common & Omit<Parameters<typeof buildSimulationEnvelope>[0], 'blockhash'>): Promise<SimulationCheck> {
  requireMatch(input.read);
  try {
    // `run()` passes `replaceRecentBlockhash: true`, so a placeholder blockhash avoids an unnecessary RPC round trip.
    const txB64 = buildSimulationEnvelope({ ...input, blockhash: PublicKey.default.toBase58() });
    const keeperDeposits = keeperDepositsFor(input.actions, decompileStoredMessage(input.message, input), input.keeperDeposits);
    return await run(rpc, { ...input, keeperDeposits }, 'innerAsVault', txB64, input.feePayer);
  } catch (error) {
    if (error instanceof EndpointMismatchError) throw error;
    return { scope: 'innerAsVault', verdict: 'unconfirmed', reason: 'programError', error: error instanceof Error ? error.message : 'Simulation unavailable', diffs: [] };
  }
}

/** Simulate the actual prepared execute, including its fresh venue prelude; never substitute the inner envelope. */
export async function simulateExecute(rpc: Rpc, input: Common & { transaction: PreparedTx; lookupTables?: readonly AddressLookupTableAccount[] }): Promise<SimulationCheck> {
  requireMatch(input.read);
  try {
    const prepared = input.transaction;
    if (prepared.purpose !== 'proposal.execute' || !prepared.transactionIndex) throw new Error('Expected a prepared vault execute');
    const tx = VersionedTransaction.deserialize(decodeBase64(prepared.txB64));
    const outer = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: [...(input.lookupTables ?? [])] });
    if (outer.payerKey.toBase58() !== prepared.feePayer) throw new Error('Execute fee payer differs');
    const calls = outer.instructions.filter(ix => ix.programId.toBase58() === SQUADS_PROGRAM);
    const call = calls[0];
    const discriminator = generated.vaultTransactionExecuteInstructionDiscriminator;
    const multisigPda = new PublicKey(prepared.multisig), index = BigInt(prepared.transactionIndex);
    const proposal = getProposalPda({ multisigPda, transactionIndex: index })[0].toBase58();
    const transaction = getTransactionPda({ multisigPda, index })[0].toBase58();
    if (calls.length !== 1 || !call || call.data.length !== 8 || !discriminator.every((b, i) => call.data[i] === b) ||
        call.keys[0]?.pubkey.toBase58() !== prepared.multisig || call.keys[1]?.pubkey.toBase58() !== proposal || call.keys[2]?.pubkey.toBase58() !== transaction) throw new Error('Prepared transaction is not the named vault execute');
    let runInput: Common = input;
    if (input.actions.some(a => a.kind === 'perp.open' && a.venue === 'jupiter' && a.settle === 'keeper')) {
      const state = await verified(rpc, [transaction]);
      const info = state.accounts[0];
      if (!info || info.owner !== SQUADS_PROGRAM) throw new Error('Missing verified vault transaction');
      const stored = accounts.VaultTransaction.fromAccountInfo({ owner: new PublicKey(info.owner), data: Buffer.from(decodeBase64(info.dataB64)),
        executable: info.executable, lamports: 0 })[0];
      const inner = decompileStoredMessage(stored.message, { lookupTables: input.lookupTables });
      const keeperDeposits = keeperDepositsFor(input.actions, inner, input.keeperDeposits);
      runInput = { ...input, keeperDeposits, read: { ...input.read, accounts: [...input.read.accounts, ...state.read.accounts] } };
    }
    return await run(rpc, runInput, 'execute', prepared.txB64, prepared.feePayer);
  } catch (error) {
    if (error instanceof EndpointMismatchError) throw error;
    return { scope: 'execute', verdict: 'unconfirmed', reason: 'programError', error: error instanceof Error ? error.message : 'Simulation unavailable', diffs: [] };
  }
}
