import { PublicKey, SystemProgram } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { AccountInfoSchema, CreateSquadronArgsSchema } from '@opensquadron/contracts';
import type { CreateSquadronArgs, PreparedTx, Rpc } from '@opensquadron/contracts';
import { Buffer } from '../write/bytes.ts';
import { PACKET_BYTES, squadsBytes, verified, wireSize } from '../write/wire.ts';

/** Spread these into the contract's required arguments; explicit zero and null remain deliberate choices. */
export const SQUADRON_CREATE_DEFAULTS = Object.freeze({ timeLockSec: 900, rentCollector: 'vault0' } as const satisfies
  Pick<CreateSquadronArgs, 'timeLockSec' | 'rentCollector'>);

const MAX_TIME_LOCK_SEC = 3 * 30 * 24 * 60 * 60;

function creationArgs(input: CreateSquadronArgs): CreateSquadronArgs {
  const a = CreateSquadronArgsSchema.parse({ ...SQUADRON_CREATE_DEFAULTS, ...input,
    timeLockSec: input.timeLockSec === undefined ? SQUADRON_CREATE_DEFAULTS.timeLockSec : input.timeLockSec,
    rentCollector: input.rentCollector === undefined ? SQUADRON_CREATE_DEFAULTS.rentCollector : input.rentCollector });
  if (a.members.length > 65_535) throw new Error('Too many squadron members');
  if (new Set(a.members.map(m => m.key)).size !== a.members.length) throw new Error('Duplicate squadron member');
  if (!a.members.some(m => m.initiate)) throw new Error('A squadron needs an Initiate member');
  if (!a.members.some(m => m.execute)) throw new Error('A squadron needs an Execute member');
  if (a.threshold > a.members.filter(m => m.vote).length) throw new Error('Threshold exceeds voting members');
  if (a.timeLockSec > MAX_TIME_LOCK_SEC) throw new Error('Time lock exceeds the Squads maximum of three months');
  if (!PublicKey.isOnCurve(new PublicKey(a.creator).toBytes())) throw new Error('Creator must be a wallet signing key');
  return a;
}

/** Internal unsigned stage, also used to compare the all-zero-signature golden vector. */
export async function prepareCreation(rpc: Rpc, input: CreateSquadronArgs, createKey: PublicKey): Promise<PreparedTx> {
  const a = creationArgs(input);
  const creator = new PublicKey(a.creator);
  if (createKey.equals(creator) || !PublicKey.isOnCurve(createKey.toBytes())) throw new Error('A separate create signing key is required');
  const programConfig = squads.getProgramConfigPda({})[0].toBase58();
  const [configInfo, payerInfo] = await verified(rpc, [programConfig, a.creator]);
  if (!configInfo) throw new Error('ProgramConfig account must exist');
  if (!payerInfo) throw new Error('Insufficient funds: creator account does not exist');
  const configAccount = AccountInfoSchema.parse(configInfo);
  const payerAccount = AccountInfoSchema.parse(payerInfo);
  const config = squads.accounts.ProgramConfig.deserialize(squadsBytes(configAccount, squads.generated.programConfigDiscriminator))[0];
  if (payerAccount.owner !== SystemProgram.programId.toBase58() || payerAccount.executable) {
    throw new Error('Creator must be a system-owned wallet');
  }
  // Read the current fee on every build. Never convert lamports through a JavaScript number.
  const creationFee = BigInt(config.multisigCreationFee.toString());
  if (BigInt(payerAccount.lamports) < creationFee) throw new Error(`Insufficient funds for creation fee: ${creationFee} lamports`);
  const [multisigPda] = squads.getMultisigPda({ createKey });
  const rentCollector = a.rentCollector === 'vault0' ? squads.getVaultPda({ multisigPda, index: 0 })[0]
    : a.rentCollector === null ? null : new PublicKey(a.rentCollector);
  const minContextSlot = Math.max(configAccount.slot, payerAccount.slot);
  const block = await rpc.getLatestBlockhash({ minContextSlot });
  if (!Number.isSafeInteger(block.slot) || block.slot < minContextSlot
    || !Number.isSafeInteger(block.lastValidBlockHeight) || block.lastValidBlockHeight < 0) {
    throw new Error('Blockhash context precedes the verified creation accounts or has invalid expiry');
  }
  const transaction = squads.transactions.multisigCreateV2({
    blockhash: block.blockhash, treasury: config.treasury, configAuthority: null, createKey, creator, multisigPda,
    threshold: a.threshold, timeLock: a.timeLockSec, rentCollector,
    members: a.members.map(m => ({ key: new PublicKey(m.key), permissions: {
      mask: (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0),
    } })),
  });
  const message = transaction.message;
  if (message.version !== 0) throw new Error('Squadron creation requires a v0 transaction');
  if (wireSize(message) > PACKET_BYTES) throw new Error('Squadron creation exceeds the 1232-byte packet limit');
  return {
    txB64: Buffer.from(transaction.serialize()).toString('base64'), purpose: 'squadron.create',
    multisig: multisigPda.toBase58(), feePayer: a.creator,
    requiredSigners: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map(k => k.toBase58()),
    squadsInstructions: ['multisig_create_v2'], preludePrograms: [],
    // Zero denotes no explicit budget instruction, matching the SDK vector and txcheck contract.
    computeUnitLimit: 0, lastValidBlockHeight: block.lastValidBlockHeight,
  };
}
