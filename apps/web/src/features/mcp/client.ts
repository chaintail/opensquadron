import type { PairedClient } from "@opensquadron/contracts";

/** One signed-in member's hosted connections. Local readers never contact this API. */
export interface McpClient {
  list(signal?: AbortSignal): Promise<PairedClient[]>;
  remove(clientId: string): Promise<void>;
}
