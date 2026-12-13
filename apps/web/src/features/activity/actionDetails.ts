/** Public instruction terms for a composite execution. Never serialize the
 * underlying DecodedAction. It can carry a memo, arbitrary bytes or a
 * self-reported token symbol. The proposal status is not a venue receipt. */
import type { Address, AssetRef, DecodedAction, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { decompileStoredMessage } from "@opensquadron/decode";
import { compare, fromRaw, toRaw } from "@opensquadron/risk";
import { decodePhoenixInstructions, phoenixTraderAddress, PHOENIX_USDC_ASSET } from "@opensquadron/venue-phoenix";
import { isAddress } from "../../app/address.ts";
import { verifiedToken } from "../../data/live/tokens.ts";
import { assetName } from "../../data/market/prices.ts";
import { VENUE_WORDS } from "./words.ts";
import type { Kind } from "./model.ts";

type Trade = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;
type Funding = Extract<DecodedAction, { kind: "perp.collateral" }>;
const trade = (a: DecodedAction): a is Trade => a.kind === "perp.open" || a.kind === "perp.close";
const setup = (a: DecodedAction) => a.kind === "compute.budget" || a.kind === "memo"
  || a.kind === "token.account.create" || a.kind === "account.create";

export function actionKind(a: DecodedAction): Kind {
  switch (a.kind) {
    case "transfer": return "send";
    case "swap": return "swap";
    case "perp.open":
    case "perp.close":
    case "perp.collateral":
    case "perp.account": return "hedge";
    case "config": return "settings";
    default: return "other";
  }
}

export function mainActions(p: ProposalView) {
  return p.actions.filter(a => !setup(a));
}

export function composite(p: ProposalView) {
  const relevant = mainActions(p);
  return relevant.length > 1 && !relevant.every(a => a.kind === "transfer");
}

const key = (value?: Address) => value && isAddress(value) ? value : null;
const name = (text: string) => /^[a-zA-Z0-9][a-zA-Z0-9_./ +()-]{0,79}$/.test(text) ? text : null;
const positive = (value?: string) => value && compare(value, "0") > 0 ? value : null;

export function rawAmount(asset: AssetRef, amount: string) {
  const known = verifiedToken(asset.mint);
  if (known && asset.decimals !== known.decimals) return null;
  try {
    const raw = toRaw(amount, asset.decimals, "towardZero");
    return compare(fromRaw(raw, asset.decimals), amount) === 0 ? raw : null;
  } catch {
    return null;
  }
}

function quantity(a: AssetRef, amount: string) {
  const mint = a.mint === "SOL" ? "SOL" : key(a.mint);
  return {
    mint, decimals: String(a.decimals), asset: mint ? assetName(a) : null, amount,
    raw_amount: mint ? rawAmount(a, amount) : null,
  };
}
export type Quantity = ReturnType<typeof quantity>;

/** Equal decoded figures by themselves do not identify a conversion and
 * deposit. Check the compact message with Phoenix's sequence decoder. */
export function linkedDeposit(p: ProposalView, snapshot: SquadronSnapshot): Funding | null {
  const [setupIx, first, second, order] = p.actions;
  if (!p.innerMessageB64 || p.kind !== "vault" || p.multisig !== snapshot.multisig || !p.read.match ||
      setupIx?.kind !== "token.account.create" || first?.kind !== "perp.collateral" ||
      second?.kind !== "perp.collateral" || first.venue !== "phoenix" || p.actions.length > 4) return null;
  const vault = snapshot.vaults.find(v => v.index === p.vaultIndex)?.address;
  if (!vault) return null;
  try {
    const trader = phoenixTraderAddress(vault, 0, 0);
    const matches = (a: DecodedAction | undefined) => a?.kind === "perp.collateral" && a.direction === "deposit"
      && a.venue === "phoenix" && a.account === trader && a.asset.mint === PHOENIX_USDC_ASSET.mint
      && a.asset.decimals === PHOENIX_USDC_ASSET.decimals && a.amount === first.amount;
    if (!matches(first) || !matches(second) || !positive(first.amount)) return null;
    if (order && (order.kind !== "perp.open" || order.account !== trader || order.venue !== "phoenix" || order.collateral)) return null;
    const bytes = Uint8Array.from(atob(p.innerMessageB64), c => c.charCodeAt(0));
    const ixs = decompileStoredMessage(bytes, { encoding: "compact" });
    if (ixs.length !== p.actions.length || ixs[0]?.keys[0]?.pubkey !== vault || ixs[0]?.keys[2]?.pubkey !== vault ||
        ixs[1]?.keys[0]?.pubkey !== vault || ixs[2]?.keys[3]?.pubkey !== vault) return null;
    const { actions, flags } = decodePhoenixInstructions(ixs);
    if (flags.length || actions.length !== ixs.length - 1 || actions[0]?.kind !== "token.account.create" || !matches(actions[1])) return null;
    if (order) {
      const decoded = actions[2];
      if (decoded?.kind !== "perp.open" || decoded.account !== trader || decoded.market !== order.market ||
          decoded.side !== order.side || decoded.sizeBase !== order.sizeBase || decoded.sizeUsd !== order.sizeUsd ||
          decoded.limitPrice !== order.limitPrice || decoded.settle !== order.settle || order.counterparty) return null;
    }
    return first;
  } catch {
    return null;
  }
}

function record(action: DecodedAction, index: number, linked: boolean) {
  const position = String(index + 1);
  const { kind } = action;
  switch (kind) {
    case "perp.open":
    case "perp.close":
      return { position, kind, venue: action.venue, account: key(action.account), market: name(action.market),
        side: action.side, notional_usd: positive(action.sizeUsd), size_base: positive(action.sizeBase),
        limit_price: positive(action.limitPrice), settle: action.settle,
        collateral: action.collateral && positive(action.collateral.amount)
          ? quantity(action.collateral.asset, action.collateral.amount) : null,
        counterparty: action.counterparty ? { account: key(action.counterparty.account), side: action.counterparty.side } : null } as const;
    case "perp.collateral":
      return { position, kind, venue: action.venue, account: key(action.account), direction: action.direction,
        quantity: quantity(action.asset, action.amount), stage: !linked ? null : index === 1 ? "conversion" : "deposit" } as const;
    case "perp.account":
      return { position, kind, venue: action.venue, account: key(action.account), operation: action.op, rent_recipient: key(action.rentRecipient) } as const;
    case "transfer":
      return { position, kind, from: key(action.from), to: key(action.to), quantity: quantity(action.asset, action.amount) } as const;
    case "swap":
      return { position, kind, route: name(action.route), input: quantity(action.sell, action.sellAmount),
        minimum_output: quantity(action.buy, action.minBuyAmount) } as const;
    case "token.authority":
    case "system.takeover":
      return { position, kind, operation: action.op, account: key(action.account), to: key(action.to) } as const;
    case "config":
      return { position, kind, operation: action.op } as const;
    case "unknown":
      return { position, kind, program: key(action.programId) } as const;
    default:
      return { position, kind } as const;
  }
}
export type ActionDetail = ReturnType<typeof record>;

export function compositeTitle(p: ProposalView) {
  const actions = mainActions(p);
  if (actions.every(trade)) return actions.length + " position orders";
  if (actions.every(a => a.kind === "config")) return actions.length + " settings changes";
  const unknown = actions.filter(a => a.kind === "unknown").length;
  return actions.length + " actions" + (unknown ? " · " + unknown + " unrecognized" : "");
}

export function breakdown(p: ProposalView, snapshot: SquadronSnapshot) {
  const deposit = linkedDeposit(p, snapshot);
  const entries = p.actions.map((a, index) => record(a, index, !!deposit));
  const kinds = [...new Set(mainActions(p).map(actionKind))];
  const venues = new Set(entries.flatMap(a => "venue" in a ? [a.venue] : []));
  const venue = [...venues][0];
  const who = (kinds.length === 1 && kinds[0] === "hedge" && venues.size === 1 && venue)
    ? VENUE_WORDS[venue] : null;
  return { entries, kinds, deposit, who };
}

/** Keep amounts and identifiers exact, with names matched case-insensitively. */
export function matchesDetail(entries: readonly ActionDetail[], text: string) {
  const lower = text.toLowerCase();
  const numeric = /^\d+(\.\d+)?$/.test(text);
  const match = (field: string, value: unknown): boolean => {
    if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => match(k, v));
    if (typeof value !== "string" || field === "position" || field === "decimals") return false;
    if (["from", "to", "account", "program", "mint", "rent_recipient"].includes(field)) return !numeric && value.includes(text);
    if (["notional_usd", "size_base", "limit_price", "amount", "raw_amount"].includes(field)) return value === text;
    return !numeric && value.toLowerCase().includes(lower);
  };
  return entries.some(entry => match("", entry));
}
