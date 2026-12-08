/**
 * The venue panel on S10 (`DetailPanelInput`, panel id `venue`): for a perp action, the market,
 * side, size, collateral, limit price, the expected fill with its source, the liquidation price of
 * the position the action changes, and net exposure of the base asset now and after.
 *
 * A proposal with no perp action shows nothing: the panel is absent, never an empty card.
 */
import { createElement as h } from "react";
import type { ReactElement } from "react";
import type { DecodedAction, DetailPanelInput, Exact } from "@opensquadron/contracts";
import { add, compare, divide, multiply, negate } from "@opensquadron/risk";
import { MeterRows, SectionHead, SourceChip, Tag, tokenAmount, usd } from "@opensquadron/ui-web";
import type { MeterRow } from "@opensquadron/ui-web";
import { usePositions, useRisk, useVenueMarkets } from "../../data/api/index.ts";

type Perp = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;

const VENUE = { jupiter: "Jupiter Perps", percolator: "Percolator", phoenix: "Phoenix" } as const;
const WORDS = {
  venue: "Venue",
  market: "Market",
  side: "Side",
  short: "Short",
  long: "Long",
  size: "Size",
  collateral: "Collateral",
  limitPrice: "Limit price",
  expectedFill: "Expected fill",
  liquidationPrice: "Liquidation price",
  netExposure: (asset: string) => `Net ${asset} exposure`,
  now: "Now",
  after: "After",
} as const;

/** A reading older than this reads as old on its source chip. */
const FRESH_MS = 60_000;
const BASE_DECIMALS = 9;

const css = String.raw`
.vp{margin-top:var(--spacing-5)}
.vp-card{padding:var(--spacing-4)}
.vp-kv{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--spacing-2) var(--spacing-4);margin:0}
.vp-kv dt{color:var(--color-text-secondary)}
.vp-kv dd{margin:0;display:flex;align-items:center;justify-content:flex-end;gap:var(--spacing-2);text-align:right;white-space:nowrap;color:var(--color-text-primary)}
.vp-x{margin-top:var(--spacing-4)}
.vp-x>.os-t-placard{display:block;margin-bottom:var(--spacing-3);color:var(--color-text-secondary)}
`;

function VenueStyles(): ReactElement {
  return h("style", { href: "opensquadron-panel-venue", precedence: "default" }, css);
}

function baseOf(market: string): string {
  return market.split("-")[0] ?? market;
}

/** Base size from the action, or its USD size at the mark, four places toward zero. */
function sizeBase(a: Perp, mark: Exact | undefined): Exact | undefined {
  if (a.sizeBase !== undefined) return a.sizeBase;
  if (a.sizeUsd !== undefined && mark !== undefined && compare(mark, "0") > 0) return divide(a.sizeUsd, mark, { places: 4, rounding: "towardZero" });
  return undefined;
}

/** Signed change in base exposure: opening a short or closing a long lowers it. */
function exposureDelta(a: Perp, base: Exact): Exact {
  const lowers = (a.kind === "perp.open") === (a.side === "short");
  return lowers ? negate(base) : base;
}

function absExact(x: Exact): Exact {
  return compare(x, "0") < 0 ? negate(x) : x;
}

function widthOf(x: Exact, max: Exact): Exact {
  if (compare(max, "0") <= 0) return "0";
  return divide(multiply(absExact(x), "100"), max, { places: 2, rounding: "towardZero" });
}

export default function VenuePanel({ proposal }: DetailPanelInput): ReactElement | null {
  const a = proposal.actions.find((x): x is Perp => x.kind === "perp.open" || x.kind === "perp.close");
  const open = proposal.status === "active" || proposal.status === "approved" || proposal.status === "draft";
  const markets = useVenueMarkets({ venue: a?.venue ?? "jupiter" }, { enabled: a !== undefined && open });
  const positions = usePositions({ multisig: proposal.multisig }, { enabled: a !== undefined });
  const risk = useRisk({ multisig: proposal.multisig }, { enabled: a !== undefined && open });
  if (!a) return null;

  const asset = baseOf(a.market);
  const market = markets.data?.find((m) => m.symbol === asset);
  const mark = market?.mark.value;
  const base = sizeBase(a, mark);
  const position = positions.data?.find((p) => p.account === a.account && p.venue === a.venue);
  const now = Date.now();

  const rows: [string, ReactElement | string][] = [
    [WORDS.market, a.market],
    [WORDS.side, a.side === "short" ? WORDS.short : WORDS.long],
  ];
  // The size in the action's own unit, so it reads the same on every load and every width.
  if (a.sizeBase !== undefined) rows.push([WORDS.size, tokenAmount(a.sizeBase, asset, BASE_DECIMALS, "halfEven")]);
  else if (a.sizeUsd !== undefined) rows.push([WORDS.size, usd(a.sizeUsd, "halfEven")]);
  if (a.kind === "perp.open" && a.collateral) rows.push([WORDS.collateral, tokenAmount(a.collateral.amount, a.collateral.asset.symbol ?? "", a.collateral.asset.decimals, "halfEven")]);
  rows.push([WORDS.limitPrice, usd(a.limitPrice, "halfEven")]);
  if (market && open) {
    rows.push([
      WORDS.expectedFill,
      h("span", { style: { display: "contents" } }, h(SourceChip, { reading: market.mark, now, freshMs: FRESH_MS, testId: "s10-fill-source" }), usd(market.mark.value, "halfEven")),
    ]);
  }
  if (position && !(a.kind === "perp.close" && proposal.status === "executed")) rows.push([WORDS.liquidationPrice, usd(position.liquidationPrice, "halfEven")]);

  let exposure: ReactElement | null = null;
  const line = risk.data?.exposure.find((x) => x.asset === asset);
  if (open && line && mark !== undefined && compare(mark, "0") > 0 && base !== undefined) {
    const before = divide(line.netUsd, mark, { places: 4, rounding: "halfEven" });
    const after = add(before, exposureDelta(a, base));
    const max = compare(absExact(before), absExact(after)) >= 0 ? absExact(before) : absExact(after);
    const meter: MeterRow[] = [
      { key: "now", label: WORDS.now, fill: widthOf(before, max), value: tokenAmount(before, asset, BASE_DECIMALS, "halfEven"), pattern: "solid" },
      { key: "after", label: WORDS.after, fill: widthOf(after, max), value: tokenAmount(after, asset, BASE_DECIMALS, "halfEven"), pattern: "hatch" },
    ];
    exposure = h(
      "div",
      { className: "vp-x" },
      h("span", { className: "os-t-placard" }, WORDS.netExposure(asset)),
      h("div", { "data-testid": "s10-exposure-before", "data-value": before }, h(MeterRows, { rows: meter.slice(0, 1) })),
      h("div", { "data-testid": "s10-exposure-after", "data-value": after, style: { marginTop: "var(--spacing-2)" } }, h(MeterRows, { rows: meter.slice(1) })),
    );
  }

  return h(
    "section",
    { className: "vp", "aria-labelledby": "vp-head" },
    h(VenueStyles),
    h(SectionHead, {
      title: WORDS.venue,
      id: "vp-head",
      action: h("span", { className: "os-tags" }, a.venue === "percolator" ? h(Tag, { id: "experimental" }) : null, h("span", { className: "os-t-placard os-faint" }, VENUE[a.venue])),
    }),
    h(
      "div",
      { className: "os-card vp-card", "data-testid": "s10-panel-venue" },
      h("dl", { className: "vp-kv os-t-body" }, ...rows.flatMap(([k, v]) => [h("dt", { key: `${k}-t` }, k), h("dd", { key: `${k}-d` }, v)])),
      exposure,
    ),
  );
}
