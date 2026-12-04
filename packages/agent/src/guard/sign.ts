/**
 * The only path from an agent transaction to an agent signature (PLAN sections 3.7 and 6, decision 14).
 *
 * `signProposalOnly` runs `assertProposalOnly` on the prepared bytes first. A vote, an execute, a config
 * transaction or any other program is refused there, before the signer is called. Only the bytes the
 * guard checked are signed, and the signature is verified against the agent address before it is
 * placed. The signer is a capability: it signs a message and never hands out its secret.
 */
import { createPublicKey, verify } from "node:crypto";
import type { Address, PreparedTx, Sig, SignIntent } from "@opensquadron/contracts";
import { assertProposalOnly } from "@opensquadron/txcheck";
import type { CheckedTx, VerifyOptions } from "@opensquadron/txcheck";
import { PublicKey } from "@solana/web3.js";

/** An Ed25519 key that signs a message and never exposes its secret. */
export interface AgentSigner {
  readonly address: Address;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface GuardedSignature {
  /** The checked transaction with the agent signature in the fee payer slot, standard base64. */
  txB64: string;
  /** The agent signature, base58: the transaction id once it lands. */
  signature: Sig;
  /** What the guard read from the bytes. */
  checked: CheckedTx;
}

/** Raised when a signer returns something that is not a valid signature of the checked bytes. */
export class AgentSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentSignatureError";
  }
}

const ED25519_SPKI_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

/** Reads the compact-u16 signature count at the start of a wire transaction. */
function signatureHeader(bytes: Uint8Array): { count: number; offset: number } {
  let count = 0;
  let offset = 0;
  for (let shift = 0; shift < 21; shift += 7) {
    const b = bytes[offset++];
    if (b === undefined) throw new AgentSignatureError("The transaction has no signature header.");
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { count, offset };
  }
  throw new AgentSignatureError("The transaction signature header is malformed.");
}

/** True when `signature` is a valid Ed25519 signature of `message` by `address`. */
export function verifyAgentSignature(address: Address, message: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  const raw = new PublicKey(address).toBytes();
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
  spki.set(ED25519_SPKI_PREFIX);
  spki.set(raw, ED25519_SPKI_PREFIX.length);
  const key = createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" });
  return verify(null, message, key, signature);
}

/**
 * Checks `prepared` with `assertProposalOnly` for the signer's address and `intent` (the proposal the
 * agent chose, never read from `prepared`), then signs exactly the checked bytes. Throws the guard's
 * `TxRefusedError` without calling the signer when the transaction does more than create that proposal
 * or a buffer for it.
 */
export async function signProposalOnly(prepared: PreparedTx, signer: AgentSigner, intent: SignIntent, options: VerifyOptions = {}): Promise<GuardedSignature> {
  const checked = assertProposalOnly(prepared, signer.address, intent, options);
  const bytes = Uint8Array.from(checked.bytes);
  const { count, offset } = signatureHeader(bytes);
  // The guard admits the agent key as the only signer, so its slot is the only slot.
  if (count !== 1) throw new AgentSignatureError("An agent transaction carries exactly one signature slot.");
  const slot = bytes.subarray(offset, offset + 64);
  if (slot.length !== 64 || slot.some((b) => b !== 0)) throw new AgentSignatureError("The agent signature slot is not empty.");
  const message = bytes.slice(offset + 64);
  const signature = await signer.sign(message.slice());
  if (!verifyAgentSignature(signer.address, message, signature)) {
    throw new AgentSignatureError("The signer returned a signature that does not verify for the agent address.");
  }
  bytes.set(signature, offset);
  return { txB64: Buffer.from(bytes).toString("base64"), signature: base58(signature), checked };
}
