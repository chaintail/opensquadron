import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import type { AccountInfo, Address, HealthResponse, MemberPermissions, ProviderStatus } from "@opensquadron/contracts";
import { HttpError } from "./errors.ts";
import type { ServerConfig } from "./config.ts";

export const SQUADS_PROGRAM_ID = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const program = new PublicKey(SQUADS_PROGRAM_ID);
const discriminator = createHash("sha256").update("account:Multisig").digest().subarray(0, 8);
type MembershipAccount = Pick<AccountInfo, "owner" | "dataB64" | "executable">;
export type MemberReader = (multisig: Address, address: Address) => Promise<MemberPermissions | null>;

/** Read-path authorization only. This decoder never supplies accounts to a human signing flow. */
export function memberFromAccount(multisig: Address, address: Address, account: MembershipAccount): MemberPermissions | null {
  if (account.owner !== SQUADS_PROGRAM_ID || account.executable) throw new Error("Not a Squads account");
  const data = Buffer.from(account.dataB64, "base64");
  // Borsh: discriminator, create key, authority, u16 threshold, u32 time lock, two u64 indexes,
  // Option<Pubkey> rent collector, u8 bump, Vec<{Pubkey, u8 permissions}>.
  const optionOffset = 8 + 32 + 32 + 2 + 4 + 8 + 8;
  if (data.length < optionOffset + 6 || !data.subarray(0, 8).equals(discriminator)) throw new Error("Invalid Multisig account");
  const option = data[optionOffset];
  if (option !== 0 && option !== 1) throw new Error("Invalid rent collector option");
  const bumpOffset = optionOffset + 1 + (option === 1 ? 32 : 0);
  if (data.length < bumpOffset + 5) throw new Error("Truncated Multisig account");
  const [pda, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("multisig"), Buffer.from("multisig"), data.subarray(8, 40),
  ], program);
  if (pda.toBase58() !== multisig || data[bumpOffset] !== bump) throw new Error("Multisig PDA mismatch");
  const count = data.readUInt32LE(bumpOffset + 1);
  const start = bumpOffset + 5;
  // Accounts may retain allocation padding after a member is removed.
  if (count === 0 || count > Math.floor((data.length - start) / 33)) throw new Error("Invalid member count");
  let previous: Buffer | undefined;
  let found: MemberPermissions | null = null;
  for (let i = 0; i < count; i++) {
    const offset = start + i * 33;
    const bytes = data.subarray(offset, offset + 32);
    const mask = data[offset + 32]!;
    if (mask > 7 || (previous && Buffer.compare(previous, bytes) >= 0)) throw new Error("Invalid member list");
    previous = bytes;
    const key = new PublicKey(bytes).toBase58();
    if (key === address) found = { key, initiate: (mask & 1) !== 0, vote: (mask & 2) !== 0, execute: (mask & 4) !== 0 };
  }
  return found;
}

const responseSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.literal(1),
  result: z.object({
    context: z.object({ slot: z.int().nonnegative() }),
    value: z.object({ owner: z.string(), executable: z.boolean(), data: z.tuple([z.base64(), z.literal("base64")]) }).nullable(),
  }),
});

export class MembershipReader {
  private config: ServerConfig;
  private fetcher: typeof fetch;
  private now: () => number;
  private slot: number | null = null;
  private status: ProviderStatus = { id: "primary", kind: "rpc", ok: false, reason: "not_checked" };

  constructor(config: ServerConfig, fetcher: typeof fetch = fetch, now: () => number = Date.now) {
    this.config = config; this.fetcher = fetcher; this.now = now;
  }

  readMember: MemberReader = async (multisig, address) => {
    const startedAt = this.now();
    try {
      const response = await this.fetcher(this.config.rpcUrl, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [multisig, { encoding: "base64", commitment: "confirmed" }] }),
        signal: AbortSignal.timeout(this.config.rpcTimeoutMs), redirect: "error",
      });
      if (!response.ok) throw new Error("RPC unavailable");
      const { result } = responseSchema.parse(await response.json());
      const member = result.value ? memberFromAccount(multisig, address, {
        owner: result.value.owner, executable: result.value.executable, dataB64: result.value.data[0],
      }) : null;
      const now = this.now();
      this.slot = result.context.slot;
      this.status = { id: "primary", kind: "rpc", ok: true, latencyMs: Math.max(0, now - startedAt), lastLiveAt: now };
      return member;
    } catch {
      this.status = { id: "primary", kind: "rpc", ok: false, reason: "read_failed", lastLiveAt: this.status.lastLiveAt };
      throw new HttpError(503, "MEMBERSHIP_UNAVAILABLE", "Squadron membership could not be checked.");
    }
  };

  health(): HealthResponse {
    return { version: "0.1.0", slot: this.slot, providers: [{ ...this.status }] };
  }
}
