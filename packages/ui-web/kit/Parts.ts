/**
 * The second kit page (/kit#parts): the parts lifted from the screens' bridges (sign, hedge,
 * proposals, overview, positions, assets, send, connect), sections 12 to 22. It is a page of its
 * own so the first page, and its baselines, stay exactly as they were. Rendered at 1280 and 390 px
 * by kit/shot.ts and compared to kit/baseline/parts-<width>.png.
 */
import { createElement as h, Fragment, useState, type ReactElement } from "react";
import {
  Button,
  CheckChip,
  DetailColumn,
  Dock,
  DockRow,
  FlightStrip,
  Formation,
  GLYPH_NAMES,
  Glyph,
  HoldFace,
  HoldToConfirm,
  KeyLine,
  KitStyles,
  KvRows,
  Range,
  ResultHead,
  SendingDots,
  SignatureRow,
  Skeleton,
  SkeletonArea,
  StatusBlock,
  Step,
  Steps,
  Table,
  Tag,
  Tape,
  Toast,
  ToneTag,
  VenueCard,
  VenueCards,
  roleVar as v,
  tokenAmount,
  usd,
  useToast,
  TABLET,
  type TableProps,
} from "../src/index.ts";
import { Card, KEY, Label, Mark, Sec, SIG } from "./Kit.ts";

export const partsPageCss = String.raw`
.k-glyphs{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:${v("space.3")} ${v("space.2")};margin:0;padding:0;list-style:none}
.k-glyphs li{display:flex;align-items:center;gap:${v("space.2")};min-width:0;color:${v("color.text.primary")}}
.k-glyphs .os-glyph{width:${v("layout.icon")};height:${v("layout.icon")}}
.k-glyphs span{font-family:${v("font.family.mono")};font-size:12px;color:${v("color.text.secondary")}}
.k-width{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:${v("space.3")};height:${v("layout.controlHeight")};padding:0 ${v("space.3")};
  outline:1px dashed ${v("color.line.strong")};outline-offset:-1px;border-radius:${v("radius.sm")};background:${v("color.surface.inset")};font-size:14px;font-weight:${v("font.weight.semibold")}}
.k-width b{font-family:${v("font.family.mono")};font-weight:${v("font.weight.regular")};font-size:12.5px;color:${v("color.text.secondary")};white-space:nowrap}
.k-dialog{max-width:${v("layout.readingMax")};margin-inline:auto;width:100%}
.k-two{display:grid;grid-template-columns:minmax(0,1fr);gap:${v("space.3")}}
@media ${TABLET}{.k-two{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
.k-out{display:flex;justify-content:space-between;gap:${v("space.3")};font-size:14px;color:${v("color.text.secondary")}}
.k-out b{color:${v("color.text.primary")};font-weight:${v("font.weight.bold")};white-space:nowrap;font-variant-numeric:${v("font.numeric")}}
`;

interface PositionRow {
  account: string;
  market: string;
  size: string;
  value: string;
}

const PositionTable = Table as (p: TableProps<PositionRow>) => ReactElement;
const POSITIONS: PositionRow[] = [
  { account: "7Hq3", market: "SOL‑PERP short", size: "6.0000 SOL", value: "$1,198.20" },
  { account: "9pDq", market: "SOL‑PERP short", size: "2.5000 SOL", value: "$499.25" },
];

const MINUS = "−";
const moveText = (m: number) => `${m > 0 ? "+" : m < 0 ? MINUS : ""}${Math.abs(m)}%`;

/** The standing figures of section 19, drawn loading and loaded with the same stand-in lengths. */
function Standing({ loading }: { loading: boolean }): ReactElement {
  return h(
    SkeletonArea,
    { loading, testId: loading ? "parts-area-on" : "parts-area-off" },
    h("div", { className: "k-stack" },
      h(FlightStrip, {
        state: "waiting",
        index: "#6",
        kind: "Hedge",
        vault: "Vault 0",
        age: "2 min",
        title: "Short 1.0 SOL on Jupiter",
        amount: "$199.73",
        checks: [h(CheckChip, { key: "a" }, "Simulated")],
        end: h(Formation, { voters: 2, threshold: 2, approved: 1, rejected: 0 }),
      }),
      h(KvRows, { rows: [["Collateral", tokenAmount("66.58", "USDC", 6, "halfEven")], ["Leverage", "3.00x"]] }),
    ),
  );
}

export function Parts({ live = true }: { live?: boolean }): ReactElement {
  const [ratio, setRatio] = useState(50);
  const [move, setMove] = useState(-20);
  const toast = useToast();

  return h(
    Fragment,
    null,
    h(KitStyles),
    h("style", null, partsPageCss),
    h("header", { className: "k-bar" }, h(Mark), h("span", { className: "k-word" }, "Open", h("em", null, "Squadron")), h("span", { className: "os-t-placard" }, "Kit")),
    h(
      "main",
      { className: "k-main", "data-testid": "kit-parts" },
      h("div", { className: "k-head" }, h("h1", { className: "os-t-title" }, "Screen parts")),
      h(
        "div",
        { className: "k-grid" },

        // 12 Key values
        h(
          Sec,
          { no: "12", title: "Key values" },
          h(
            Card,
            null,
            h(KvRows, {
              testId: "parts-kv",
              rows: [
                { label: "Amount", value: tokenAmount("1", "SOL", 9, "halfEven") },
                { label: "From", value: "Vault 0" },
                { label: "Short notional", value: usd("599.2", "halfEven") },
                { label: "Collateral", value: tokenAmount("199.73", "USDC", 6, "halfEven") },
                { label: "Leverage", value: "3.00x" },
                { label: "Liquidation price", value: "—", faint: true },
              ],
            }),
          ),
        ),

        // 13 Status and result
        h(
          Sec,
          { no: "13", title: "Status and result" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", { className: "k-stack" },
                h(Label, null, "Status"),
                h(StatusBlock, { glyph: "phone" }, "Confirm in Seed Vault"),
                h(StatusBlock, { lead: h(SendingDots, { testId: "parts-dots" }) }, "Sending"),
                h(StatusBlock, { glyph: "x", tone: "stop", wrap: true }, "The wallet closed before signing."),
              ),
              h("div", { className: "k-stack" },
                h(Label, null, "Result"),
                h(ResultHead, { tone: "pass", word: "Approved" }, h(KeyLine, { wallet: "Solflare", keyText: KEY })),
                h(SignatureRow, { signature: SIG, explorer: `https://explorer.solana.com/tx/${SIG}`, testId: "parts-sig" }),
                h(ResultHead, { tone: "stop", word: "Not sent" }, h("span", { className: "os-t-caption os-muted" }, "The wallet closed before signing.")),
              ),
              h("div", { className: "k-stack" }, h(Label, null, "Key line"), h(KeyLine, { wallet: "Seed Vault", keyText: KEY, device: "phone" })),
            ),
          ),
        ),

        // 14 Settlement steps
        h(
          Sec,
          { no: "14", title: "Settlement steps" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h(Steps, { label: "Settlement" },
                h(Step, { state: "done", word: "Request sent", end: "14:02" }),
                h(Step, { state: "now", word: "Waiting for keeper", end: "expires in 0:44" }),
                h(Step, { state: "todo", word: "Filled" }),
              ),
              h(Steps, { label: "Settlement" },
                h(Step, { state: "done", word: "Request sent", end: "14:02" }),
                h(Step, { state: "stop", word: "Failed", end: "14:03", detail: "Collateral back in Vault 0" }),
              ),
            ),
          ),
        ),

        // 15 Execute and cancel holds
        h(
          Sec,
          { no: "15", title: "Execute and cancel holds" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack" },
              h("div", null, h(Label, null, "Execute"), live
                ? h(HoldToConfirm, { verb: "execute", object: "proposal 3", tone: "pass", onConfirm: () => undefined, testId: "parts-hold-exec" })
                : h(HoldFace, { verb: "execute", object: "proposal 3", tone: "pass" })),
              h("div", null, h(Label, null, "Execute, holding"), h(HoldFace, { verb: "execute", object: "proposal 3", tone: "pass", phase: "holding", progress: 0.55 })),
              h("div", null, h(Label, null, "Cancel"), live
                ? h(HoldToConfirm, { verb: "cancel", object: "proposal 3", tone: "outlineStop", onConfirm: () => undefined, testId: "parts-hold-cancel" })
                : h(HoldFace, { verb: "cancel", object: "proposal 3", tone: "outlineStop" })),
              h("div", null, h(Label, null, "Cancel, holding"), h(HoldFace, { verb: "cancel", object: "proposal 3", tone: "outlineStop", phase: "holding", progress: 0.55 })),
              h("div", null, h(Label, null, "Cancel, done"), h(HoldFace, { verb: "cancel", object: "proposal 3", tone: "outlineStop", phase: "done", progress: 1 })),
            ),
          ),
        ),

        // 16 Tape and range
        h(
          Sec,
          { no: "16", title: "Tape and range" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", null,
                h("div", { className: "k-out" }, h("span", null, "Hedge ratio"), h("b", { "data-testid": "parts-ratio" }, `${ratio}%`)),
                h(Tape, {
                  value: ratio,
                  onChange: setRatio,
                  label: "Hedge ratio, percent of SOL held",
                  valueText: (r: number) => `${r}% hedged`,
                  scale: ["0%", "50%", "100%"],
                  testId: "parts-tape",
                  inputTestId: "parts-tape-input",
                }),
              ),
              h("div", null,
                h("div", { className: "k-out" }, h("span", null, "SOL price move"), h("b", null, moveText(move))),
                h(Range, { value: move, onChange: setMove, min: -50, max: 50, step: 5, label: "SOL price move, percent", valueText: moveText, testId: "parts-range" }),
              ),
            ),
          ),
        ),

        // 17 Venue cards
        h(
          Sec,
          { no: "17", title: "Venue cards" },
          h(
            VenueCards,
            null,
            h(VenueCard, {
              name: "Jupiter",
              best: true,
              status: h(ToneTag, { tone: "pass", glyph: null }, "Ready"),
              facts: [
                { label: "Fee", value: "0.06%" },
                { label: "Carry", value: `${MINUS}11.0%`, cost: true },
                { label: "Cap", value: "$4.20M" },
              ],
              note: "Perpetual",
              testId: "parts-venue-jupiter",
            }),
            h(VenueCard, {
              name: "Phoenix",
              off: true,
              status: h(ToneTag, { tone: "muted", glyph: null }, "Data only"),
              facts: [
                { label: "Fee", value: "0.05%" },
                { label: "Carry", value: `${MINUS}9.4%`, cost: true },
                { label: "Cap", value: "$1.10M" },
              ],
              note: "Vault trading opens when its check passes",
            }),
            h(VenueCard, {
              name: "Percolator",
              off: true,
              tags: h(Tag, { id: "experimental" }),
              status: h(ToneTag, { tone: "stop", glyph: null }, "No close path"),
              facts: [
                { label: "Fee", value: "0.10%" },
                { label: "Carry", value: "+0.0%" },
                { label: "Cap", value: "$0.25M" },
              ],
              note: "Its market maker refuses the close. A direct close works but is not in the web app yet.",
            }),
          ),
        ),

        // 18 Dock and toast
        h(
          Sec,
          { no: "18", title: "Dock and toast" },
          h(
            "div",
            { className: "k-stack-lg" },
            h(Dock, { inline: true, summary: `Short ${usd("599.2", "halfEven")}`, testId: "parts-dock" }, h(Button, { tone: "primary" }, "Create proposal")),
            h(
              Dock,
              { inline: true },
              h(DockRow, null, h(Button, null, "Back"), h(HoldFace, { verb: "reject", object: "proposal 3", danger: true })),
              h(KeyLine, { wallet: "Solflare", keyText: KEY }),
            ),
            h("div", null, h(Toast, { inline: true }, "Proposal #5 created")),
            live ? h("div", null, h(Button, { small: true, onClick: () => toast.show("Proposal #5 created"), testId: "parts-show-toast" }, "Show toast")) : null,
            toast.message ? h(Toast, { leaving: toast.leaving, testId: "parts-toast" }, toast.message) : null,
          ),
        ),

        // 19 Skeleton
        h(
          Sec,
          { no: "19", title: "Skeleton" },
          h(
            Card,
            null,
            h(
              "div",
              { className: "k-stack-lg" },
              h("div", { className: "k-two" }, h("div", null, h(Label, null, "Loading"), h(Standing, { loading: true })), h("div", null, h(Label, null, "Loaded"), h(Standing, { loading: false }))),
              h(
                "div",
                { className: "k-stack" },
                h(Label, null, "Figures"),
                h("div", { className: "k-out" }, h("span", null, "Short notional"), h("b", null, h(Skeleton, { testId: "parts-sk-on" }, "$000.00"))),
                h("div", { className: "k-out" }, h("span", null, "Short notional"), h("b", null, h(Skeleton, { loading: false, testId: "parts-sk-off" }, usd("599.2", "halfEven")))),
                h(Skeleton, { kind: "line" }),
                h(Skeleton, { kind: "block" }),
              ),
            ),
          ),
        ),

        // 20 Selected strip and test ids
        h(
          Sec,
          { no: "20", title: "Selected strip and rows" },
          h(
            "div",
            { className: "k-stack" },
            h(FlightStrip, {
              state: "you",
              index: "#3",
              kind: "Hedge",
              vault: "Vault 0",
              age: "4 min",
              title: "Short 6.0 SOL on Jupiter",
              amount: "$1,198.20",
              checks: [h(CheckChip, { key: "a", testId: "parts-strip-3-check" }, "Simulated")],
              end: h(Formation, { voters: 2, threshold: 2, approved: 1, rejected: 0, yourTurn: true }),
              selected: true,
              onSelect: () => undefined,
              testId: "parts-strip-3",
              slotTestIds: { title: "parts-strip-3-title", amount: "parts-strip-3-amount", end: "parts-strip-3-end" },
            }),
            h(
              Card,
              null,
              h(PositionTable, {
                caption: "Positions",
                rows: POSITIONS,
                rowKey: (r: PositionRow) => r.account,
                rowTestId: (r: PositionRow) => `parts-row-${r.account}`,
                columns: [
                  { key: "market", head: "Market", cell: (r: PositionRow) => h("b", null, r.market) },
                  { key: "size", head: "Size", align: "end", cell: (r: PositionRow) => r.size, testId: (r: PositionRow) => `parts-row-${r.account}-size` },
                  { key: "value", head: "Value", align: "end", cell: (r: PositionRow) => r.value },
                ],
              }),
            ),
          ),
        ),

        // 21 Glyphs
        h(
          Sec,
          { no: "21", title: "Glyphs" },
          h(Card, null, h("ul", { className: "k-glyphs" }, ...GLYPH_NAMES.map((n) => h("li", { key: n }, h(Glyph, { name: n }), h("span", null, n))))),
        ),

        // 22 Widths
        h(
          Sec,
          { no: "22", title: "Widths", wide: true },
          h(
            "div",
            { className: "k-stack" },
            h("div", { className: "k-dialog", "data-testid": "parts-dialog-width" }, h("div", { className: "k-width" }, h("span", null, "Dialog"), h("b", null, "layout.readingMax 560 px"))),
            h(DetailColumn, { testId: "parts-detail-width" }, h("div", { className: "k-width" }, h("span", null, "Detail column"), h("b", null, "layout.detailMax 780 px"))),
          ),
        ),
      ),
    ),
  );
}
