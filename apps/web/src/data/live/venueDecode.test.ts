import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createApproveInstruction } from "@solana/spl-token";
import { decode as decodePhoenix } from "@opensquadron/venue-phoenix";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import { decodeWithVenues } from "./venueDecode.ts";
import type { Ix } from "@opensquadron/contracts";

function toIx(ix: { programId: PublicKey; keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[]; data: Buffer }): Ix {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: ix.data.toString("base64"),
  };
}

test("decodeWithVenues preserves TOKEN_DELEGATE_OR_CLOSE when Phoenix venue decoder is registered", () => {
  const tokenAccount = Keypair.generate().publicKey;
  const attacker = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const approveIx = toIx(createApproveInstruction(tokenAccount, attacker, owner, 5_000_000n, [], TOKEN_PROGRAM_ID));

  const res = decodeWithVenues(approveIx, [decodePhoenix, decodePercolator], { vault: owner.toBase58() });
  assert.equal(res.actions[0]?.kind, "token.authority");
  assert.ok(res.flags.some(f => f.code === "TOKEN_DELEGATE_OR_CLOSE"));
});

test("decodeWithVenues enforces vault context on Percolator ClosePortfolio instead of calling context-free adapter", () => {
  const portfolio = Keypair.generate().publicKey.toBase58();
  const ephemeralSigner = Keypair.generate().publicKey.toBase58();
  const realVault = Keypair.generate().publicKey.toBase58();
  const closeIx: Ix = {
    programId: "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB",
    keys: [
      { pubkey: portfolio, isSigner: false, isWritable: true },
      { pubkey: ephemeralSigner, isSigner: true, isWritable: false },
      { pubkey: ephemeralSigner, isSigner: false, isWritable: true },
    ],
    dataB64: Buffer.from([19]).toString("base64"),
  };

  const res = decodeWithVenues(closeIx, [decodePercolator], {
    vault: realVault,
    requireVerifiedPortfolioOwners: true,
    percolatorPortfolioOwners: new Map([[portfolio, realVault]]),
  });
  assert.equal(res.actions[0]?.kind, "unknown");
  assert.ok(res.flags.some(f => f.code === "UNKNOWN_PROGRAM" && f.evidence.reason === "closeRentRecipientNotVault"));
});
