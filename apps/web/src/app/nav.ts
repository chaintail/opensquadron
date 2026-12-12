/**
 * Where each screen sits in the frame (Onyx's NAVITEMS, extended to every screen that exists).
 * The sidebar groups: Treasury, Hedging, Squadron, then the app's own screens. The foot holds
 * Settings and Proof. The tab bar holds Overview, Assets, Proposals, Apps and More once a squadron
 * is open; before that, the first three app screens and More. More lists every other screen.
 * Pure: tested under `node --test`.
 */
import type { GlyphName } from "@opensquadron/ui-web";

export interface Placed {
  feature: string;
  href: string;
  label: string;
}

export interface NavGroup<T extends Placed = Placed> {
  title: string;
  items: T[];
}

/** Sidebar and More groups, by feature folder; a feature not listed falls into the last group. */
export const GROUPS: readonly { title: string; features: readonly string[] }[] = [
  { title: "Treasury", features: ["overview", "assets", "proposals", "apps", "activity"] },
  { title: "Hedging", features: ["positions", "hedge", "risk", "market"] },
  { title: "Squadron", features: ["members", "limits", "health", "policy", "agents", "import"] },
  { title: "App", features: ["squadrons", "addressbook", "notifications", "mcp", "connect"] },
];

/** In the sidebar's foot rather than a group. */
export const FOOT: readonly string[] = ["settings", "proof"];

/** The tab bar's squadron tabs, in order; More is always last. */
export const SQUADRON_TABS: readonly string[] = ["overview", "assets", "proposals", "apps"];

export const TAB_LIMIT = 5;

export const ICONS: Readonly<Record<string, GlyphName>> = {
  overview: "overview",
  assets: "assets",
  proposals: "proposals",
  apps: "apps",
  activity: "clock",
  positions: "positions",
  hedge: "hedge",
  risk: "risk",
  market: "share",
  members: "members",
  limits: "sliders",
  agents: "spark",
  health: "health",
  policy: "check",
  import: "paste",
  squadrons: "cube",
  addressbook: "copy",
  notifications: "bang",
  mcp: "flask",
  connect: "wallet",
  settings: "sliders",
  proof: "doc",
};

export function iconOf(feature: string): GlyphName {
  return ICONS[feature] ?? "doc";
}

/** The sidebar's groups and foot, from the items that exist now (in navigation order). */
export function sideGroups<T extends Placed>(items: readonly T[]): { groups: NavGroup<T>[]; foot: T[] } {
  const foot = items.filter((i) => FOOT.includes(i.feature));
  const rest = items.filter((i) => !FOOT.includes(i.feature));
  const last = GROUPS[GROUPS.length - 1]!.title;
  const rank = (f: string) => {
    const g = GROUPS.find((x) => x.features.includes(f));
    return g ? g.features.indexOf(f) : GROUPS.length * 100;
  };
  const groups = GROUPS.map((g) => ({
    title: g.title,
    // Within a group, Onyx's order; screens with no listed place keep navigation order at the end.
    items: rest.filter((i) => (GROUPS.find((x) => x.features.includes(i.feature))?.title ?? last) === g.title).sort((a, b) => rank(a.feature) - rank(b.feature)),
  })).filter((g) => g.items.length > 0);
  return { groups, foot };
}

/**
 * The tab bar: with a squadron open, its four tabs that exist; before that, the first three items.
 * More takes the last place whenever anything is left over.
 */
export function tabItems<T extends Placed>(items: readonly T[]): { tabs: T[]; rest: T[] } {
  const squadron = SQUADRON_TABS.map((feature) =>
    items.find((i) => i.feature === feature) ??
      (feature === "apps" ? items.find((i) => i.feature === "risk") : undefined),
  ).filter((item): item is T => item !== undefined);
  // Before a squadron is open the labels are long ("Notifications"): three tabs and More, so each
  // label keeps a quarter of a 390 px phone.
  const tabs = squadron.length > 0 ? squadron.slice(0, TAB_LIMIT - 1) : items.length <= TAB_LIMIT ? [...items] : items.slice(0, 3);
  return { tabs, rest: items.filter((i) => !tabs.includes(i)) };
}

/** More's groups: everything the tab bar does not show, grouped as the sidebar. */
export function moreGroups<T extends Placed>(items: readonly T[]): NavGroup<T>[] {
  const { rest } = tabItems(items);
  const { groups, foot } = sideGroups(rest);
  return foot.length > 0 ? [...groups, { title: "Settings", items: foot }] : groups;
}
