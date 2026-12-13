/** Only recorded transaction data crosses from the archived proof to the browser. */
export interface Receipt {
  label: string;
  signature: string;
  slot?: number;
  succeeded: boolean | null;
  failureName?: string;
}

export interface ReceiptGroup {
  id: string;
  title: string;
  receipts: Receipt[];
  squadron?: string;
}

export interface ProofIndex {
  notice?: string;
  rehearsal?: { source: string; run: number; collectedAt: string; venue: string };
  groups: ReceiptGroup[];
}

/** Only an explicit null on the original record denotes a successful transaction. */
export function outcome(expectedError: unknown): boolean | null {
  if (expectedError === undefined) return null;
  return expectedError === null;
}
