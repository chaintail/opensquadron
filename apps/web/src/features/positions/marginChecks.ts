import type { Address, ProposalView } from "@opensquadron/contracts";
import { decompileStoredMessage } from "@opensquadron/decode";
import { compare, fromRaw } from "@opensquadron/risk";
import { associatedTokenAddress } from "@opensquadron/solana";
import {
  decodePhoenixInstructions, PHOENIX_CANONICAL_MINT, PHOENIX_EMBER_PROGRAM_ID, PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID, PHOENIX_USDC_MINT, phoenixTraderAddress, type PhoenixReturn,
} from "@opensquadron/venue-phoenix";
import { sha256Hex } from "@opensquadron/txcheck";
import { compileVaultMessage, decodeVaultMessage } from "../hedge/engine/build.ts";
import { ReturnBlocked } from "./marginStatus.ts";

/** An approved vault proposal can execute even if the squadron configuration
 * changed. Check the complete set of open decisions, independent of page size. */
export function priorPhoenixProposal(rows: ProposalView[], index: number, owner: Address) {
  const trader = phoenixTraderAddress(owner, 0, 0);
  const intermediate = associatedTokenAddress(owner, PHOENIX_CANONICAL_MINT);
  return rows.find(p => {
    if (p.kind === "config" || !["draft", "active", "approved"].includes(p.status)) return false;
    if (p.vaultIndex != null && p.vaultIndex !== index) return false;
    if (p.actions.length === 0) return true;
    return p.actions.some(a => {
      if ("venue" in a && a.venue === "phoenix") return true;
      if (a.kind === "token.authority") return a.account === intermediate;
      if (a.kind === "transfer") return a.from === intermediate || a.to === intermediate;
      if (a.kind !== "unknown") return false;
      return a.programId === PHOENIX_ETERNAL_PROGRAM_ID || a.programId === PHOENIX_EMBER_PROGRAM_ID ||
        a.accounts.some(k => k.pubkey === trader || k.pubkey === intermediate);
    });
  });
}

/** Verify the compact message carried by Squads. The SPL decoder sees a token
 * delegation because the vault signer is writable in a compiled message. Only
 * the full ordered sequence establishes the matching redemption. */
export function checkReturnMessage(message: Uint8Array, exit: PhoenixReturn, vaultIndex: number) {
  const { vault, usdcAta, phoenixAta, trader, amount, plan, createsPhoenixAta } = exit;
  const refuse = () => new ReturnBlocked("The reviewed amount, approval or destination changed. Refresh margin and check again.");
  if (trader !== phoenixTraderAddress(vault, 0, 0) || usdcAta !== associatedTokenAddress(vault, PHOENIX_USDC_MINT) ||
      phoenixAta !== associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT) || plan.vaultIndex !== vaultIndex ||
      plan.ephemeralSigners !== 0 || plan.lookupTables.length || !/^[1-9][0-9]*$/.test(amount) ||
      sha256Hex(compileVaultMessage(plan, vault)) !== sha256Hex(message)) throw refuse();
  const instructions = decompileStoredMessage(message, { encoding: "compact" });
  const steps = decodeVaultMessage(message);
  const batch = decodePhoenixInstructions(instructions);
  const offset = createsPhoenixAta ? 1 : 0;
  const approval = steps[offset];
  if (instructions.length !== offset + 3 || steps.length !== offset + 3 || batch.flags.length ||
      batch.actions.length !== offset + 1 || (offset && (steps[0]?.kind !== "token.account.create" ||
        instructions[0]?.keys[1]?.pubkey !== phoenixAta || instructions[0].keys[0]?.pubkey !== vault)) ||
      approval?.kind !== "token.authority" || approval.op !== "approve" || approval.account !== phoenixAta ||
      approval.to !== PHOENIX_EMBER_STATE) throw refuse();
  const exact = fromRaw(amount, 6);
  for (const a of [batch.actions[offset], ...steps.slice(offset + 1)]) {
    if (a?.kind !== "perp.collateral" || a.direction !== "withdraw" || a.venue !== "phoenix" ||
        a.account !== trader || a.asset.mint !== PHOENIX_USDC_MINT || a.asset.decimals !== 6 || compare(a.amount, exact)) {
      throw refuse();
    }
  }
}
