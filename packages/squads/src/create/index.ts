import { Keypair, VersionedTransaction } from '@solana/web3.js';
import type { Rpc, SquadsBuilders } from '@opensquadron/contracts';
import { Buffer } from '../write/bytes.ts';
import { prepareCreation } from './prepare.ts';

export { SQUADRON_CREATE_DEFAULTS } from './prepare.ts';

/** Build on the caller's device. Only the throwaway create key signs here; the wallet signs next. */
export function createSquadsCreateBuilders(rpc: Rpc): Pick<SquadsBuilders, 'createSquadron'> {
  return {
    async createSquadron(input) {
      const createKey = Keypair.generate();
      const prepared = await prepareCreation(rpc, input, createKey.publicKey);
      const transaction = VersionedTransaction.deserialize(Buffer.from(prepared.txB64, 'base64'));
      transaction.sign([createKey]);
      return { ...prepared, txB64: Buffer.from(transaction.serialize()).toString('base64') };
    },
  };
}
