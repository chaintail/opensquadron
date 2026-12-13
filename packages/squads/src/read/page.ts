import { generated, types } from '@sqds/multisig';
import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, U64, VerifiedRead } from '@opensquadron/contracts';
import { decodeSquadsAccount, requireAddress, squadronSnapshot } from './accounts.ts';
import { proposalPda, transactionPda, u64 } from './pdas.ts';
import { proposalStatus } from './status.ts';

function host(endpoint: string) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid RPC host');
  return url.hostname.replace(/\.$/, '').toLowerCase();
}

export function samePair(read: VerifiedRead, endpoints?: VerifiedRead['endpoints']) {
  const pair = read.endpoints;
  if (host(pair[0]) === host(pair[1])) throw new Error('Stop: independent RPC hosts required');
  if (endpoints && (endpoints[0] !== pair[0] || endpoints[1] !== pair[1])) {
    throw new Error('Stop: verification endpoints changed during proposal history');
  }
}

/** Interrupt stalled adapters and propagate cancellation to any sibling calls. */
export async function withReadSignal<T>(signal: AbortSignal | undefined, run: (pending: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const pending = new AbortController();
  const abort = () => pending.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const interrupted = new Promise<never>((_, reject) => {
      pending.signal.addEventListener('abort', () => reject(pending.signal.reason), { once: true });
    });
    return await Promise.race([run(pending.signal), interrupted]);
  } finally {
    signal?.removeEventListener('abort', abort);
    pending.abort();
  }
}

export async function verified(rpc: Pick<Rpc, 'readVerified'>, addresses: Address[], options: ReadOptions, strict = false): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
  const result = await rpc.readVerified([...addresses], options);
  const { read } = result;
  if (read.match !== true || read.endpoints.length !== 2 || !read.endpoints[0] || !read.endpoints[1]
    || read.endpoints[0].replace(/\/$/, '') === read.endpoints[1].replace(/\/$/, '')) {
    throw new Error('Stop: independent RPC endpoints did not match');
  }
  if (result.accounts.length !== addresses.length) throw new Error('Verified account count mismatch');
  if (strict && read.accounts.length !== addresses.length) throw new Error('Verified receipt count mismatch');
  await Promise.all(Array.from(result.accounts, async (info, i) => {
    if (info === null && !strict) return;
    const address = addresses[i]!;
    if (info !== null) requireAddress(info, address, options.minContextSlot);
    // The receipt hashes an existence tag (1 present, 0 absent) followed by the data (packages/solana).
    const data = Buffer.from(info?.dataB64 ?? '', 'base64'), bytes = new Uint8Array(data.length + 1);
    bytes[0] = info === null ? 0 : 1; bytes.set(data, 1);
    const hash = [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!read.accounts.some(a => a.address === address && a.dataHash === hash &&
      (info === null ? Number.isSafeInteger(a.slot) && a.slot >= (options.minContextSlot ?? 0) : a.slot === info.slot))) {
      throw new Error(`Missing verified account receipt: ${address}`);
    }
  }));
  return result;
}

export function proposalAt(info: AccountInfo, multisig: Address, maxIndex?: bigint) {
  const p = decodeSquadsAccount(info, 'Proposal');
  const index = p.transactionIndex.toString();
  if (p.multisig.toBase58() !== multisig || u64(index) === 0n || (maxIndex !== undefined && u64(index) > maxIndex) || proposalPda(multisig, index) !== info.address) {
    throw new Error(`Proposal PDA, multisig or index mismatch: ${info.address}`);
  }
  return p;
}

export function pageAddresses(multisig: Address, page: U64[]): Address[] {
  return [multisig, ...page.flatMap(index => [proposalPda(multisig, index), transactionPda(multisig, index)])];
}

/** Decode a verified group. Governance and every proposal/transaction pair share one receipt. */
export function proposalViews(multisig: Address, page: U64[], result: Awaited<ReturnType<typeof verified>>, minContextSlot: number): ProposalView[] {
  const views: ProposalView[] = [];
  const currentInfo = requireAddress(result.accounts[0], multisig, minContextSlot);
  const current = squadronSnapshot(currentInfo, []);
  page.forEach((index, i) => {
    const pInfo = result.accounts[1 + 2 * i];
    if (!pInfo) return; // It may have closed between discovery and verification.
    const p = proposalAt(pInfo, multisig, u64(current.transactionIndex));
    const tInfo = requireAddress(result.accounts[2 + 2 * i], transactionPda(multisig, index), minContextSlot);
    // Discriminator selection is explicit: malformed vault data is never retried as config data.
    const header = Buffer.from(tInfo.dataB64, 'base64').subarray(0, 8);
    let kind: ProposalView['kind'];
    if (header.equals(Buffer.from(generated.vaultTransactionDiscriminator))) kind = 'vault';
    else if (header.equals(Buffer.from(generated.configTransactionDiscriminator))) kind = 'config';
    else if (header.equals(Buffer.from(generated.batchDiscriminator))) kind = 'batch';
    else throw new Error(`Unknown transaction discriminator: ${tInfo.address}`);
    const accountKind = kind === 'vault' ? 'VaultTransaction' : kind === 'config' ? 'ConfigTransaction' : 'Batch';
    const transaction = decodeSquadsAccount(tInfo, accountKind);
    if (transaction.multisig.toBase58() !== multisig || transaction.index.toString() !== index) throw new Error(`Transaction multisig or index mismatch: ${tInfo.address}`);
    views.push({
      multisig, index, kind, ...proposalStatus(p, current, kind),
      approved: p.approved.map(k => k.toBase58()), rejected: p.rejected.map(k => k.toBase58()), cancelled: p.cancelled.map(k => k.toBase58()),
      creator: transaction.creator.toBase58(), actions: [], flags: [], read: result.read,
      pdas: { proposal: pInfo.address, transaction: tInfo.address },
      ...('vaultIndex' in transaction ? { vaultIndex: transaction.vaultIndex } : {}),
      ...('message' in transaction ? { innerMessageB64: types.transactionMessageBeet.serialize({
        ...transaction.message,
        instructions: transaction.message.instructions.map(ix => ({ ...ix, accountIndexes: [...ix.accountIndexes], data: [...ix.data] })),
        addressTableLookups: transaction.message.addressTableLookups.map(lookup => ({ ...lookup, writableIndexes: [...lookup.writableIndexes], readonlyIndexes: [...lookup.readonlyIndexes] })),
      })[0].toString('base64') } : {}),
    });
  });
  return views;
}

/** Match the projection without trusting decoder labels or simulation metadata. */
export function assertSameProposal(current: ProposalView | undefined, view: ProposalView): asserts current is ProposalView {
  if (!current || current.kind !== view.kind || current.creator !== view.creator ||
      current.innerMessageB64 !== view.innerMessageB64 || current.status !== view.status ||
      current.statusAt !== view.statusAt || current.stale !== view.stale || current.threshold !== view.threshold ||
      current.rejectCutoff !== view.rejectCutoff || current.executableAt !== view.executableAt || current.vaultIndex !== view.vaultIndex ||
      (['approved', 'rejected', 'cancelled'] as const).some(field => current[field].length !== view[field].length ||
        current[field].some((key, i) => key !== view[field][i]))) {
    throw new Error('Proposal context differs from the selected view');
  }
}
