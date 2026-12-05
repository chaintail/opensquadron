import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type { Address, AssetRef, Ix, Rpc } from "@opensquadron/contracts";
import type { DecodeContext } from "@opensquadron/decode";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@opensquadron/swap";
import { bytes } from "./verified.ts";
import { LiveDataError } from "./errors.ts";
import { verifiedSymbol } from "./tokens.ts";

/** Discriminators and fixed token-account/mint key indexes of the 4 verified Jupiter v6 exact-in swap variants. */
const JUPITER_SWAP_KEY_INDEXES: readonly { disc: readonly number[]; minKeys: number; indexes: readonly number[] }[] = [
  { disc: [0xe5, 0x17, 0xcb, 0x97, 0x7a, 0xe3, 0xad, 0x2a], minKeys: 10, indexes: [2, 3, 5] }, // route
  { disc: [0xc1, 0x20, 0x9b, 0x33, 0x41, 0xd6, 0x9c, 0x81], minKeys: 14, indexes: [3, 6, 7, 8] }, // shared_accounts_route
  { disc: [0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14], minKeys: 11, indexes: [1, 2, 3, 4] }, // route_v2
  { disc: [0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9], minKeys: 13, indexes: [2, 5, 6, 7] }, // shared_accounts_route_v2
];

function swapMetadataKeys(ix: Ix): Address[] {
  if (ix.programId !== JUPITER_AGGREGATOR_PROGRAM_ID) return [];
  let raw: Uint8Array;
  try {
    raw = bytes(ix.dataB64);
  } catch {
    return [];
  }
  if (raw.length < 8) return [];
  for (const variant of JUPITER_SWAP_KEY_INDEXES) {
    if (ix.keys.length >= variant.minKeys && variant.disc.every((b, i) => raw[i] === b)) {
      return variant.indexes.flatMap(idx => (ix.keys[idx] ? [ix.keys[idx]!.pubkey] : []));
    }
  }
  return [];
}

/** Token amounts are described only with mint decimals and token owners read from both endpoints. */
export async function tokenMetadata(rpc: Rpc, instructions: Ix[], minContextSlot: number): Promise<DecodeContext> {
  const addresses = [
    ...new Set(instructions.flatMap(ix =>
      TOKEN_PROGRAM_IDS.includes(ix.programId)
        ? ix.keys.map(k => k.pubkey)
        : swapMetadataKeys(ix))),
  ];
  if (!addresses.length) return {};
  const infos = await rpc.getAccounts(addresses, { minContextSlot });
  const tokens = new Map<string, { mint: string; program: string }>();
  const assets = new Map<string, AssetRef>();
  function mint(address: string, data: Uint8Array) {
    if (data.length < 82 || data[45] !== 1) throw new LiveDataError("INVALID_DATA", "Invalid token mint metadata");
    const decimals = data[44]!;
    const symbol = verifiedSymbol(address, decimals);
    assets.set(address, symbol === undefined ? { mint: address, decimals } : { mint: address, symbol, decimals });
  }
  for (const info of infos) {
    if (!info || !TOKEN_PROGRAM_IDS.includes(info.owner)) continue;
    const data = bytes(info.dataB64);
    if (data.length === 82 || (data.length > 165 && data[165] === 1)) mint(info.address, data);
    else if (data.length >= 165 && [1, 2].includes(data[108]!)) {
      tokens.set(info.address, { mint: new PublicKey(data.slice(0, 32)).toBase58(), program: info.owner });
    }
  }
  const missing = [...new Set([...tokens.values()].map(t => t.mint))].filter(m => !assets.has(m));
  const mints = await rpc.getAccounts(missing, { minContextSlot });
  mints.forEach((info, i) => {
    if (!info || [...tokens.values()].some(t => t.mint === missing[i] && t.program !== info.owner)) throw new LiveDataError("INVALID_DATA", "Missing or unrelated token mint metadata");
    mint(info.address, bytes(info.dataB64));
  });
  return { assets, tokenAccounts: new Map([...tokens].map(([address, t]) => [address, assets.get(t.mint)!])) };
}
