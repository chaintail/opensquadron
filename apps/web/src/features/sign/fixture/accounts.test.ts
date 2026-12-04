import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { writeMultisig, writeProposal, writeVaultTransaction } from "./accounts.ts";

const vectors = JSON.parse(readFileSync(new URL("../../../../../../packages/vectors/out/squads/accounts.json", import.meta.url), "utf8")) as {
  cases: { name: string; input: { dataHex: string }; expected: Record<string, unknown> }[];
};
const at = (name: string) => {
  const c = vectors.cases.find((x) => x.name === name);
  assert.ok(c, name);
  return c;
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("the Multisig writer matches the committed vectors", () => {
  for (const name of ["multisig_rent_none", "multisig_rent_some"]) {
    const c = at(name);
    const e = c.expected as { createKey: string; configAuthority: string | null; threshold: number; timeLock: number; transactionIndex: string; staleTransactionIndex: string; rentCollector: string | null; bump: number; members: { key: string; permissions: { mask: number } }[] };
    const bytes = writeMultisig({
      createKey: e.createKey,
      configAuthority: e.configAuthority,
      threshold: e.threshold,
      timeLockSec: e.timeLock,
      transactionIndex: BigInt(e.transactionIndex),
      staleTransactionIndex: BigInt(e.staleTransactionIndex),
      rentCollector: e.rentCollector,
      bump: e.bump,
      members: e.members.map((m) => ({ key: m.key, mask: m.permissions.mask })),
    });
    assert.equal(hex(bytes), c.input.dataHex, name);
  }
});

test("the Proposal writer matches the committed vectors", () => {
  for (const name of ["proposal_active", "proposal_approved", "proposal_rejected", "proposal_executed", "proposal_cancelled"]) {
    const c = at(name);
    const e = c.expected as { multisig: string; transactionIndex: string; status: { __kind: string; timestamp: string }; bump: number; approved: string[]; rejected: string[]; cancelled: string[] };
    const bytes = writeProposal({
      multisig: e.multisig,
      transactionIndex: BigInt(e.transactionIndex),
      status: e.status.__kind.toLowerCase() as "active",
      timestamp: BigInt(e.status.timestamp),
      bump: e.bump,
      approved: e.approved,
      rejected: e.rejected,
      cancelled: e.cancelled,
    });
    assert.equal(hex(bytes), c.input.dataHex, name);
  }
});

test("the VaultTransaction writer matches the committed vectors", () => {
  for (const name of ["vault_transaction_transfer_no_lookup", "vault_transaction_ephemeral_signer", "vault_transaction_two_lookups_mixed"]) {
    const c = at(name);
    const e = c.expected as {
      multisig: string; creator: string; index: string; bump: number; vaultIndex: number; vaultBump: number; ephemeralSignerBumps: number[];
      message: { numSigners: number; numWritableSigners: number; numWritableNonSigners: number; accountKeys: string[]; instructions: { programIdIndex: number; accountIndexes: number[]; data: number[] }[]; addressTableLookups: { accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }[] };
    };
    const bytes = writeVaultTransaction({
      multisig: e.multisig,
      creator: e.creator,
      index: BigInt(e.index),
      bump: e.bump,
      vaultIndex: e.vaultIndex,
      vaultBump: e.vaultBump,
      ephemeralSignerBumps: e.ephemeralSignerBumps,
      message: { ...e.message, instructions: e.message.instructions.map((ix) => ({ ...ix, data: Uint8Array.from(ix.data) })) },
    });
    assert.equal(hex(bytes), c.input.dataHex, name);
  }
});
