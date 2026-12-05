/**
 * The venue-then-registry decode S10 and S11 share: an operation a venue leaves raw keeps the
 * UNKNOWN_PROGRAM warning (QA-03a fix review R2).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import type { Ix } from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import { decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import { decodeWithVenues } from "./venueDecode.ts";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "./tokens.ts";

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

test("rehearsal proposal #3 Jupiter v6 swap decodes with verified metadata and unverified routes stay unknown", () => {
  const receipt = JSON.parse(
    readFileSync(new URL("../../../../../packages/swap/live/receipts/swap-instructions.json", import.meta.url), "utf8"),
  ) as { swapInstruction: { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string } };
  const swapIx: Ix = {
    programId: receipt.swapInstruction.programId,
    keys: receipt.swapInstruction.accounts,
    dataB64: receipt.swapInstruction.data,
  };
  const usdc = { mint: VERIFIED_USDC_MINT, symbol: "USDC", decimals: 6 };
  const wsol = { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9 };
  const decoded = decodeWithVenues(swapIx, VENUES, {
    assets: new Map([[VERIFIED_USDC_MINT, usdc], [WRAPPED_SOL_MINT, wsol]]),
    tokenAccounts: new Map([["Dpe2QQEV44eQ8Z5j92Dxmz1Y4jR52Wsy6pi4uVo8HN3n", usdc]]),
  });
  assert.deepEqual(decoded.flags, []);
  assert.equal(decoded.actions.length, 1);
  assert.equal(decoded.actions[0]?.kind, "swap");
  assert.equal(describe(decoded.actions[0]!).title, "Swap 1 USDC for SOL");

  // Missing verified token metadata must fail closed to unknown + UNKNOWN_PROGRAM.
  const missingMeta = decodeWithVenues(swapIx, VENUES, {});
  assert.equal(missingMeta.actions[0]?.kind, "unknown");
  assert.deepEqual(missingMeta.flags.map(f => f.code), ["UNKNOWN_PROGRAM"]);

  // Redirected destination ATA must also fail closed to unknown + UNKNOWN_PROGRAM.
  const redirected: Ix = {
    ...swapIx,
    keys: swapIx.keys.map((k, i) => (i === 3 ? { ...k, pubkey: key() } : k)),
  };
  const badDest = decodeWithVenues(redirected, VENUES, {
    assets: new Map([[VERIFIED_USDC_MINT, usdc], [WRAPPED_SOL_MINT, wsol]]),
    tokenAccounts: new Map([["Dpe2QQEV44eQ8Z5j92Dxmz1Y4jR52Wsy6pi4uVo8HN3n", usdc]]),
  });
  assert.equal(badDest.actions[0]?.kind, "unknown");
  assert.deepEqual(badDest.flags.map(f => f.code), ["UNKNOWN_PROGRAM"]);
});
