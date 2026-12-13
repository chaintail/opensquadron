import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Address, AssetRef, Ix } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import {
  decodeSwap,
  decodeSwapDetails,
  decodeSwapInstruction,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  JUPITER_EVENT_AUTHORITY,
  jupiterProgramAuthority,
  minimumOutRaw,
  USDC_MINT,
  WSOL_MINT,
} from "../src/index.ts";
import type { JupiterSwapInstructionsResponse, SwapDecodeContext } from "../src/index.ts";

function readRepoJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8")) as T;
}

interface AndroidFixtureFile {
  exactInCases: Array<{
    name: string;
    instruction: Ix;
    context: {
      assets: Record<Address, AssetRef>;
      tokenAccounts: Record<Address, AssetRef>;
    };
    expected: {
      kind: "swap";
      sell: AssetRef;
      buy: AssetRef;
      sellAmount: string;
      minBuyAmount: string;
      route: string;
    };
  }>;
  unsupportedCases: Array<{
    name: string;
    instruction: Ix;
    context: {
      assets: Record<Address, AssetRef>;
      tokenAccounts: Record<Address, AssetRef>;
    };
  }>;
}

const androidFixtures = readRepoJson<AndroidFixtureFile>(
  "apps/android/chaincore/decode/extra/src/test/resources/opensquadron/chaincore/decode/extra/swap-fixtures.json",
);
const directSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-direct.json");
const routedSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-routed.json");

function toContext(raw: { assets: Record<Address, AssetRef>; tokenAccounts: Record<Address, AssetRef> }): SwapDecodeContext {
  return {
    assets: new Map(Object.entries(raw.assets)),
    tokenAccounts: new Map(Object.entries(raw.tokenAccounts)),
  };
}

function u64Le(n: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, n, true);
  return out;
}

function u16Le(n: number): Uint8Array {
  return Uint8Array.of(n & 0xff, (n >>> 8) & 0xff);
}

function u32Le(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, true);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

test("decodeSwap matches every Android chaincore swap-fixtures.json exact-in case identically", () => {
  assert.equal(androidFixtures.exactInCases.length, 5);
  for (const c of androidFixtures.exactInCases) {
    const decoded = decodeSwap(c.instruction, toContext(c.context));
    assert.deepEqual(decoded, c.expected, `mismatch on ${c.name}`);
    const adapter = decodeSwapInstruction(c.instruction, toContext(c.context));
    assert.deepEqual(adapter, { actions: [c.expected], flags: [] }, `adapter mismatch on ${c.name}`);
  }
  for (const c of androidFixtures.unsupportedCases) {
    assert.equal(decodeSwap(c.instruction, toContext(c.context)), null, `should reject ${c.name}`);
    assert.equal(decodeSwapInstruction(c.instruction, toContext(c.context)), null);
  }
});

test("decodeSwapDetails decodes route_v2 and shared_accounts_route_v2 with exact bps shares", () => {
  const user = Keypair.generate().publicKey.toBase58();
  const srcAta = associatedTokenAddress(user, USDC_MINT, TOKEN_PROGRAM);
  const dstAta = associatedTokenAddress(user, WSOL_MINT, TOKEN_PROGRAM);
  const usdc: AssetRef = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };
  const wsol: AssetRef = { mint: WSOL_MINT, symbol: "SOL", decimals: 9 };
  const ctx: SwapDecodeContext = {
    assets: new Map([
      [USDC_MINT, usdc],
      [WSOL_MINT, wsol],
    ]),
  };

  // route_v2: 5000 bps Byreal (156) + 5000 bps Raydium CLMM (26)
  const routeV2Data = concatBytes(
    Uint8Array.of(0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14),
    u64Le(1_000_000n),
    u64Le(16_000_000n),
    u16Le(50),
    u16Le(0),
    u16Le(0),
    u32Le(2),
    Uint8Array.of(156), u16Le(5000), Uint8Array.of(0, 1),
    Uint8Array.of(26), u16Le(5000), Uint8Array.of(0, 1),
  );
  const routeV2Ix: Ix = {
    programId: JUPITER_AGGREGATOR_PROGRAM_ID,
    keys: [
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: srcAta, isSigner: false, isWritable: true },
      { pubkey: dstAta, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: WSOL_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2", isSigner: false, isWritable: false },
    ],
    dataB64: Buffer.from(routeV2Data).toString("base64"),
  };
  const decodedV2 = decodeSwapDetails(routeV2Ix, ctx);
  assert.ok(decodedV2);
  assert.equal(decodedV2.variant, "route_v2");
  assert.equal(decodedV2.minBuyAmountRaw, "15920000");
  assert.equal(decodedV2.action.route, "Jupiter: USDC > SOL via Byreal, Raydium CLMM");

  // shared_accounts_route_v2 with authorityId = 3
  const authId = 3;
  const progAuth = jupiterProgramAuthority(authId);
  const progSrc = associatedTokenAddress(progAuth, USDC_MINT, TOKEN_PROGRAM);
  const progDst = associatedTokenAddress(progAuth, WSOL_MINT, TOKEN_PROGRAM);
  const sharedV2Data = concatBytes(
    Uint8Array.of(0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9),
    Uint8Array.of(authId),
    u64Le(1_000_000n),
    u64Le(16_000_000n),
    u16Le(50),
    u16Le(0),
    u16Le(0),
    u32Le(1),
    Uint8Array.of(156), u16Le(10_000), Uint8Array.of(0, 1),
  );
  const sharedV2Ix: Ix = {
    programId: JUPITER_AGGREGATOR_PROGRAM_ID,
    keys: [
      { pubkey: progAuth, isSigner: false, isWritable: false },
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: srcAta, isSigner: false, isWritable: true },
      { pubkey: progSrc, isSigner: false, isWritable: true },
      { pubkey: progDst, isSigner: false, isWritable: true },
      { pubkey: dstAta, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: WSOL_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2", isSigner: false, isWritable: false },
    ],
    dataB64: Buffer.from(sharedV2Data).toString("base64"),
  };
  const decodedSharedV2 = decodeSwapDetails(sharedV2Ix, ctx);
  assert.ok(decodedSharedV2);
  assert.equal(decodedSharedV2.variant, "shared_accounts_route_v2");
  assert.equal(decodedSharedV2.action.sellAmount, "1");
  assert.equal(decodedSharedV2.action.minBuyAmount, "0.01592");
});

test("decodeSwap fails closed (returns null) on redirected output, fees, extra signers, or tampered bytes", () => {
  const baseCase = androidFixtures.exactInCases[3]!;
  const ctx = toContext(baseCase.context);
  const baseIx = baseCase.instruction;
  assert.ok(decodeSwap(baseIx, ctx));

  // 1. Redirected destination ATA to attacker account
  const attacker = Keypair.generate().publicKey.toBase58();
  const redirectedDest: Ix = {
    ...baseIx,
    keys: baseIx.keys.map((k, i) => (i === 6 ? { ...k, pubkey: attacker } : k)),
  };
  assert.equal(decodeSwap(redirectedDest, ctx), null);

  // 2. Non-zero platformFeeBps (last byte of shared_accounts_route)
  const rawBytes = Uint8Array.from(Buffer.from(baseIx.dataB64, "base64"));
  const feeBytes = Uint8Array.from(rawBytes);
  feeBytes[feeBytes.length - 1] = 10;
  assert.equal(decodeSwap({ ...baseIx, dataB64: Buffer.from(feeBytes).toString("base64") }, ctx), null);

  // 3. Extra signer in remaining accounts
  const extraSigner: Ix = {
    ...baseIx,
    keys: baseIx.keys.map((k, i) => (i === 13 ? { ...k, isSigner: true } : k)),
  };
  assert.equal(decodeSwap(extraSigner, ctx), null);

  // 4. Trailing byte appended
  const trailing = concatBytes(rawBytes, Uint8Array.of(0));
  assert.equal(decodeSwap({ ...baseIx, dataB64: Buffer.from(trailing).toString("base64") }, ctx), null);

  // 5. Missing metadata context
  assert.equal(decodeSwap(baseIx, {}), null);

  // 6. Wrong event authority
  const badEventAuth: Ix = {
    ...baseIx,
    keys: baseIx.keys.map((k, i) => (i === 11 ? { ...k, pubkey: attacker } : k)),
  };
  assert.equal(decodeSwap(badEventAuth, ctx), null);
});
