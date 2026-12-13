import type { ProofIndex } from "./records.ts";

/** Keep the archive, including its internal ledger and account list, out of the web build. */
export async function loadProof(): Promise<ProofIndex> {
  if (import.meta.env.DEV) {
    const { loadPreview } = await import("./devFiles.ts");
    return loadPreview();
  }
  return (await import("./published.json")).default;
}

export const proofQuery = {
  queryKey: ["opensquadron", "proof"],
  queryFn: loadProof,
  staleTime: Infinity,
  retry: 1,
} as const;
