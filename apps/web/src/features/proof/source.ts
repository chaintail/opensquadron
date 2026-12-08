/**
 * Where the Proof page reads its files.
 *
 * Release builds read `proof/cut1/*.json` from the repository, the files `npm run verify` checks
 * against the chain. Development builds read a local set of files instead, so a screen
 * can be built and looked at before the chain has anything to record. That branch sits behind
 * `import.meta.env.DEV`, so a release bundle contains none of it.
 *
 * A folder with no files gives an empty list, never an invented entry.
 */
import { useQuery } from "@tanstack/react-query";
import { loadFrom, proofSquadron } from "./extract.ts";
import type { Loaders, ProofFile } from "./extract.ts";

/** Lazy: a visitor who never opens the Proof page never downloads a proof file. */
const repoFiles = import.meta.glob("../../../../../proof/cut1/*.json", { import: "default" }) as Loaders;

export async function loadProof(): Promise<ProofFile[]> {
  if (import.meta.env.DEV) {
    const { localFiles } = await import("./devFiles.ts");
    return loadFrom(localFiles);
  }
  return loadFrom(repoFiles);
}

/** One read shared by the Proof page and every screen that offers the recorded squadron. */
export const proofQuery = { queryKey: ["opensquadron", "proof"], queryFn: loadProof, staleTime: Infinity, retry: 1 } as const;

/** The squadron the proof files record, once they are read; undefined until then or when none is named. */
export function useProofSquadron(): string | undefined {
  const files = useQuery(proofQuery);
  return files.data ? proofSquadron(files.data) : undefined;
}
