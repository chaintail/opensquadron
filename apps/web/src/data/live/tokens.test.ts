import { test } from "node:test";
import assert from "node:assert/strict";
import { LIQUID_STABLE_MINTS, verifiedSymbol, verifiedToken } from "./tokens.ts";

test("Octokn identification requires its full mainnet mint and correct on-chain decimals", () => {
  const mint = "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ";
  assert.equal(verifiedToken(mint)?.name, "Octokn");
  assert.equal(verifiedSymbol(mint, 9), "OTK");
  assert.equal(verifiedSymbol(mint, 6), undefined);
  assert.equal(verifiedSymbol(mint.slice(0, -1) + "K", 9), undefined);
  assert.equal(LIQUID_STABLE_MINTS.includes(mint), false);
});
