import type { Address } from "@opensquadron/contracts";

export type StopCode = "lookupTables" | "outsideSigner" | "nothingToRun" | "notMember" | "vaultMismatch" | "missing" | "tooLarge" | "changed" | "malformed" | "unsupported";

/** Something a proposal cannot carry, or reads that contradict the screen. Never acknowledged. */
export class ImportStop extends Error {
  readonly code: StopCode;
  /** The key that has to sign, for `outsideSigner`. */
  readonly key: Address | null;
  constructor(code: StopCode, message: string, key: Address | null = null) {
    super(message);
    this.name = "ImportStop";
    this.code = code;
    this.key = key;
  }
}
