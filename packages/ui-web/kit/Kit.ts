/**
 * The /kit page: every part of the kit at the width it is viewed at. Rendered at 1280 and 390 px
 * by kit/shot.ts and compared to kit/baseline.
 */
import { createElement as h, Fragment, useState, type ReactElement, type ReactNode } from "react";
import {
  AckGate,
  AllocationBar,
  Arrows,
  Banner,
  Button,
  Change,
  Checks,
  Chevrons,
  EmptyState,
  Loader,
  Mark as KitMark,
  MemberVic,
  Quorum,
  Seal,
  Segmented,
  SetRow,
  Step,
  Steps,
  Tabs,
  WordMark,
  TABLET,
  CheckChip,
  Chip,
  CountdownChip,
  Explain,
  ExplainCard,
  FlightStrip,
  Formation,
  Gauge,
  HoldFace,
  HoldToConfirm,
  IconButton,
  KeeperTags,
  KeyText,
  KitStyles,
  LiveValue,
  MeterRows,
  Money,
  MoneyDisplay,
  NothingToSign,
  SectionHead,
  SettlementChip,
  Sheet,
  SheetSurface,
  SourceChip,
  Sparkline,
  Table,
  Tag,
  TAGS,
  age,
  clock,
  countdown,
  leverage,
  percent,
  roleVar as v,
  tokenAmount,
  tokenFromRaw,
  usd,
  type TableProps,
  type TagId,
} from "../src/index.ts";
import { typeCss } from "../src/roles.ts";

/** A fixed moment, so every render of the page reads the same: 4 Dec 2026 14:02 UTC. */
export const NOW = Date.UTC(2026, 11, 4, 14, 2, 0);

export const KEY = "5Fq2tHnXkJ8wQyZr3vB7mLp4sD9cE6aN1uGhWd8K";
export const SIG = "3vRk8qZt7LmNw2XpYc5HdJ9sBfE4aGu6TzQo1KrVnMxW8yPeCbL2sDhF7jA3gUiN5tR9wXqZm4kE6vBy";

export const kitPageCss = String.raw`
html{background:${v("color.surface.base")};color:${v("color.text.primary")};color-scheme:dark light}
body{margin:0;font-family:${v("font.family.sans")};font-size:16px;line-height:1.5;font-weight:${v("font.weight.regular")};font-variant-numeric:${v("font.numeric")};-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
*,*::before,*::after{box-sizing:border-box}
.k-bar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:10px;min-height:60px;padding:0 ${v("layout.gutter")};background:${v("color.surface.base")};box-shadow:0 1px 0 ${v("color.line.subtle")}}
.k-bar .os-mark{width:28px;height:28px}
.k-bar .os-t-placard{margin-left:auto;color:${v("color.text.secondary")}}
.k-main{padding:${v("space.4")} ${v("layout.gutter")} ${v("space.7")};max-width:1240px;margin:0 auto}
.k-head h1{margin:0}
.k-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:28px;margin-top:20px}
.k-sec{min-width:0}
.k-card{padding:16px}
.k-stack{display:flex;flex-direction:column;gap:12px}
.k-stack-lg{display:flex;flex-direction:column;gap:20px}
.k-label{display:block;margin-bottom:8px;${typeCss("placard")};color:${v("color.text.secondary")}}
.k-row{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.k-kv{display:grid;grid-template-columns:auto 1fr;gap:10px 16px;margin:0;font-size:14px}
.k-kv dt{color:${v("color.text.secondary")};white-space:nowrap}
.k-kv dd{margin:0;text-align:right;font-weight:${v("font.weight.semibold")};font-variant-numeric:${v("font.numeric")};min-width:0}
.k-p{margin:0;max-width:60ch}
.k-multi{display:inline-flex;flex-wrap:wrap;justify-content:flex-end;gap:4px 20px}
.k-dock{padding:12px;border-radius:${v("radius.md")};background:${v("color.surface.base")};box-shadow:${v("elevation.card")}}
.k-list{padding:0;overflow:hidden}
.k-list>*+*{box-shadow:inset 0 1px 0 ${v("color.line.subtle")}}
.k-ld{color:${v("color.you.base")}}
.k-ld .os-loader{width:24px;height:24px}
@media ${TABLET}{
  .k-bar{padding:0 ${v("layout.gutterWide")}}
  .k-main{padding:24px ${v("layout.gutterWide")} ${v("space.7")}}
  .k-grid{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px 20px;align-items:start}
  .k-wide{grid-column:1/-1}
}
`;

export function Sec({ no, title, wide, children }: { no: string; title: string; wide?: boolean; children?: ReactNode }): ReactElement {
  return h("section", { className: wide ? "k-sec k-wide" : "k-sec", "data-testid": `kit-${no}` }, h(SectionHead, { no, title }), children);
}

export function Card({ children }: { children?: ReactNode }): ReactElement {
  return h("div", { className: "os-card k-card" }, children);
}

function Multi({ children }: { children?: ReactNode }): ReactElement {
  const items = Array.isArray(children) ? children : [children];
  return h("span", { className: "k-multi" }, ...items.map((c, i) => h("span", { key: i }, c)));
}

export function Label({ children }: { children?: string }): ReactElement {
  return h("span", { className: "k-label" }, children);
}

/** Topaz's mark from the token file. */
export function Mark(): ReactElement {
  return h(KitMark);
}

const SERIES = ["1201450.12", "1198320.4", "1210004.9", "1206770", "1219880.55", "1224310.2", "1216002.75", "1230118", "1241990.3", "1236502.1", "1248870", "1252433.6", "1246109.9", "1259002.45", "1263880", "1271204.3", "1266990.15", "1275311.8", "1281002", "1278340.5", "1284319.53"];
const SMALL = ["189.4", "191.2", "188.7", "192.9", "195.1", "193.4", "196.8", "198.2", "197.1", "199.6"];

interface VenueRow {
  venue: string;
  fee: string;
  min: string;
  fill: string;
  best?: boolean;
}

const VenueTable = Table as (p: TableProps<VenueRow>) => ReactElement;

const VENUES: VenueRow[] = [
  { venue: "Jupiter", fee: "0.06%", min: "$10.00", fill: "Keeper", best: true },
  { venue: "Phoenix", fee: "0.05%", min: "$1.00", fill: "Direct" },
  { venue: "Percolator", fee: "0.10%", min: "$5.00", fill: "Direct" },
];

export function Kit({ live = true }: { live?: boolean }): ReactElement {
  const [sheet, setSheet] = useState(false);
  const [filter, setFilter] = useState("all");
  const [nav, setNav] = useState("1284319.53");
  const tagIds = Object.keys(TAGS) as TagId[];

  return h(
    Fragment,
    null,
    h(KitStyles),
    h("header", { className: "k-bar" }, h(KitMark), h(WordMark, { label: "OpenSquadron" }), h("span", { className: "os-t-placard" }, "Kit")),
    h(
      "main",
      { className: "k-main", "data-testid": "kit" },
      h("div", { className: "k-head" }, h("h1", { className: "os-t-title" }, "Kit")),
      h(
        "div",
        { className: "k-grid" },

        // 01 Buttons
        h(
          Sec,
          { no: "01", title: "Buttons" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack" },
              h("div", { className: "k-row" }, h(Button, { tone: "primary" }, "Approve 12,500 USDC"), h(Button, null, "Reject")),
              h("div", { className: "k-row" }, h(Button, { tone: "pass", glyph: "play" }, "Execute now"), h(Button, { tone: "danger" }, "Close position")),
              h("div", { className: "k-row" }, h(Button, { tone: "line" }, "Review"), h(Button, { tone: "quiet" }, "Explorer"), h(Button, { tone: "primary", loading: true }, "Sending")),
              h("div", { className: "k-row" }, h(Button, { small: true, glyph: "copy" }, "Copy key"), h(Button, { small: true }, "Try again"), h(Button, { tone: "primary", disabled: true }, "Send 0 SOL")),
              h("div", { className: "k-row" }, h(IconButton, { glyph: "back", label: "Back" }), h(IconButton, { glyph: "close", label: "Close" }), h(IconButton, { glyph: "copy", label: "Copy" }), h(IconButton, { glyph: "moon", label: "Theme" }), h(IconButton, { glyph: "more", label: "More", disabled: true })),
            ),
          ),
        ),

        // 02 Hold to confirm
        h(
          Sec,
          { no: "02", title: "Hold to confirm" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack" },
              h("div", null, h(Label, null, "Ready"), live ? h(HoldToConfirm, { verb: "approve", object: "proposal 3", onConfirm: () => undefined, testId: "kit-hold" }) : h(HoldFace, { verb: "approve", object: "proposal 3" })),
              h("div", null, h(Label, null, "Holding"), h(HoldFace, { verb: "approve", object: "proposal 3", phase: "holding", progress: 0.55 })),
              h("div", null, h(Label, null, "Done"), h(HoldFace, { verb: "approve", object: "proposal 3", phase: "done", progress: 1 })),
              h("div", null, h(Label, null, "Reject"), h("div", { className: "k-dock" }, h("div", { className: "os-row" }, h(Button, null, "Back"), h(HoldToConfirm, { verb: "reject", object: "proposal 3", danger: true, onConfirm: () => undefined })))),
            ),
          ),
        ),

        // 03 Acknowledgement gate
        h(
          Sec,
          { no: "03", title: "Acknowledgement gate" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", null, h(Label, null, "Not read"), h(AckGate, { verb: "approve", object: "proposal 4", onConfirm: () => undefined, testId: "kit-gate" })),
              h("div", null, h(Label, null, "Read"), h(AckGate, { verb: "approve", object: "proposal 4", onConfirm: () => undefined, defaultChecked: true })),
              h("div", { className: "k-stack" }, h(Label, null, "Nothing to sign"), h(NothingToSign, { reason: "endpoints" }), h(NothingToSign, { reason: "executeCheck" })),
            ),
          ),
        ),

        // 04 Tags and chips
        h(
          Sec,
          { no: "04", title: "Tags and chips" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", null, h(Label, null, "Tags"), h("div", { className: "os-tags" }, ...tagIds.map((id) => h(Tag, { key: id, id })))),
              h("div", null, h(Label, null, "Keeper"), h(KeeperTags)),
              h(
                "div",
                null,
                h(Label, null, "Settlement"),
                h(
                  "div",
                  { className: "os-tags" },
                  h(SettlementChip, { settlement: { state: "pending" } }),
                  h(SettlementChip, { settlement: { state: "filled" } }),
                  h(SettlementChip, { settlement: { state: "refundPending" } }),
                  h(SettlementChip, { settlement: { state: "refunded" } }),
                  h(SettlementChip, { settlement: { state: "failed" } }),
                ),
              ),
              h(
                "div",
                null,
                h(Label, null, "Source and countdown"),
                h(
                  "div",
                  { className: "os-tags" },
                  h(SourceChip, { reading: { source: "pyth", observedAt: NOW - 4000, stale: false }, now: NOW, freshMs: 60000 }),
                  h(SourceChip, { reading: { source: "pyth", observedAt: NOW - 125000, stale: false }, now: NOW, freshMs: 60000 }),
                  h(CountdownChip, { executableAt: NOW + 42000, now: NOW }),
                  h(CountdownChip, { executableAt: NOW - 1000, now: NOW }),
                ),
              ),
              h(
                "div",
                null,
                h(Label, null, "Checks"),
                h("div", { className: "k-row" }, h(CheckChip, null, "Known address"), h(CheckChip, { tone: "review" }, "New address"), h(CheckChip, { tone: "stop" }, "Price −1.9%"), h(CheckChip, { tone: "none" }, "Policy")),
              ),
              h(
                "div",
                null,
                h(Label, null, "Filter"),
                h(
                  "div",
                  { className: "os-chips" },
                  h(Chip, { pressed: filter === "all", onClick: () => setFilter("all"), count: 8 }, "All"),
                  h(Chip, { pressed: filter === "you", onClick: () => setFilter("you"), count: 2 }, "Needs you"),
                  h(Chip, { pressed: filter === "ready", onClick: () => setFilter("ready"), count: 1 }, "Ready"),
                ),
              ),
            ),
          ),
        ),

        // 05 Flight strips
        h(
          Sec,
          { no: "05", title: "Flight strips" },
          h(
            "div",
            { className: "os-strips" },
            h(FlightStrip, {
              state: "you",
              index: "#3",
              kind: "Hedge",
              vault: "Vault 0",
              age: "4 min",
              title: "Short 6.0 SOL on Jupiter",
              amount: "$1,198.20",
              checks: [h(CheckChip, { key: "a" }, "Simulated"), h(CheckChip, { key: "b" }, "Known program")],
              end: h(Formation, { voters: 2, threshold: 2, approved: 1, rejected: 0, yourTurn: true }),
              onSelect: () => undefined,
            }),
            h(FlightStrip, {
              state: "flagged",
              index: "#4",
              kind: "Swap",
              vault: "Vault 0",
              agent: "Navigator",
              age: "12 min",
              title: "Swap 250 SOL for at least 46,180 USDC",
              amount: "$47,075.00",
              checks: [h(CheckChip, { key: "a", tone: "stop" }, "Price −1.9%"), h(CheckChip, { key: "b" }, "Known address")],
              end: h(Formation, { voters: 2, threshold: 2, approved: 0, rejected: 0, yourTurn: true }),
              onSelect: () => undefined,
            }),
            h(FlightStrip, {
              state: "ready",
              index: "#2",
              kind: "Send",
              vault: "Vault 1",
              age: "1 h",
              title: "Send 1,200 USDC to Payroll",
              amount: "$1,200.00",
              checks: [h(CheckChip, { key: "a" }, "Known address")],
              end: h(CountdownChip, { executableAt: NOW + 42000, now: NOW }),
              onSelect: () => undefined,
            }),
            h(FlightStrip, {
              state: "executed",
              index: "#1",
              kind: "Settings change",
              age: "3 d",
              title: "Add Navigator as a member who can propose",
              end: h(Tag, { id: "onChain" }),
            }),
            h(FlightStrip, {
              state: "rejected",
              index: "#0",
              kind: "Send",
              vault: "Vault 0",
              age: "5 d",
              title: "Send 40 SOL to 9pDq…H2xe",
              end: h(Formation, { voters: 2, threshold: 2, approved: 0, rejected: 1, isRejected: true }),
            }),
            h(
              Card,
              null,
              h(Label, null, "Formation"),
              h(
                "div",
                { className: "k-row" },
                h(Formation, { voters: 3, threshold: 2, approved: 0, rejected: 0 }),
                h(Formation, { voters: 3, threshold: 2, approved: 1, rejected: 0, yourTurn: true }),
                h(Formation, { voters: 3, threshold: 2, approved: 2, rejected: 0 }),
                h(Formation, { voters: 3, threshold: 2, approved: 1, rejected: 1 }),
                h(Formation, { voters: 2, threshold: 2, approved: 2, rejected: 0, large: true }),
              ),
            ),
          ),
        ),

        // 06 Numbers and keys
        h(
          Sec,
          { no: "06", title: "Numbers and keys" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", null, h(Label, null, "Total"), h(MoneyDisplay, { value: nav, rounding: "halfEven" })),
              h(
                "dl",
                { className: "k-kv" },
                h("dt", null, "Change today"),
                h("dd", null, h(Money, { value: "1204.42", rounding: "halfEven", signed: true })),
                h("dt", null, "Fees"),
                h("dd", null, h(Money, { value: "-1.2", rounding: "halfEven", signed: true })),
                h("dt", null, "SOL"),
                h("dd", null, tokenFromRaw("1997600000", 9, "SOL", "halfEven")),
                h("dt", null, "USDC"),
                h("dd", null, tokenAmount("59.84", "USDC", 6, "halfEven")),
                h("dt", null, "Hedged"),
                h("dd", null, percent("50.1", 1, "halfEven")),
                h("dt", null, "24 h"),
                h("dd", null, h(Multi, null, percent("2.4", 1, "halfEven", "always"), percent("-0.8", 1, "halfEven", "always"))),
                h("dt", null, "Leverage"),
                h("dd", null, leverage("2.99", "halfEven")),
                h("dt", null, "Ages"),
                h("dd", null, h(Multi, null, age(4000), age(180000), age(7200000))),
                h("dt", null, "Time"),
                h("dd", null, h(Multi, null, clock(NOW, NOW, "UTC"), clock(NOW - 86400000, NOW, "UTC"))),
                h("dt", null, "Unlocks"),
                h("dd", null, countdown(42000)),
                h("dt", null, "Price"),
                h("dd", null, h(LiveValue, { value: nav }, usd(nav, "halfEven"))),
                h("dt", null, "Key"),
                h("dd", null, h(KeyText, { value: KEY })),
              ),
              h("div", null, h(Label, null, "Signature"), h(KeyText, { value: SIG, full: true })),
              live ? h("div", { className: "k-row" }, h(Button, { small: true, onClick: () => setNav((n) => (n === "1284319.53" ? "1284388.1" : "1284319.53")) }, "Change value")) : null,
            ),
          ),
        ),

        // 07 Explain
        h(
          Sec,
          { no: "07", title: "Explain" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h(
                "p",
                { className: "k-p os-t-body" },
                "2 of 3 approve. A ",
                h(Explain, { term: "time lock", title: "Time lock" }, h("p", null, "After the last approval, execute waits 1 min.")),
                " of 1 min follows the ",
                h(Explain, { term: "threshold", title: "Threshold" }, h("p", null, "Approvals needed before a proposal can run: 2 of 3.")),
                ".",
              ),
              h(ExplainCard, { title: "Time lock" }, h("p", null, "After the last approval, execute waits 1 min.")),
            ),
          ),
        ),

        // 08 Table
        h(
          Sec,
          { no: "08", title: "Table" },
          h(
            Card,
            null,
            h(VenueTable, {
              caption: "Venues",
              rows: VENUES,
              rowKey: (r: VenueRow) => r.venue,
              best: (r: VenueRow) => !!r.best,
              columns: [
                { key: "venue", head: "Venue", cell: (r: VenueRow) => h("b", null, r.venue), sub: (r: VenueRow) => (r.best ? "Planner pick" : null) },
                { key: "fee", head: "Fee", align: "end", cell: (r: VenueRow) => r.fee },
                { key: "min", head: "Minimum", align: "end", cell: (r: VenueRow) => r.min },
                { key: "fill", head: "Fill", cell: (r: VenueRow) => r.fill },
              ],
            }),
          ),
        ),

        // 09 Sheet
        h(
          Sec,
          { no: "09", title: "Sheet" },
          h(
            "div",
            { className: "k-stack" },
            h(
              SheetSurface,
              { inline: true, title: "Approve", meta: "#3", heading: "Short 6.0 SOL on Jupiter", onClose: () => undefined },
              h("dl", { className: "k-kv" }, h("dt", null, "Size"), h("dd", null, tokenAmount("6", "SOL", 9, "halfEven")), h("dt", null, "Margin"), h("dd", null, usd("399.4", "halfEven")), h("dt", null, "Fee"), h("dd", null, usd("0.72", "halfEven"))),
              h("div", { style: { marginTop: 16 } }, h(HoldFace, { verb: "approve", object: "proposal 3" })),
            ),
            live ? h("div", null, h(Button, { onClick: () => setSheet(true), testId: "kit-open-sheet" }, "Open sheet")) : null,
            h(
              Sheet,
              { open: sheet, onClose: () => setSheet(false), label: "Sign proposal 3", title: "Approve", meta: "#3", heading: "Short 6.0 SOL on Jupiter", testId: "kit-sheet" },
              h("dl", { className: "k-kv" }, h("dt", null, "Size"), h("dd", null, tokenAmount("6", "SOL", 9, "halfEven")), h("dt", null, "Margin"), h("dd", null, usd("399.4", "halfEven"))),
              h("div", { style: { marginTop: 16 } }, h(HoldToConfirm, { verb: "approve", object: "proposal 3", onConfirm: () => undefined })),
            ),
          ),
        ),

        // 10 Sparkline
        h(
          Sec,
          { no: "10", title: "Sparkline" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h(Sparkline, { values: SERIES, label: "Treasury value over 30 days, from $1,201,450.12 to $1,284,319.53", height: 96, area: true, grid: true, axis: ["30 d", "now"], tip: (i: number) => usd(SERIES[i] ?? "0", "halfEven"), testId: "kit-spark" }),
              h(
                "div",
                { className: "k-row", style: { flexWrap: "nowrap" } },
                h("div", { style: { flex: 1, minWidth: 0 } }, h(Sparkline, { values: SMALL, label: "SOL price over 10 days", height: 28, tone: "pass", probe: false })),
                h("b", { className: "os-num", style: { whiteSpace: "nowrap" } }, usd("199.6", "halfEven")),
              ),
            ),
          ),
        ),

        // 11 Bars
        h(
          Sec,
          { no: "11", title: "Bars" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h(AllocationBar, {
                label: "Holdings by asset",
                segments: [
                  { key: "usdc", label: "USDC", value: "3912450", share: "53.2%" },
                  { key: "sol", label: "SOL", value: "2918400", share: "39.7%" },
                  { key: "jito", label: "JitoSOL", value: "410000", share: "5.6%" },
                  { key: "jup", label: "JUP", value: "112000", share: "1.5%" },
                ],
              }),
              h(MeterRows, {
                rows: [
                  { key: "long", label: "Long", fill: "100", value: tokenAmount("12.4", "SOL", 9, "halfEven") },
                  { key: "short", label: "Short", fill: "48.4", mark: "50", value: tokenAmount("6", "SOL", 9, "halfEven"), pattern: "hatch" },
                  { key: "net", label: "Net", fill: "51.6", value: tokenAmount("6.4", "SOL", 9, "halfEven"), pattern: "open" },
                ],
              }),
              h(
                "div",
                { className: "k-stack" },
                h(Gauge, { value: "72", tone: "pass", text: "72%", label: "Health 72%" }),
                h(Gauge, { value: "64", before: "41", text: "41% to 64%", label: "Margin used from 41% to 64%" }),
                h(Gauge, {
                  value: "38",
                  tone: "pass",
                  text: "38%",
                  label: "Exposure 38% of the 60% limit",
                  scale: ["0", "10", "20", "30", "40", "50", "60", "70", "80", "90", "100"].map((at) => ({ at, label: Number(at) % 25 === 0 || at === "100" ? `${at}%` : undefined })),
                  testId: "kit-gauge-scale",
                }),
              ),
            ),
          ),
        ),

        // 12 Brand and member count
        h(
          Sec,
          { no: "12", title: "Mark, loader and member count" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", { className: "k-row" }, h(KitMark), h(WordMark, { label: "OpenSquadron" }), h("span", { className: "k-ld" }, h(Loader, { label: "Loading", testId: "kit-loader" }))),
              h("div", { className: "k-row" }, h(Chevrons, { members: 3, approve: 2, testId: "kit-chevrons" }), h("span", { className: "os-t-member-line" }, "2 of 3"), h(Chevrons, { members: 4, approve: 2, you: 4 })),
              h(MemberVic, {
                members: [
                  { key: "a", label: "Desk wallet" },
                  { key: "b", label: "You", you: true },
                  { key: "c", label: "Navigator" },
                ],
                approve: 2,
                caption: "10 min time lock",
                testId: "kit-vic",
              }),
              h("div", { className: "k-row" }, h(Arrows, { n: 3, size: 44, states: ["on", "on", "off"] }), h(Arrows, { n: 4, size: 44, states: ["ink", "ink", "off", "off"] }), h(Arrows, { n: 2, size: 44, states: ["on", "dim"] })),
            ),
          ),
        ),

        // 13 Segmented control and tabs
        h(
          Sec,
          { no: "13", title: "Segments and tabs" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h(Segmented, { label: "Appearance", value: filter === "you" ? "day" : "night", onChange: (x: string) => setFilter(x === "day" ? "you" : "all"), options: [{ value: "night", label: "Night" }, { value: "day", label: "Day" }, { value: "system", label: "System" }], testId: "kit-seg" }),
              h(Segmented, { compact: true, label: "View", value: "decoded", onChange: () => undefined, options: [{ value: "decoded", label: "Decoded" }, { value: "raw", label: "Raw" }] }),
              h(Tabs, { label: "Proposals", value: "open", onChange: () => undefined, options: [{ value: "open", label: "Open", count: 3 }, { value: "history", label: "History" }] }),
            ),
          ),
        ),

        // 14 Checks, quorum, steps and the seal
        h(
          Sec,
          { no: "14", title: "Checks, steps and the seal", wide: true },
          h(
            "div",
            { className: "k-stack-lg" },
            h(Checks, {
              testId: "kit-checks",
              items: [
                { key: "sim", state: "pass", label: "Simulated as vault", detail: "Balances match" },
                { key: "price", state: "review", label: "Price", detail: "−0.4% from Pyth" },
                { key: "to", state: "stop", label: "New address", detail: "Never paid before" },
                { key: "keeper", state: "keeper", label: "Fill by keeper", detail: "Jupiter fills it" },
              ],
            }),
            h(
              Card,
              null,
              h(Quorum, { voters: 3, threshold: 2, approved: 1 }),
              h(
                Steps,
                { label: "Signing" },
                h(Step, { state: "done", n: 1, word: "Confirm in Solflare", end: "Signed" }),
                h(Step, { state: "now", n: 2, word: "Sending" }),
                h(Step, { state: "todo", n: 3, word: "Approved" }),
              ),
              h(Seal, { word: "Approved", art: h(Arrows, { n: 2, size: 64, states: ["on", "on"] }), hint: "Executable after the 10 min wait.", stamp: false }, h(Formation, { voters: 2, threshold: 2, approved: 2, rejected: 0 })),
            ),
          ),
        ),

        // 15 Empty, banners and setting rows
        h(
          Sec,
          { no: "15", title: "Empty, banners and rows", wide: true },
          h(
            "div",
            { className: "k-stack-lg" },
            h(Banner, { tone: "stop", title: "Endpoints disagree" }, "The two endpoints report different balances. Nothing to sign until they agree."),
            h(Banner, { tone: "review", title: "Price moved" }, "SOL moved 1.9% since this was proposed."),
            h(Banner, { tone: "pass", title: "Executed" }, "1.00 SOL short is open at Jupiter Perps."),
            h(
              "div",
              { className: "os-card k-list os-setrows" },
              h(SetRow, { glyph: "positions", label: "Positions", detail: "Open perps and their health", href: "#positions" }),
              h(SetRow, { glyph: "moon", label: "Appearance", end: "System" }),
            ),
            h(Card, null, h(EmptyState, { title: "No open positions", art: h(Arrows, { n: 3, size: 64, states: ["off", "off", "off"] }) }, "Hedges you open from the planner show here."), h("div", { className: "k-row" }, h(Change, { value: "1.2", period: "today" }, "+1.2%"), h(Change, { value: "-0.4" }, "−0.4%"))),
          ),
        ),
      ),
    ),
  );
}
