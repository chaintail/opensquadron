/**
 * Complete inventory of merged web feature routes covered by the QA-01 fixture browser suite.
 * Checked offline against `apps/web/src/features/<name>/route.tsx` so new merged screens cannot
 * silently miss fixture coverage.
 */
import { multisigPda } from "@opensquadron/txcheck";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { FIXTURE_MULTISIG } from "./page.ts";

export interface FixtureRouteCase {
  /** Folder name under `apps/web/src/features/`. */
  readonly feature: string;
  /** Screen code or route title from the build plan. */
  readonly screen: string;
  /** URL opened on the Vite development server. */
  readonly path: string;
  /** Primary `data-testid` expected to become visible once fixture data loads. */
  readonly rootTestId: string;
  /** Whether the screen requires a connected wallet identity (vs watch-only/unauthenticated). */
  readonly identity?: "wallet" | "watch" | "none";
}

export const FIXTURE_ROUTES: readonly FixtureRouteCase[] = [
  { feature: "landing", screen: "Landing", path: "/", rootTestId: "landing-hero", identity: "none" },
  { feature: "proof", screen: "Proof", path: "/proof", rootTestId: "proof", identity: "none" },
  { feature: "connect", screen: "S01 Connect", path: "/connect", rootTestId: "s01", identity: "wallet" },
  { feature: "settings", screen: "S02 Settings", path: "/settings", rootTestId: "s02-network", identity: "wallet" },
  { feature: "squadrons", screen: "S03 Squadrons", path: "/squadrons", rootTestId: "s03-list", identity: "wallet" },
  { feature: "notifications", screen: "S26 Notifications", path: "/notifications", rootTestId: "s26", identity: "wallet" },
  { feature: "overview", screen: "S05 Overview", path: `/s/${FIXTURE_MULTISIG}`, rootTestId: "s05", identity: "wallet" },
  { feature: "assets", screen: "S06 Assets", path: `/s/${FIXTURE_MULTISIG}/assets`, rootTestId: "s06", identity: "wallet" },
  { feature: "send", screen: "S07 Send", path: `/s/${FIXTURE_MULTISIG}/send`, rootTestId: "s07", identity: "wallet" },
  { feature: "swap", screen: "Swap", path: `/s/${FIXTURE_MULTISIG}/swap`, rootTestId: "swap", identity: "wallet" },
  { feature: "proposals", screen: "S09 Proposals", path: `/s/${FIXTURE_MULTISIG}/proposals`, rootTestId: "s09-row-6", identity: "wallet" },
  { feature: "intel", screen: "S18 Checks", path: `/s/${FIXTURE_MULTISIG}/proposals/5/checks`, rootTestId: "s18", identity: "wallet" },
  { feature: "sign", screen: "S11 Sign", path: `/s/${FIXTURE_MULTISIG}/proposals/6/sign`, rootTestId: "sign-strip", identity: "wallet" },
  { feature: "members", screen: "S12 Members", path: `/s/${FIXTURE_MULTISIG}/members`, rootTestId: "s12", identity: "wallet" },
  { feature: "limits", screen: "S31 Spending limits", path: `/s/${FIXTURE_MULTISIG}/limits`, rootTestId: "s31", identity: "wallet" },
  { feature: "health", screen: "S13 Health", path: `/s/${FIXTURE_MULTISIG}/health`, rootTestId: "s13", identity: "wallet" },
  { feature: "positions", screen: "S19 Positions", path: `/s/${FIXTURE_MULTISIG}/positions`, rootTestId: "s19", identity: "wallet" },
  { feature: "hedge", screen: "S20 Hedge", path: `/s/${FIXTURE_MULTISIG}/hedge`, rootTestId: "s20", identity: "wallet" },
  { feature: "risk", screen: "S21 Risk", path: `/s/${FIXTURE_MULTISIG}/risk`, rootTestId: "s21", identity: "wallet" },
  { feature: "agents", screen: "S22 Agents", path: `/s/${FIXTURE_MULTISIG}/agents`, rootTestId: "s22", identity: "wallet" },
  { feature: "policy", screen: "S23 Policy", path: `/s/${FIXTURE_MULTISIG}/policy`, rootTestId: "s23", identity: "wallet" },
  { feature: "create", screen: "S04 Create squadron", path: "/create", rootTestId: "s04", identity: "wallet" },
  { feature: "addressbook", screen: "Address book", path: "/addressbook", rootTestId: "ab", identity: "wallet" },
  { feature: "members-change", screen: "Member changes", path: `/s/${FIXTURE_MULTISIG}/members/change`, rootTestId: "wc", identity: "wallet" },
  { feature: "import", screen: "S14 Import", path: `/s/${FIXTURE_MULTISIG}/import`, rootTestId: "s14", identity: "wallet" },
  // Apps validates vault derivation even for a visit. Use the local wallet bank's real PDAs.
  { feature: "apps", screen: "Apps", path: `/s/${multisigPda(snapshot.createKey)}/apps`, rootTestId: "apps-vault", identity: "wallet" },
  { feature: "activity", screen: "S15 Activity", path: `/s/${FIXTURE_MULTISIG}/activity`, rootTestId: "s15-count", identity: "wallet" },
  { feature: "market", screen: "S16 Market", path: `/s/${FIXTURE_MULTISIG}/market`, rootTestId: "s16-page", identity: "wallet" },
  { feature: "mcp", screen: "S27 AI apps", path: "/ai-apps", rootTestId: "s27", identity: "wallet" },
];
