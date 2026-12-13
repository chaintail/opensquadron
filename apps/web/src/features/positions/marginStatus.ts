import type { ValuedBalance } from "@opensquadron/contracts";
import { compare, fromRaw } from "@opensquadron/risk";
import { PHOENIX_USDC_MINT } from "@opensquadron/venue-phoenix";
import { freshReading } from "./model.ts";

export class ReturnBlocked extends Error {
  readonly proposal?: string | undefined;
  constructor(message: string, proposal?: string) {
    super(message);
    this.proposal = proposal;
  }
}

export function positiveMargin(row: ValuedBalance, now: number): boolean {
  return row.holder === "phoenix" && row.asset.mint === PHOENIX_USDC_MINT && row.asset.decimals === 6 &&
    row.price?.source === "phoenix" && row.price.observedAt <= now && freshReading(row.price, now) &&
    Number.isSafeInteger(row.price.slot) && row.price.slot! >= 0 &&
    row.valueUsd != null && compare(row.valueUsd, "0") > 0 && compare(row.valueUsd, fromRaw(row.amount, 6)) === 0;
}

/** RPC and wallet errors can contain full endpoints or arbitrary external text. */
export function returnProblem(error: unknown): ReturnBlocked {
  if (error instanceof ReturnBlocked) return error;
  const text = error instanceof Error ? error.message : "";
  if (/queue|immediate.*settlement/i.test(text)) {
    return new ReturnBlocked("An immediate return couldn’t be verified. Phoenix may queue withdrawals. Check pending activity before trying again.");
  }
  if (/cooldown|margin is locked/i.test(text)) return new ReturnBlocked("Margin is locked. Refresh after the Phoenix lock or deposit cooldown ends.");
  if (/order|close all positions|unsupported trader/i.test(text)) {
    return new ReturnBlocked("Check positions, pending orders and collateral on Phoenix. Only a fully idle trader can use this return.");
  }
  if (/already holds Phoenix|account delegate|token approval/i.test(text)) {
    return new ReturnBlocked("Check earlier withdrawals, Phoenix token balances and token approvals in the vault before continuing.");
  }
  if (/capabilit|propose for this|wallet, vault or proposal changed/i.test(text)) {
    return new ReturnBlocked("Check the wallet’s proposal permission and the vault’s Phoenix access. Refresh to read them again.");
  }
  if (/token account|vault USDC account/i.test(text)) return new ReturnBlocked("Check the vault’s USDC and Phoenix token accounts, then refresh.");
  if (/simulat|changed balance|insufficient/i.test(text)) {
    return new ReturnBlocked("The simulation didn’t verify the full USDC return. Check margin and the proposer’s SOL balance.");
  }
  if (/cancel|rejected|declin/i.test(text)) return new ReturnBlocked("Wallet request cancelled. Review a fresh proposal to try again.");
  return new ReturnBlocked("Couldn’t verify this return. Refresh positions and check both RPC connections before trying again.");
}
