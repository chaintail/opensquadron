import type { Address, SquadronListItem, SquadronOverview } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { comparePriceExpiry } from "../../data/market/prices.ts";
import { roster } from "../squadrons/book.ts";
import type { Book } from "../squadrons/book.ts";

/** The public Mainnet preview must never follow the viewer into Devnet. */
export function featuredAddress(address: string | undefined, network: Network) {
  return network === "mainnet-beta" && address && isAddress(address) ? address : undefined;
}

export interface HomeTarget {
  multisig: Address;
  name: string | undefined;
  kind: "recent" | "saved" | "found" | "featured";
}

/** Use the switcher's roster. A public preview never changes the device's selection. */
export function homeTarget(
  book: Book,
  listed: readonly SquadronListItem[],
  lastVisited: string | undefined,
  configured: string | undefined,
  hasIdentity: boolean,
): HomeTarget | undefined {
  const { active } = roster(book, listed.map((item) => item.multisig).filter(isAddress));
  const recent = [lastVisited, book.current].find((key) => key && active.includes(key));
  const saved = recent ?? active.find((key) => book.added.includes(key));
  const found = hasIdentity ? active[0] : undefined;
  const featured = configured && isAddress(configured) && !book.archived.includes(configured) ? configured : undefined;
  const multisig = saved ?? found ?? featured ?? active[0];
  if (!multisig) return undefined;
  return {
    multisig,
    name: book.names[multisig] ?? listed.find((item) => item.multisig === multisig)?.name,
    kind: recent ? "recent" : saved ? "saved" : found ? "found" : "featured",
  };
}

/** The single source chip must flag a problem on any contributing feed. */
export function treasuryFacts({ snapshot, balances }: SquadronOverview, now?: number) {
  const held = balances.filter((balance) => balance.amount !== "0");
  const prices = held.flatMap((balance) => balance.price ? [balance.price] : []);
  prices.sort((a, b) => comparePriceExpiry(a, b, now));
  const missing = held.filter((balance) => balance.valueUsd === undefined).length;
  return {
    price: prices[0],
    valuation: missing === 0 ? "complete" : missing === held.length ? "unavailable" : "partial",
    voters: snapshot.members.filter((member) => member.vote).length,
  };
}
