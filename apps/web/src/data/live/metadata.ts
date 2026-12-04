import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type { AssetRef, Ix, Rpc } from "@opensquadron/contracts";
import type { DecodeContext } from "@opensquadron/decode";
import { bytes } from "./verified.ts";
import { LiveDataError } from "./errors.ts";

/** Token amounts are described only with mint decimals and token owners read from both endpoints. */
export async function tokenMetadata(rpc: Rpc, instructions: Ix[], minContextSlot: number): Promise<DecodeContext> {
  const addresses = [...new Set(instructions.filter(ix => TOKEN_PROGRAM_IDS.includes(ix.programId)).flatMap(ix => ix.keys.map(k => k.pubkey)))];
  if (!addresses.length) return {};
  const infos = await rpc.getAccounts(addresses, { minContextSlot });
  const tokens = new Map<string, { mint: string; program: string }>();
  const assets = new Map<string, AssetRef>();
  function mint(address: string, data: Uint8Array) {
    if (data.length < 82 || data[45] !== 1) throw new LiveDataError("INVALID_DATA", "Invalid token mint metadata");
    assets.set(address, { mint: address, decimals: data[44]! });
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
