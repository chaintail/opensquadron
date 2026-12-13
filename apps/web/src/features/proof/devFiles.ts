/** Development builds only. The production page never imports these documents. */
import { groupTitle, loadFrom } from "./extract.ts";
import type { Loaders } from "./extract.ts";
import { outcome } from "./records.ts";
import type { ProofIndex } from "./records.ts";

const localFiles = import.meta.glob("./fixture/*.json", { import: "default" }) as Loaders;

export async function loadPreview(): Promise<ProofIndex> {
  const files = await loadFrom(localFiles);
  return {
    notice: "Local preview only. These entries are for development.",
    groups: files.map(({ stem, squadron, signatures }) => ({
      id: stem,
      title: groupTitle(stem),
      squadron,
      receipts: signatures.map((s) => ({
        signature: s.signature,
        label: s.label,
        succeeded: outcome(s.expectedError),
        failureName: s.expectedErrorName,
      })),
    })),
  };
}
