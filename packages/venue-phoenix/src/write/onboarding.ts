import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { Address, Ctx, Onboarding } from '@opensquadron/contracts';
import { OnboardingBuildSchema } from '@opensquadron/contracts';
import {
  PHOENIX_API_URL,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_LOG_AUTHORITY,
} from '../pins.ts';
import { decodeTrader } from './accounts.ts';
import { Buffer, bytesEqual, decodeBase64Strict, encodeBase64 } from './bytes.ts';
import { kitToWeb3Instruction } from './kit.ts';
import {
  ETERNAL_DISCRIMINANTS,
  PHOENIX_ATB_HEADER,
  PHOENIX_GTI_HEADER,
  REQUIRED_TRADER_CAPABILITY_MASK,
  buildRegisterTraderKitIx,
  phoenixTraderAddress,
} from './wire.ts';

const PACKET_LIMIT_BYTES = 1232;
const DEFAULT_MAX_POSITIONS = 32;

export interface OnboardingFetchInit {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'error';
}

export type OnboardingFetchFn = (
  url: string,
  init?: OnboardingFetchInit,
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface RawRegisterInstruction {
  readonly programId: Address;
  readonly keys: readonly { readonly pubkey: Address; readonly isSigner: boolean; readonly isWritable: boolean }[];
  readonly data: readonly number[];
}

export interface BuildRegisterIxsResponse {
  readonly instructions: readonly RawRegisterInstruction[];
  readonly traderPda: Address;
  readonly traderOnboarder: Address;
  readonly txFeePayer: Address;
  readonly maxPositions: number;
  readonly includeRegisterTrader?: boolean;
}

export interface OnboardingSubmitRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: {
    readonly transaction: string;
    readonly traderAuthority: Address;
    readonly txFeePayer: Address;
    readonly maxPositions: number;
    readonly traderPdaIndex: number;
    readonly traderSubaccountIndex: number;
  };
}

export interface OnboardingSubmitReceipt {
  readonly signature: string;
  readonly traderPda: Address;
  readonly traderOnboarder: Address;
  readonly txFeePayer: Address;
  readonly maxPositions: number;
  readonly includeRegisterTrader: boolean;
}

export interface PhoenixOnboardingOptions {
  readonly apiUrl?: string;
  readonly fetch?: OnboardingFetchFn;
  readonly maxPositions?: number;
  readonly timeoutMs?: number;
}

// G-X1a's independently recorded mainnet profile. A rotated signer, delegation account
// or changed capability set requires a new verified profile before a wallet is asked.
const ONBOARDER = 'EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z';
const DELEGATION = '6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr';

function assertAddress(value: string, label: string): Address {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44 || new PublicKey(value).toBase58() !== value) {
    throw new Error('Invalid Phoenix ' + label);
  }
  return value;
}

function rawIxToWeb3(raw: RawRegisterInstruction): TransactionInstruction {
  if (!Array.isArray(raw.data) || !Array.isArray(raw.keys) || raw.keys.length > 16 || raw.data.length > 64) {
    throw new Error('Invalid Phoenix registration instruction');
  }
  const bytes = Uint8Array.from(raw.data, (b) => {
    if (!Number.isInteger(b) || b < 0 || b > 255) throw new Error('Invalid byte in Phoenix register instruction');
    return b;
  });
  return new TransactionInstruction({
    programId: new PublicKey(assertAddress(raw.programId, 'program')),
    keys: raw.keys.map((k) => {
      if (typeof k.isSigner !== 'boolean' || typeof k.isWritable !== 'boolean') {
        throw new Error('Invalid Phoenix registration account privileges');
      }
      return { pubkey: new PublicKey(assertAddress(k.pubkey, 'account')), isSigner: k.isSigner, isWritable: k.isWritable };
    }),
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
}

function registration(vault: Address, payer: Address, maxPositions: number, includeRegister: boolean) {
  const trader = phoenixTraderAddress(vault, 0, 0);
  const addresses = [
    PHOENIX_ETERNAL_PROGRAM_ID, PHOENIX_LOG_AUTHORITY, PHOENIX_GLOBAL_CONFIG,
    ONBOARDER, DELEGATION, trader, PHOENIX_GTI_HEADER, PHOENIX_ATB_HEADER,
  ];
  if (new Set([...addresses, vault, payer, PublicKey.default.toBase58()]).size !== addresses.length + 3) {
    throw new Error('The Phoenix trader, fee payer and program accounts must be distinct');
  }
  const capabilities = new TransactionInstruction({
    programId: new PublicKey(PHOENIX_ETERNAL_PROGRAM_ID),
    keys: addresses.map((address, i) => ({ pubkey: new PublicKey(address), isSigner: i === 3, isWritable: i >= 4 })),
    // Six distinct enabled capabilities in the exact order of the reviewed G-X1a instruction.
    data: Buffer.from([...ETERNAL_DISCRIMINANTS.SET_TRADER_CAPABILITIES_DELEGATED,
      6, 0, 0, 0, 0, 1, 1, 1, 3, 1, 2, 1, 4, 1, 5, 1]),
  });
  const register = kitToWeb3Instruction(buildRegisterTraderKitIx({ payer, trader: vault, traderAccount: trader, maxPositions }));
  return includeRegister ? [register, capabilities] : [capabilities];
}

/**
 * Verifies the instructions returned by Phoenix `/v1/exchange/build-register-ixs` before asking the
 * human fee payer to sign. Rejects any unexpected program, account, signer or capability instruction
 * touching the fee payer.
 */
export function verifyRegisterInstructions(
  response: BuildRegisterIxsResponse,
  expected: { vault: Address; feePayer: Address; maxPositions?: number },
): TransactionInstruction[] {
  const vault = assertAddress(expected.vault, 'vault');
  const feePayer = assertAddress(expected.feePayer, 'feePayer');
  const maxPositions = expected.maxPositions ?? DEFAULT_MAX_POSITIONS;
  const expectedTraderPda = phoenixTraderAddress(vault, 0, 0);

  if (response.traderPda !== expectedTraderPda) {
    throw new Error(`Phoenix onboarding traderPda mismatch: got ${response.traderPda}, expected ${expectedTraderPda}`);
  }
  if (response.txFeePayer !== feePayer) {
    throw new Error(`Phoenix onboarding txFeePayer mismatch: got ${response.txFeePayer}, expected ${feePayer}`);
  }
  const onboarder = assertAddress(response.traderOnboarder, 'traderOnboarder');
  if (response.maxPositions !== maxPositions || onboarder !== ONBOARDER ||
      (response.includeRegisterTrader !== undefined && typeof response.includeRegisterTrader !== 'boolean')) {
    throw new Error('Phoenix registration profile changed. No signature was requested.');
  }
  if (onboarder === feePayer || onboarder === vault) {
    throw new Error('Phoenix onboarding traderOnboarder must be distinct from feePayer and vault');
  }
  if (!Array.isArray(response.instructions) || response.instructions.length < 1 || response.instructions.length > 2) {
    throw new Error(`Phoenix onboarding returned unexpected instruction count: ${response.instructions?.length}`);
  }

  const includeRegister = response.includeRegisterTrader !== false;
  if (includeRegister && response.instructions.length !== 2) {
    throw new Error('Phoenix onboarding with RegisterTrader must return exactly two instructions');
  }
  if (!includeRegister && response.instructions.length !== 1) {
    throw new Error('Phoenix onboarding without RegisterTrader must return exactly one capability instruction');
  }

  const web3Ixs = response.instructions.map(rawIxToWeb3);
  for (const ix of web3Ixs) {
    if (ix.programId.toBase58() !== PHOENIX_ETERNAL_PROGRAM_ID) {
      throw new Error(`Phoenix onboarding returned foreign program ${ix.programId.toBase58()}`);
    }
  }

  const expectedIxs = registration(vault, feePayer, maxPositions, includeRegister);
  const cap = web3Ixs.at(-1)!;
  if (cap.keys.some((k) => k.pubkey.toBase58() === feePayer)) {
    throw new Error('Phoenix onboarding capability instruction must not reference the fee payer');
  }
  for (const [i, ix] of web3Ixs.entries()) {
    const want = expectedIxs[i]!;
    const name = i === 0 && includeRegister ? 'RegisterTrader' : 'capability';
    if (ix.keys.length !== want.keys.length || ix.keys.some((key, idx) => {
      const other = want.keys[idx]!;
      return !key.pubkey.equals(other.pubkey) || key.isSigner !== other.isSigner || key.isWritable !== other.isWritable;
    })) throw new Error('Phoenix onboarding ' + name + ' accounts differ from the verified layout');
    if (!bytesEqual(ix.data, want.data)) {
      throw new Error('Phoenix onboarding ' + name + ' data differs from the verified layout');
    }
  }
  return web3Ixs;
}

/**
 * Builds the HTTP request body for `POST /v1/exchange/send-register-ixs` from the fee payer's partially
 * signed v0 transaction and stops before sending. Validates the fee payer signature slot and that every
 * instruction in the signed transaction targets the pinned Phoenix Eternal program.
 */
export function buildOnboardingSubmitRequest(params: {
  signedTxB64: string;
  vault: Address;
  feePayer: Address;
  maxPositions?: number;
  apiUrl?: string;
}): OnboardingSubmitRequest {
  const vault = assertAddress(params.vault, 'vault');
  const feePayer = assertAddress(params.feePayer, 'feePayer');
  const maxPositions = params.maxPositions ?? DEFAULT_MAX_POSITIONS;
  if (!Number.isInteger(maxPositions) || maxPositions < 1 || maxPositions > 128) {
    throw new RangeError('maxPositions must be in 1..128');
  }
  const rawBytes = decodeBase64Strict(params.signedTxB64);
  if (rawBytes === null) throw new Error('Invalid base64 signed onboarding transaction');
  if (rawBytes.length > PACKET_LIMIT_BYTES) throw new Error('Signed onboarding transaction exceeds packet limit');

  const tx = VersionedTransaction.deserialize(rawBytes);
  if (tx.version !== 0) throw new Error('Onboarding transaction must be version 0');
  const keys = tx.message.staticAccountKeys;
  if (keys.length === 0 || keys[0]!.toBase58() !== feePayer) {
    throw new Error('Onboarding transaction fee payer does not match');
  }
  const payerSig = tx.signatures[0];
  if (!payerSig || payerSig.every((b) => b === 0)) {
    throw new Error('Onboarding transaction must be signed by the fee payer before building submit request');
  }
  const count = tx.message.compiledInstructions.length;
  if (count < 1 || count > 2 || tx.signatures.length !== 2 || tx.signatures[1]!.some(b => b !== 0) ||
      !bytesEqual(rawBytes, tx.serialize())) {
    throw new Error('Unexpected Phoenix registration wire format or signature count');
  }
  const expected = new TransactionMessage({
    payerKey: new PublicKey(feePayer), recentBlockhash: tx.message.recentBlockhash,
    instructions: registration(vault, feePayer, maxPositions, count === 2),
  }).compileToV0Message();
  if (!bytesEqual(tx.message.serialize(), expected.serialize())) {
    throw new Error('The signed message differs from the verified Phoenix registration');
  }

  const baseUrl = (params.apiUrl ?? PHOENIX_API_URL).replace(/\/+$/, '');
  return {
    url: `${baseUrl}/v1/exchange/send-register-ixs`,
    method: 'POST',
    headers: Object.freeze({
      'content-type': 'application/json',
      accept: 'application/json',
    }),
    body: {
      transaction: params.signedTxB64,
      traderAuthority: vault,
      txFeePayer: feePayer,
      maxPositions,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    },
  };
}

function signatureText(signature: Uint8Array): string {
  let n = 0n;
  for (const b of signature) n = n * 256n + BigInt(b);
  let text = '';
  while (n > 0n) {
    text = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Number(n % 58n)]! + text;
    n /= 58n;
  }
  for (const b of signature) {
    if (b !== 0) break;
    text = '1' + text;
  }
  return text;
}

/** Submits a previously built onboarding request through an injected fetch transport (for web runtime / tests). */
export async function submitOnboarding(
  request: OnboardingSubmitRequest,
  fetchFn: OnboardingFetchFn,
  timeoutMs = 30_000,
): Promise<OnboardingSubmitReceipt> {
  // Capture the exact body before the asynchronous signature check and validate again at
  // this public boundary. Only Phoenix can fill the second signature slot.
  const body = { ...request.body };
  const url = request.url;
  const headers = { ...request.headers };
  const canonical = buildOnboardingSubmitRequest({
    signedTxB64: body.transaction, vault: body.traderAuthority, feePayer: body.txFeePayer, maxPositions: body.maxPositions,
  }).body;
  if (body.traderPdaIndex !== 0 || body.traderSubaccountIndex !== 0) throw new Error('Unexpected Phoenix subaccount');
  const tx = VersionedTransaction.deserialize(decodeBase64Strict(canonical.transaction)!);
  const payer = await crypto.subtle.importKey('raw', Uint8Array.from(tx.message.staticAccountKeys[0]!.toBytes()),
    { name: 'Ed25519' }, false, ['verify']);
  if (!await crypto.subtle.verify('Ed25519', payer, Uint8Array.from(tx.signatures[0]!), Uint8Array.from(tx.message.serialize()))) {
    throw new Error('The Phoenix registration fee payer signature did not verify');
  }
  const signature = signatureText(tx.signatures[0]!);
  const response = await fetchFn(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(canonical),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Phoenix onboarding submit answered ${response.status}`);
  }
  if (text.length > 4096) throw new Error('Unexpected Phoenix registration receipt size');
  const parsed = JSON.parse(text) as Partial<OnboardingSubmitReceipt>;
  if (
    typeof parsed.signature !== 'string' || parsed.signature.length === 0
    || typeof parsed.traderPda !== 'string'
    || typeof parsed.traderOnboarder !== 'string'
    || typeof parsed.txFeePayer !== 'string'
    || typeof parsed.maxPositions !== 'number'
  ) {
    throw new Error('Phoenix onboarding submit returned an incomplete response');
  }
  if (parsed.signature !== signature || parsed.traderPda !== phoenixTraderAddress(canonical.traderAuthority, 0, 0) ||
      parsed.traderOnboarder !== ONBOARDER || parsed.txFeePayer !== canonical.txFeePayer ||
      parsed.maxPositions !== canonical.maxPositions ||
      parsed.includeRegisterTrader !== (tx.message.compiledInstructions.length === 2)) {
    throw new Error('The Phoenix submission receipt does not match the signed registration');
  }
  return {
    signature: parsed.signature,
    traderPda: assertAddress(parsed.traderPda, 'traderPda'),
    traderOnboarder: assertAddress(parsed.traderOnboarder, 'traderOnboarder'),
    txFeePayer: assertAddress(parsed.txFeePayer, 'txFeePayer'),
    maxPositions: parsed.maxPositions,
    includeRegisterTrader: parsed.includeRegisterTrader !== false,
  };
}

/**
 * Web-only Phoenix onboarding adapter (`PerpsVenue['onboarding']`).
 * Outside `PreparedTx`: the vault is only a read-only address, the human fee payer signs the v0
 * registration transaction, and Phoenix's API adds the onboarder signature on HTTP submit.
 */
export function createPhoenixOnboarding(options: PhoenixOnboardingOptions = {}): Onboarding {
  const apiUrl = (options.apiUrl ?? PHOENIX_API_URL).replace(/\/+$/, '');
  const fetchFn: OnboardingFetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const maxPositions = options.maxPositions ?? DEFAULT_MAX_POSITIONS;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return {
    async build(c: Ctx, vault: Address, feePayer: Address): Promise<{ txB64: string; submitUrl: string }> {
      const checkedVault = assertAddress(vault, 'vault');
      const checkedFeePayer = assertAddress(feePayer, 'feePayer');

      const response = await fetchFn(`${apiUrl}/v1/exchange/build-register-ixs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          traderAuthority: checkedVault,
          txFeePayer: checkedFeePayer,
          maxPositions,
        }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`Phoenix build-register-ixs answered ${response.status}`);
      }
      if (text.length > 16_384) throw new Error('Unexpected Phoenix registration response size');
      const payload = JSON.parse(text) as BuildRegisterIxsResponse;
      const instructions = verifyRegisterInstructions(payload, {
        vault: checkedVault,
        feePayer: checkedFeePayer,
        maxPositions,
      });

      const { blockhash } = await c.rpc.getLatestBlockhash({ commitment: 'finalized' });
      const message = new TransactionMessage({
        payerKey: new PublicKey(checkedFeePayer),
        recentBlockhash: blockhash,
        instructions,
      }).compileToV0Message();
      const tx = new VersionedTransaction(message);
      const wire = tx.serialize();
      if (wire.length > PACKET_LIMIT_BYTES) {
        throw new Error(`Phoenix onboarding transaction exceeds ${PACKET_LIMIT_BYTES} bytes (${wire.length})`);
      }

      return OnboardingBuildSchema.parse({
        txB64: encodeBase64(wire),
        submitUrl: `${apiUrl}/v1/exchange/send-register-ixs`,
      });
    },

    async confirm(c: Ctx, vault: Address): Promise<boolean> {
      const checkedVault = assertAddress(vault, 'vault');
      const traderPda = phoenixTraderAddress(checkedVault, 0, 0);
      const account = await c.rpc.getAccount(traderPda, { commitment: 'finalized' });
      if (!account) return false;
      try {
        const trader = decodeTrader(account);
        return (
          trader.key === traderPda
          && trader.authority === checkedVault
          && trader.positionAuthority === checkedVault
          && (trader.capabilityFlags & REQUIRED_TRADER_CAPABILITY_MASK) === REQUIRED_TRADER_CAPABILITY_MASK
        );
      } catch {
        return false;
      }
    },
  };
}
