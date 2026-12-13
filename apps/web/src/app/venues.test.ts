import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Ix } from "@opensquadron/contracts";
import { createVenueRegistry } from "@opensquadron/venues";
import {
  PHOENIX_CANONICAL_MINT, buildSplTokenApproveKitIx, kitToIx,
} from "@opensquadron/venue-phoenix";
import { VAULT } from "@opensquadron/venue-phoenix/testing";
import { associatedTokenAddress } from "@opensquadron/solana";
import { decodeWithVenues } from "../data/live/venueDecode.ts";
import { venueAdapters } from "./venueAdapters.ts";

const ROOT = new URL("../../../../", import.meta.url);

/** The registry the app builds at startup, reading source gate documents for comparison. */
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

test("an SPL approve keeps TOKEN_DELEGATE_OR_CLOSE with Phoenix registered", () => {
  const decoders = registry().list().map((v) => (ix: Ix) => v.decode(ix));
  const result = decodeWithVenues(approve, decoders, {});
  assert.ok(result.flags.some((f) => f.code === "TOKEN_DELEGATE_OR_CLOSE"), JSON.stringify(result.flags));
});
