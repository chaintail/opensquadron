import type { GlyphName } from "@opensquadron/ui-web";
import { isAddress } from "./address.ts";
import { fillPath } from "./match.ts";
import { GROUPS, iconOf } from "./nav.ts";
import type { Route } from "./registry.ts";

/** Only public page destinations and permissions already known to the shell.
 * Query text, member keys, stored contacts and transaction data never enter links. */
export interface FindScope {
  multisig: string | null;
  canSign: boolean;
  pairReady: boolean;
  mayPropose: boolean;
  mayVote: boolean;
  mainnet: boolean;
  vaultIndexes: readonly number[];
}

export interface Destination {
  feature: string;
  title: string;
  hint: string;
  href: string;
  icon: GlyphName;
}

export interface FindGroup {
  label: string;
  options: Destination[];
}

// The first phrase is a short instruction for someone unfamiliar with the page.
// The remaining words match language people use outside OpenSquadron.
const terms: Record<string, [string, string]> = {
  assets: ["Choose Receive to find a vault address", "receive deposit funds qr code vault address tokens balances holdings"],
  proposals: ["Find a proposal by number, memo or amount", "inbox queue transactions approvals search"],
  members: ["Check permissions, threshold and time lock", "owners signers voters votes member permissions threshold time lock timelock delay approvals"],
  send: ["Prepare a transfer proposal", "transfer payment pay withdraw send funds tokens"],
  swap: ["Review a quote and prepare a proposal", "trade exchange convert swap Jupiter"],
  squadrons: ["Open a squadron or add one by address", "switch add watch multisig wallets"],
  create: ["Set up a new multisig", "start create new squadron"],
  connect: ["Choose a wallet or watch an address", "connect account wallet watch only"],
  settings: ["Check the network and your RPC connections", "preferences endpoints explorer mainnet devnet"],
  overview: ["See the treasury at a glance", "home dashboard summary balance nav"],
  activity: ["Review past events and export a CSV", "transactions reports history export download accounting"],
  apps: ["Browse sites for this squadron", "sites dapps protocols"],
  positions: ["Review open positions and margin", "perps perpetuals orders collateral pnl"],
  hedge: ["Preview a change to your exposure", "hedging shorts coverage planner"],
  market: ["Check prices and funding", "markets price chart oracle"],
  risk: ["Review exposure and concentration", "health allocation safety risks"],
  limits: ["Check spending limits", "allowances caps budgets"],
  health: ["Check the squadron’s configuration", "safety security checks warnings"],
  policy: ["Review treasury rules", "policies rules compliance"],
  agents: ["Review agent duties and runs", "agent automation bot ai"],
  import: ["Inspect a transaction before proposing it", "paste decode instruction"],
  addressbook: ["Find a saved address", "contacts recipients payees address book"],
  notifications: ["Manage proposal alerts", "alerts telegram push reminders"],
  mcp: ["Connect an assistant or review its access", "ai assistant mcp pairing remove access"],
  proof: ["Review recorded transactions", "proof verification signatures"],
};

const extras: Record<string, GlyphName> = { send: "dart", swap: "updown", create: "plus" };
const inbox = "/s/:multisig/proposals";
const proposal = inbox + "/:index";
const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function rank(item: Destination, aliases: string, search: string): number {
  const title = normalize(item.title);
  if (title === search) return 0;
  if (item.feature === "send" && search === "transfer") return 0;
  if (title.startsWith(search)) return 1;
  const words = normalize(title + " " + aliases).split(" ");
  const keys = search.split(" ");
  if (keys.every(key => words.includes(key))) return 2;
  if (keys.every(key => words.some(word => word.startsWith(key)))) return 3;
  return -1;
}

/** A route pattern from the folder registry is the only source of a path.
 * In particular, never reuse a remembered proposal index or signing verb. */
export function findDestinations(routes: readonly Route[], scope: FindScope, input: string): FindGroup[] {
  const multisig = scope.multisig && isAddress(scope.multisig) ? scope.multisig : null;
  const raw = input.trim();
  const index = /^(?:proposal\s+)?#?([1-9]\d{0,19})$/i.exec(raw)?.[1];
  if (index && multisig && BigInt(index) <= 18_446_744_073_709_551_615n) {
    const detail = routes.find(r => r.feature === "proposals" && r.path === proposal);
    const href = detail && fillPath(detail.segments, { multisig, index });
    if (href) {
      return [{ label: "In this squadron", options: [{
        feature: "proposals", icon: "proposals", href, title: "Proposal #" + index, hint: "Open the proposal to check its status",
      }] }];
    }
  }

  const search = normalize(raw).replace(/^(?:how (?:do|can) i|where (?:can i find|is)|help (?:with|me)) /, "");
  if (raw && (!search || raw.startsWith("#"))) return [];
  const help = /^(help|how to|guide|tips)$/.test(search);
  const groups = new Map<string, Destination[]>();
  const matches: { item: Destination; score: number }[] = [];
  const add = (group: string, item: Destination, aliases: string) => {
    if (search && !help) {
      const score = rank(item, aliases, search);
      if (score >= 0) matches.push({ item, score });
    } else {
      const bucket = groups.get(group) ?? [];
      bucket.push(item);
      groups.set(group, bucket);
    }
  };
  const propose = scope.canSign && scope.mayPropose;
  const vote = scope.canSign && scope.mayVote;
  const suggested = multisig
    ? ["proposals", "assets", "send", "swap", "members"]
    : ["squadrons", scope.canSign ? "create" : "connect", "settings"];
  for (const route of routes) {
    const feature = route.feature;
    const composer = propose && (
      (feature === "send" && route.path === "/s/:multisig/send") ||
      (feature === "swap" && scope.mainnet && route.path === "/s/:multisig/swap")
    );
    const create = scope.canSign && feature === "create" && route.path === "/create";
    if (!route.nav && !composer && !create) continue;
    if ((feature === "import" && !propose) || (feature === "agents" && !scope.mainnet)) continue;
    const href = fillPath(route.segments, multisig ? { multisig } : {});
    if (!href || href.startsWith("//")) continue;
    const group = GROUPS.find(g => g.features.includes(feature))?.title ?? "App";
    const [description, aliases] = terms[feature] ?? ["", ""];
    const hint = (composer || create) && !scope.pairReady ? "Set up two RPC endpoints before signing" : description;
    const item = { feature, title: route.title, hint, href, icon: extras[feature] ?? iconOf(feature) };
    add(suggested.includes(feature) ? "Common pages" : group, item, aliases);

    // The inbox only accepts public selectors. Free text remains on this device.
    if (feature !== "proposals" || route.path !== inbox || !search || help) continue;
    const filter = (params: string, title: string, words: string) =>
      add("Proposals", { ...item, title, hint: "Open the filtered inbox", href: href + "?" + params }, words);
    const vault = /^vault (0|[1-9]\d{0,2})$/i.exec(raw)?.[1];
    if (vault && Number(vault) <= 255 && scope.vaultIndexes.includes(Number(vault))) {
      filter("tab=active&vault=" + vault, "Vault " + vault + " proposals", "active proposals");
    }
    if (vote) filter("tab=active&stage=vote", "My pending votes", "my vote pending votes needs me approvals");
    filter("tab=active&stage=waiting", "Waiting proposals", "pending approvals time lock timelock" + (vote ? "" : " votes"));
    filter("tab=active&stage=ready", "Ready proposals", "unlocked ready to execute");
    filter("tab=active&stage=blocked", "Blocked proposals", "blocked stale");
    filter("tab=history", "Proposal history", "past archive completed");
    filter("tab=history&kind=Send", "Transfer history", "past payments sends transfer");
    filter("tab=history&kind=Swap", "Swap history", "past trades swaps");
  }
  if (search && !help) {
    const options = matches.sort((a, b) => a.score - b.score || a.item.title.localeCompare(b.item.title)).map(m => m.item);
    return options.length ? [{ label: "Results", options }] : [];
  }
  const common = groups.get("Common pages");
  common?.sort((a, b) => suggested.indexOf(a.feature) - suggested.indexOf(b.feature));
  return ["Common pages", ...GROUPS.map(g => g.title)].flatMap(label => {
    const options = groups.get(label);
    return options ? [{ label: help && label === "Common pages" ? "Getting started" : label, options }] : [];
  });
}
