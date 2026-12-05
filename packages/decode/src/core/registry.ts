import type { Address, AssetRef, DecodedAction, Ix, RiskFlag } from "@opensquadron/contracts";
import { decodeBase64, encodeHex } from "./bytes.ts";

/** Metadata must come from the caller's verified account reads on the signing path. */
export type DecodeContext = {
  assets?: ReadonlyMap<Address, AssetRef>;
  tokenAccounts?: ReadonlyMap<Address, AssetRef>;
  /** Locally derived Squads vault address for the proposal being decoded, when known. */
  vault?: Address | null;
  /** Two-endpoint verified Percolator portfolio address -> owner address. */
  percolatorPortfolioOwners?: ReadonlyMap<Address, Address>;
  /** When true, Percolator bilateral trades and portfolio closes require verified portfolio ownership. */
  requireVerifiedPortfolioOwners?: boolean;
  /** Squadron-controlled keys (vault PDAs and ephemeral signers of the transaction). */
  squadronKeys?: ReadonlySet<Address>;
};
export type DecodeResult = { actions: DecodedAction[]; flags: RiskFlag[] };
export type InstructionDecoder = (instruction: Ix, context: DecodeContext) => DecodeResult | null;

/** An instance belongs to its caller; registration never mutates a global registry. */
export class DecoderRegistry {
  private readonly decoders = new Map<Address, InstructionDecoder>();

  register(programId: Address, decoder: InstructionDecoder): this {
    if (this.decoders.has(programId)) throw new Error(`Decoder already registered for ${programId}`);
    this.decoders.set(programId, decoder);
    return this;
  }

  decode(instruction: Ix, context: DecodeContext = {}): DecodeResult {
    const bytes = decodeBase64(instruction.dataB64);
    const decoder = this.decoders.get(instruction.programId);
    let result: DecodeResult | null = null;
    try { result = decoder?.(instruction, context) ?? null; } catch { /* Fail closed to raw bytes. */ }
    if (result && result.actions.length > 0) return result;
    return {
      actions: [{ kind: "unknown", programId: instruction.programId, accounts: instruction.keys.map(key => ({ ...key })), dataHex: encodeHex(bytes) }],
      flags: [riskFlag("UNKNOWN_PROGRAM", { programId: instruction.programId, reason: decoder ? "unsupportedOrMalformedInstruction" : "unregisteredProgram" })],
    };
  }
}

export function riskFlag(code: RiskFlag["code"], evidence: RiskFlag["evidence"]): RiskFlag {
  return { code, severity: "danger", enforcement: "advisory", evidence };
}

/** Decimal placement only: raw u64 values never pass through a floating point value. */
export function rawAmount(raw: bigint, decimals: number): string {
  if (raw < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("Invalid raw amount or decimals");
  if (decimals === 0) return raw.toString();
  const digits = raw.toString().padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return `${digits.slice(0, -decimals)}${fraction ? `.${fraction}` : ""}`;
}
