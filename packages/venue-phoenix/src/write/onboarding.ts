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

function assertAddress(value: string, label: string): Address {
  return new PublicKey(value).toBase58() || (() => { throw new Error(`Invalid ${label}`); })();
}

function rawIxToWeb3(raw: RawRegisterInstruction): TransactionInstruction {
  const bytes = Uint8Array.from(raw.data, (b) => {
    if (!Number.isInteger(b) || b < 0 || b > 255) throw new Error('Invalid byte in Phoenix register instruction');
    return b;
  });
  return new TransactionInstruction({
    programId: new PublicKey(raw.programId),
    keys: raw.keys.map((k) => ({
      pubkey: new PublicKey(k.pubkey),
      isSigner: Boolean(k.isSigner),
      isWritable: Boolean(k.isWritable),
    })),
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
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

  if (includeRegister) {
    const reg = web3Ixs[0]!;
    const expectedReg = kitToWeb3Instruction(buildRegisterTraderKitIx({
      payer: feePayer,
      trader: vault,
      traderAccount: expectedTraderPda,
      maxPositions,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    }));
    if (
      reg.keys.length !== expectedReg.keys.length
      || reg.keys.some((k, idx) =>
        k.pubkey.toBase58() !== expectedReg.keys[idx]!.pubkey.toBase58()
        || k.isSigner !== expectedReg.keys[idx]!.isSigner
        || k.isWritable !== expectedReg.keys[idx]!.isWritable)
    ) {
      throw new Error('Phoenix onboarding RegisterTrader accounts differ from the verified layout');
    }
    if (!bytesEqual(new Uint8Array(reg.data), new Uint8Array(expectedReg.data))) {
      throw new Error('Phoenix onboarding RegisterTrader data differs from the verified layout');
    }
  }

  const cap = web3Ixs[includeRegister ? 1 : 0]!;
  if (cap.data.length < 8 || !bytesEqual(new Uint8Array(cap.data.subarray(0, 8)), ETERNAL_DISCRIMINANTS.SET_TRADER_CAPABILITIES_DELEGATED)) {
    throw new Error('Phoenix onboarding capability instruction discriminator mismatch');
  }
  if (
    cap.keys.length < 6
    || cap.keys[0]!.pubkey.toBase58() !== PHOENIX_ETERNAL_PROGRAM_ID
    || cap.keys[1]!.pubkey.toBase58() !== PHOENIX_LOG_AUTHORITY
    || cap.keys[2]!.pubkey.toBase58() !== PHOENIX_GLOBAL_CONFIG
  ) {
    throw new Error('Phoenix onboarding capability instruction header accounts mismatch');
  }
  const signers = cap.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58());
  if (signers.length !== 1 || signers[0] !== onboarder) {
    throw new Error('Phoenix onboarding capability instruction must require only the onboarder signature');
  }
  if (cap.keys.some((k) => k.pubkey.toBase58() === feePayer)) {
    throw new Error('Phoenix onboarding capability instruction must not reference the fee payer');
  }
  if (!cap.keys.some((k) => k.pubkey.toBase58() === expectedTraderPda && k.isWritable && !k.isSigner)) {
    throw new Error('Phoenix onboarding capability instruction must write the vault trader PDA');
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
  if (tx.message.compiledInstructions.length < 1 || tx.message.compiledInstructions.length > 2) {
    throw new Error('Onboarding transaction has unexpected instruction count');
  }
  for (const compiled of tx.message.compiledInstructions) {
    const program = keys[compiled.programIdIndex]?.toBase58();
    if (program !== PHOENIX_ETERNAL_PROGRAM_ID) {
      throw new Error(`Onboarding transaction contains foreign program ${program ?? 'unknown'}`);
    }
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

/** Submits a previously built onboarding request through an injected fetch transport (for web runtime / tests). */
export async function submitOnboarding(
  request: OnboardingSubmitRequest,
  fetchFn: OnboardingFetchFn,
  timeoutMs = 30_000,
): Promise<OnboardingSubmitReceipt> {
  const response = await fetchFn(request.url, {
    method: request.method,
    headers: { ...request.headers },
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Phoenix onboarding submit answered ${response.status}: ${text.slice(0, 200)}`);
  }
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
        throw new Error(`Phoenix build-register-ixs answered ${response.status}: ${text.slice(0, 200)}`);
      }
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
