/**
 * The venue-then-registry decode S10 and S11 share: an operation a venue leaves raw keeps the
 * UNKNOWN_PROGRAM warning (QA-03a fix review R2).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import type { Ix } from "@opensquadron/contracts";
import { decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import { decodeWithVenues } from "./venueDecode.ts";

/** The pinned Percolator core program. */
const PERCOLATOR = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB";
const VENUES = [decodeJupiter, decodePercolator];
const key = () => Keypair.generate().publicKey.toBase58();

test("a venue instruction the venue leaves raw carries UNKNOWN_PROGRAM, as the general registry would", () => {
  // A matcher trade: the venue claims the program but has no wording for the operation.
  const data = Buffer.alloc(20);
  data.set([23, 1, 4, 0]);
  const ix: Ix = { programId: PERCOLATOR, keys: [key(), key(), key()].map((pubkey, i) => ({ pubkey, isSigner: i === 2, isWritable: i < 2 })), dataB64: data.toString("base64") };
  assert.equal(decodePercolator(ix)?.kind, "unknown");
  const r = decodeWithVenues(ix, VENUES, {});
  assert.equal(r.actions.length, 1);
  const a = r.actions[0]!;
  assert.equal(a.kind, "unknown");
  assert.deepEqual(a.kind === "unknown" ? [a.programId, a.accounts, a.dataHex] : [], [PERCOLATOR, ix.keys, data.toString("hex")]);
  assert.deepEqual(r.flags.map((f) => [f.code, f.severity, f.evidence.programId]), [["UNKNOWN_PROGRAM", "danger", PERCOLATOR]]);
});

test("a worded venue action has no warning, and a program no venue claims goes to the general registry", () => {
  const portfolio = key(), owner = key();
  const close: Ix = {
    programId: PERCOLATOR, dataB64: Buffer.from([19]).toString("base64"),
    keys: [{ pubkey: portfolio, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }, { pubkey: owner, isSigner: false, isWritable: true }],
  };
  const worded = decodeWithVenues(close, VENUES, {});
  assert.deepEqual(worded.actions, [{ kind: "perp.account", venue: "percolator", op: "close", account: portfolio }]);
  assert.deepEqual(worded.flags, []);

  const foreign: Ix = { programId: key(), keys: [], dataB64: Buffer.from([1, 2, 3]).toString("base64") };
  const general = decodeWithVenues(foreign, VENUES, {});
  assert.equal(general.actions[0]?.kind, "unknown");
  assert.deepEqual(general.flags.map((f) => [f.code, f.evidence.reason]), [["UNKNOWN_PROGRAM", "unregisteredProgram"]]);
});
