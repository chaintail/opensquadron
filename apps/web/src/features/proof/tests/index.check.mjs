/**
 * Local, deterministic publication step for the web app. Run with Node 24 and --write after
 * the source and its pinned hash have been reviewed. No RPCs and no writes to proof/.
 * The workspace test compares every byte, including ordering and the exact set of fields.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listAllSignatureRecords, parseJsonStrict, sha256Hex } from "../../../../../../tools/proof/cut1/common.mjs";
import { DEFAULT_HASH_PATH, DEFAULT_PROOF_PATH, parseRecordedHashFile, verifyCut1Proof } from "../../../../../../tools/proof/cut1/verify.mjs";
import { outcome } from "../records.ts";

export const output = new URL("../published.json", import.meta.url);

/** A new file, venue or role requires its own attribution. Never infer that it was live. */
export function project(doc) {
  const venue = doc.venues[0];
  const journal = doc.journals[0];
  if (doc.venues.length !== 1 || venue.venue !== "jupiter" || doc.journals.length !== 1 ||
      journal.venue !== venue.venue || !Number.isSafeInteger(journal.runIndex) || journal.runIndex < 1) {
    throw new Error("Review the venue and run before publishing new receipts.");
  }
  const groups = [];
  for (const { record, phase } of listAllSignatureRecords(doc)) {
    if (phase !== "open" && phase !== "close") throw new Error("Review the new proposal type.");
    const proposal = phase === "open" ? venue : venue.close;
    let group = groups.at(-1);
    if (!group || group.id !== phase) {
      group = {
        id: phase,
        title: `${phase === "open" ? "Open" : "Close"} · Proposal #${record.proposalIndex}`,
        receipts: [],
      };
      groups.push(group);
    }
    let label;
    switch (record.role) {
      case `${phase}.create`:
        label = record.bundledApprove ? "Create and approve" : "Create proposal";
        break;
      case `${phase}.approve`:
        label = `Approval ${proposal.approvals.indexOf(record) + (proposal.create.bundledApprove ? 2 : 1)}`;
        break;
      case `${phase}.execute`:
        label = "Execute proposal";
        break;
      case `${phase}.keeperFill`:
        label = "Keeper fill";
        break;
      default:
        throw new Error("Review the new transaction role.");
    }
    const result = outcome(record.expectedError);
    if (result === null) throw new Error("A recorded result is required.");
    group.receipts.push({ label, signature: record.signature, slot: record.slot, succeeded: result });
  }
  return {
    rehearsal: {
      source: "proof/cut1/signatures.json",
      run: journal.runIndex,
      collectedAt: doc.collectedAt,
      venue: "Jupiter Perps",
    },
    groups,
  };
}

export async function buildIndex() {
  const files = readdirSync(dirname(DEFAULT_PROOF_PATH)).filter((name) => name.endsWith(".json"));
  if (files.length !== 1 || files[0] !== "signatures.json") {
    throw new Error("Review all published sources in proof/cut1 before updating the index.");
  }
  const expectedSha256 = parseRecordedHashFile(readFileSync(DEFAULT_HASH_PATH, "utf8"));
  const verified = await verifyCut1Proof(DEFAULT_PROOF_PATH, { offline: true, expectedSha256 });
  if (verified.status !== "PASS" || verified.mode !== "offline") throw new Error("Check the Cut 1 proof and its recorded hash.");
  const bytes = readFileSync(DEFAULT_PROOF_PATH);
  if (sha256Hex(bytes) !== expectedSha256) throw new Error("The verified proof changed.");
  const index = project(parseJsonStrict(bytes.toString("utf8")));
  if (index.groups.flatMap((group) => group.receipts).length !== verified.signatures) {
    throw new Error("The published signature count disagrees with the verifier.");
  }
  return JSON.stringify(index, null, 2) + "\n";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const content = await buildIndex();
  if (process.argv[2] === "--write") writeFileSync(output, content);
  else if (content !== readFileSync(output, "utf8")) throw new Error("Published proof is out of date.");
}
