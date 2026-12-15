import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { decode } from "./decode.ts";
import { CUSTODIES, DECREASE, USDT, USDT_CUSTODY, positionAddress, requestIx, u64 } from "./wire.ts";
import { Buffer } from "./bytes.ts";

test("Jupiter decoder accepts USDT-collateralized short closes and writable-promoted vault owner", () => {
  const owner = Keypair.generate().publicKey.toBase58();
  const custody = CUSTODIES.SOL;
  const position = positionAddress(owner, custody, USDT_CUSTODY, "short");
  const data = Buffer.concat([DECREASE, u64(0n), u64(0n), u64(150_000_000n), Buffer.from([0, 1, 1]), u64(1n)]);
  const ix = requestIx(owner, position, custody, USDT_CUSTODY, USDT, 1n, false, data);

  const decoded = decode(ix);
  assert.ok(decoded);
  assert.equal(decoded.kind, "perp.close");
  assert.equal(decoded.side, "short");
  assert.equal(decoded.market, "SOL");

  // Squads message compilation promotes owner (index 0) to writable.
  const promoted = { ...ix, keys: ix.keys.map((k, i) => (i === 0 ? { ...k, isWritable: true } : k)) };
  const decodedPromoted = decode(promoted);
  assert.deepEqual(decodedPromoted, decoded);
});
