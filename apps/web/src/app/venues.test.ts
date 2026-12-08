import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Ix } from "@opensquadron/contracts";
import { TOKEN_PROGRAM_ID } from "@opensquadron/contracts";
import { createVenueRegistry } from "@opensquadron/venues";
import {
  PHOENIX_CANONICAL_MINT, buildCreateAssociatedTokenAccountKitIx, buildMarketOrder, buildSplTokenApproveKitIx, kitToIx,
} from "@opensquadron/venue-phoenix";
import { VAULT, env, makeChainCtx } from "@opensquadron/venue-phoenix/testing";
import { associatedTokenAddress } from "@opensquadron/solana";
import { decodeWithVenues } from "../data/live/venueDecode.ts";
import { phoenixWebDecode, venueAdapters } from "./venueAdapters.ts";

const ROOT = new URL("../../../../", import.meta.url);

/** The registry the app builds at startup, with the gate files read from disk instead of the Vite glob. */
function registry() {
  return createVenueRegistry({
    venues: venueAdapters(),
    readGateFile: async (path) => readFile(new URL(path, ROOT), "utf8").catch(() => null),
  });
}

const OTHER_DELEGATE = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const approve: Ix = kitToIx(buildSplTokenApproveKitIx({
  owner: VAULT, tokenAccount: associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT), delegate: OTHER_DELEGATE, amount: 1_000_000n,
}));
const createAta: Ix = kitToIx(buildCreateAssociatedTokenAccountKitIx({
  payer: VAULT, owner: VAULT, mint: PHOENIX_CANONICAL_MINT, ata: associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT),
}));

test("the app registers Phoenix next to Jupiter and Percolator", async () => {
  const r = registry();
  assert.deepEqual(r.list().map((v) => v.id).sort(), ["jupiter", "percolator", "phoenix"]);
  const phoenix = r.get("phoenix")!;
  assert.equal(phoenix.capabilities.needsOnboarding, true);
  assert.ok(phoenix.onboarding, "Phoenix keeps its onboarding flow");
  // With the chain unread, the answer is about Phoenix, never "not registered".
  const ctx = makeChainCtx();
  const status = await r.status(ctx, "phoenix", VAULT);
  assert.ok(!status.reasons.some((x) => /not registered/.test(x)), status.reasons.join("; "));
  assert.equal(status.closePath, true);
  assert.equal(status.onboarded, true);
  assert.equal(status.tradable, true, status.reasons.join("; "));
});

test("the web Phoenix decoder claims only Phoenix programs", async () => {
  assert.equal(approve.programId, TOKEN_PROGRAM_ID);
  assert.equal(phoenixWebDecode(approve), null);
  assert.equal(phoenixWebDecode(createAta), null);
  const plan = await buildMarketOrder(makeChainCtx(), {
    symbol: "SOL", side: "short", reduceOnly: false, sizeBase: "0.1", limitPrice: "59.04", referencePrice: "59.33", bandBps: 50,
  }, env);
  const action = phoenixWebDecode(plan.instructions[0]!);
  assert.equal(action?.kind, "perp.open");
  if (action?.kind !== "perp.open") return;
  assert.equal(action.venue, "phoenix");
  assert.equal(action.side, "short");
  assert.equal(action.sizeBase, "0.1");
});

test("an SPL approve keeps TOKEN_DELEGATE_OR_CLOSE with Phoenix registered", () => {
  const decoders = registry().list().map((v) => (ix: Ix) => v.decode(ix));
  const result = decodeWithVenues(approve, decoders, {});
  assert.ok(result.flags.some((f) => f.code === "TOKEN_DELEGATE_OR_CLOSE"), JSON.stringify(result.flags));
});
