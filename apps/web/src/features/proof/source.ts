/**
 * Where the Proof page reads its files.
 *
 * Release builds read `proof/cut1/*.json` from the repository, the files `npm run verify` checks
 * against the chain. Development builds read the local set under `./fixture` instead, so a screen
 * can be built and looked at before the chain has anything to record. That branch sits behind
 * `import.meta.env.DEV`, so a release bundle contains none of it.
 *
 * A folder with no files gives an empty list, never an invented entry.
 */
import { loadFrom } from "./extract.ts";
import type { Loaders, ProofFile } from "./extract.ts";

/** Lazy: a visitor who never opens the Proof page never downloads a proof file. */
const repoFiles = import.meta.glob("../../../../../proof/cut1/*.json", { import: "default" }) as Loaders;

export async function loadProof(): Promise<ProofFile[]> {
  if (import.meta.env.DEV) {
    const local = import.meta.glob("./fixture/*.json", { import: "default" }) as Loaders;
    return loadFrom(local);
  }
  return loadFrom(repoFiles);
}
